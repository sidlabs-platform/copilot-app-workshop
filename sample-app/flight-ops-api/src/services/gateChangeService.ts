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

export interface GateChangeResult {
  flight: Flight;
  previousGate: string;
  notifications: PassengerNotification[];
}

export interface GateConflict {
  flightNumber: string;
  estimatedDeparture: string;
  minutesApart: number;
}

export interface GateOption {
  gate: string;
  current: boolean;
  available: boolean;
  conflicts: GateConflict[];
}

export interface GateOptionsResult {
  flightNumber: string;
  turnaroundMinutes: number;
  recommendedGate: string | null;
  options: GateOption[];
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
      .filter((other) => !['DEPARTED', 'CANCELLED', 'ARRIVED'].includes(other.status))
      .filter(
        (other) =>
          Math.abs(minutesBetween(other.estimatedDeparture, flight.estimatedDeparture)) <
          GATE_TURNAROUND_MINUTES,
      );
  }

  private assertChangeable(flight: Flight): void {
    if (['DEPARTED', 'ARRIVED', 'CANCELLED'].includes(flight.status)) {
      throw conflict(`Cannot change gate for a ${flight.status.toLowerCase()} flight`);
    }
  }

  /** Reports, for every known gate, whether the flight could move there, using the same rule as changeGate. */
  getGateOptions(flightNumber: string, options: { availableOnly?: boolean } = {}): GateOptionsResult {
    const flight = this.repos.flights.findByNumber(flightNumber);
    if (!flight) throw notFound(`Flight ${flightNumber}`);
    this.assertChangeable(flight);

    const all: GateOption[] = GATES.map((gate) => {
      const conflicts = this.findConflicts(flight, gate)
        .map((other) => ({
          flightNumber: other.flightNumber,
          estimatedDeparture: other.estimatedDeparture,
          minutesApart: Math.abs(minutesBetween(other.estimatedDeparture, flight.estimatedDeparture)),
        }))
        .sort((a, b) => a.minutesApart - b.minutesApart || a.flightNumber.localeCompare(b.flightNumber));
      return { gate, current: gate === flight.gate, available: conflicts.length === 0, conflicts };
    }).sort(
      (a, b) =>
        Number(b.available) - Number(a.available) ||
        Number(b.current) - Number(a.current) ||
        Number(a.gate) - Number(b.gate),
    );

    const recommended = all.find((o) => o.available && !o.current);
    return {
      flightNumber: flight.flightNumber,
      turnaroundMinutes: GATE_TURNAROUND_MINUTES,
      recommendedGate: recommended ? recommended.gate : null,
      options: options.availableOnly ? all.filter((o) => o.available) : all,
    };
  }

  changeGate(flightNumber: string, newGate: string, options: { force?: boolean } = {}): GateChangeResult {
    const flight = this.repos.flights.findByNumber(flightNumber);
    if (!flight) throw notFound(`Flight ${flightNumber}`);
    if (!isKnownGate(newGate)) throw badRequest(`Unknown gate ${newGate}`);
    this.assertChangeable(flight);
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
}
