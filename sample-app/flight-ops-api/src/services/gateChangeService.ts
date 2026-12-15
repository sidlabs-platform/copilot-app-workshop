import type { Flight, PassengerNotification } from '../domain/types.js';
import type { Repositories } from '../store/repositories.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { newId } from '../utils/ids.js';
import type { Logger } from '../utils/logger.js';
import { formatIst, minutesBetween } from '../utils/time.js';
import { GATES, isKnownGate } from './gates.js';
import type { NotificationQueue } from './notificationQueue.js';

/** Two departures can't share a gate if their estimated departures are closer than this. */
export const GATE_TURNAROUND_MINUTES = 45;

function isInactive(flight: Flight): boolean {
  return ['DEPARTED', 'CANCELLED', 'ARRIVED'].includes(flight.status);
}

function assertActiveFlight(flight: Flight): void {
  if (isInactive(flight)) {
    throw conflict(`Cannot change gate for a ${flight.status.toLowerCase()} flight`);
  }
}

function minutesApart(flight: Flight, other: Flight): number {
  return Math.abs(minutesBetween(other.estimatedDeparture, flight.estimatedDeparture));
}

export interface GateChangeResult {
  flight: Flight;
  previousGate: string;
  notifications: PassengerNotification[];
}

export class GateChangeService {
  constructor(
    private readonly repos: Repositories,
    private readonly queue: NotificationQueue,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  findConflicts(flight: Flight, gate: string): Flight[] {
    return this.repos.flights
      .list({ gate })
      .filter((other) => other.id !== flight.id)
      .filter((other) => !isInactive(other))
      .filter((other) => minutesApart(flight, other) < GATE_TURNAROUND_MINUTES);
  }

  getGateOptions(flightNumber: string, availableOnly = false) {
    const flight = this.requireFlight(flightNumber);
    assertActiveFlight(flight);

    const gates = GATES.map((gate) => {
      const conflicts = this.findConflicts(flight, gate)
        .map((other) => ({
          flightNumber: other.flightNumber,
          estimatedDeparture: other.estimatedDeparture,
          minutesApart: minutesApart(flight, other),
        }))
        .sort((a, b) => a.minutesApart - b.minutesApart || a.flightNumber.localeCompare(b.flightNumber));
      return { gate, current: gate === flight.gate, available: conflicts.length === 0, conflicts };
    }).sort((a, b) => {
      if (a.available !== b.available) return a.available ? -1 : 1;
      if (a.current !== b.current) return a.current ? -1 : 1;
      return Number(a.gate) - Number(b.gate);
    });

    return {
      data: availableOnly ? gates.filter((gate) => gate.available) : gates,
      meta: {
        flightNumber: flight.flightNumber,
        turnaroundMinutes: GATE_TURNAROUND_MINUTES,
        recommendedGate: gates.find((gate) => gate.available && !gate.current)?.gate ?? null,
      },
    };
  }

  changeGate(flightNumber: string, newGate: string, options: { force?: boolean } = {}): GateChangeResult {
    const flight = this.requireFlight(flightNumber);
    if (!isKnownGate(newGate)) throw badRequest(`Unknown gate ${newGate}`);
    assertActiveFlight(flight);
    if (flight.gate === newGate) {
      return { flight, previousGate: newGate, notifications: [] };
    }

    const conflicts = this.findConflicts(flight, newGate);
    if (conflicts.length > 0 && !options.force) {
      throw conflict(
        `Gate ${newGate} is occupied by ${conflicts.map((c) => c.flightNumber).join(', ')} within ${GATE_TURNAROUND_MINUTES} minutes`,
      );
    }

    const previousGate = flight.gate;
    const updated: Flight = { ...flight, gate: newGate, updatedAt: this.now().toISOString() };
    this.repos.flights.save(updated);
    this.repos.events.append({
      id: newId('evt'),
      flightNumber: flight.flightNumber,
      type: 'GATE_CHANGED',
      message: `Gate changed from ${previousGate} to ${newGate}`,
      occurredAt: updated.updatedAt,
    });

    const message = `Gate change for ${flight.flightNumber} to ${flight.destination.city}: now departing from gate ${newGate} (was ${previousGate}) at ${formatIst(updated.estimatedDeparture)}.`;
    const notifications = this.repos.passengers
      .byFlight(flight.flightNumber)
      .flatMap((passenger) =>
        this.queue.enqueue({ passenger, flightNumber: flight.flightNumber, kind: 'GATE_CHANGE', message }),
      );

    this.logger.info('gate.changed', {
      flightNumber: flight.flightNumber,
      previousGate,
      newGate,
      notificationsQueued: notifications.length,
      forced: Boolean(options.force && conflicts.length > 0),
    });
    return { flight: updated, previousGate, notifications };
  }

  private requireFlight(flightNumber: string): Flight {
    const flight = this.repos.flights.findByNumber(flightNumber);
    if (!flight) throw notFound(`Flight ${flightNumber}`);
    return flight;
  }
}
