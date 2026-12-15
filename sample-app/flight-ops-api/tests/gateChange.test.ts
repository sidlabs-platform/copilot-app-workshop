import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { FlightStatus } from '../src/domain/types.js';
import { GATES } from '../src/services/gates.js';
import { addMinutes } from '../src/utils/time.js';
import { auth, buildTestApp, sleep } from './helpers.js';

describe('gate change service', () => {
  it('moves a flight to a free gate and records the change', async () => {
    const { app, repos } = buildTestApp();
    const res = await request(app).patch('/api/flights/AI-503/gate').set(auth).send({ gate: '16' }).expect(200);
    expect(res.body.data.gate).toBe('16');
    expect(res.body.meta.previousGate).toBe('12');
    expect(repos.events.forFlight('AI-503').at(-1)).toMatchObject({
      type: 'GATE_CHANGED',
      message: 'Gate changed from 12 to 16',
    });
  });

  describe('gate options service', () => {
    it('uses the existing conflict check for each gate, even when filtering', () => {
      const { gateChanges } = buildTestApp();
      const findConflicts = vi.spyOn(gateChanges, 'findConflicts');

      gateChanges.getGateOptions('AI-503', true);

      expect(findConflicts.mock.calls.map(([, gate]) => gate)).toEqual(GATES);
    });

    it('reports active conflicts under 45 minutes by absolute gap, then by flight number', () => {
      const { gateChanges, repos } = buildTestApp();
      const flight = repos.flights.findByNumber('AI-503')!;
      const addFlight = (flightNumber: string, offset: number, status: FlightStatus = 'SCHEDULED') => {
        const departure = addMinutes(flight.estimatedDeparture, offset);
        repos.flights.save({
          ...flight,
          id: flightNumber,
          flightNumber,
          gate: '10',
          status,
          scheduledDeparture: departure,
          estimatedDeparture: departure,
        });
      };
      addFlight('AI-502', 40);
      addFlight('AI-505', -5);
      addFlight('AI-504', 5);
      addFlight('AI-506', -44);
      addFlight('AI-507', 45);
      addFlight('AI-508', -45);
      addFlight('AI-509', 1, 'DEPARTED');
      addFlight('AI-510', 2, 'CANCELLED');
      addFlight('AI-511', 3, 'ARRIVED');

      const gate10 = gateChanges.getGateOptions(flight.flightNumber).data.find(({ gate }) => gate === '10');
      expect(gate10?.conflicts.map(({ flightNumber, minutesApart }) => [flightNumber, minutesApart])).toEqual([
        ['AI-504', 5],
        ['AI-505', 5],
        ['AI-502', 40],
        ['AI-506', 44],
      ]);
    });

    it('recommends no gate when the current gate is the only available one', () => {
      const { gateChanges, repos } = buildTestApp();
      const flight = repos.flights.findByNumber('AI-503')!;
      for (const gate of GATES) {
        if (gate === flight.gate) continue;
        const flightNumber = `AI-90${gate}`;
        repos.flights.save({ ...flight, id: flightNumber, flightNumber, gate });
      }

      expect(gateChanges.getGateOptions(flight.flightNumber, true)).toEqual({
        data: [{ gate: '12', current: true, available: true, conflicts: [] }],
        meta: { flightNumber: 'AI-503', turnaroundMinutes: 45, recommendedGate: null },
      });
    });
  });

  describe('GET /api/flights/:flightNumber/gate-options', () => {
    const gateOptions = '/api/flights/AI-503/gate-options';

    it('lists every gate with the seeded availability and does not change state', async () => {
      const { app, repos, queue, senders } = buildTestApp();
      const flights = structuredClone(repos.flights.list());
      const events = repos.events.forFlight('AI-503');
      const notifications = repos.notifications.list();

      const res = await request(app).get(gateOptions).set(auth).expect(200);
      expect(res.body).toEqual({
        data: [
          { gate: '12', current: true, available: true, conflicts: [] },
          { gate: '10', current: false, available: true, conflicts: [] },
          { gate: '11', current: false, available: true, conflicts: [] },
          { gate: '15', current: false, available: true, conflicts: [] },
          { gate: '16', current: false, available: true, conflicts: [] },
          { gate: '18', current: false, available: true, conflicts: [] },
          {
            gate: '14', current: false, available: false,
            conflicts: [{ flightNumber: 'AI-143', estimatedDeparture: '2026-12-16T05:20:00.000Z', minutesApart: 10 }],
          },
          {
            gate: '17', current: false, available: false,
            conflicts: [{ flightNumber: 'AI-439', estimatedDeparture: '2026-12-16T05:00:00.000Z', minutesApart: 10 }],
          },
        ],
        meta: { flightNumber: 'AI-503', turnaroundMinutes: 45, recommendedGate: '10' },
      });
      await queue.drain();
      expect(repos.flights.list()).toEqual(flights);
      expect(repos.events.forFlight('AI-503')).toEqual(events);
      expect(repos.notifications.list()).toEqual(notifications);
      expect(senders.sent).toHaveLength(0);
    });

    it('reports a conflicted current gate as unavailable but preserves the unchanged PATCH no-op', async () => {
      const { app } = buildTestApp();
      const res = await request(app).get('/api/flights/AI-915/gate-options').set(auth).expect(200);
      expect(res.body.data.map((option: { gate: string }) => option.gate)).toEqual([
        '10', '11', '15', '16', '17', '18', '14', '12',
      ]);
      expect(res.body.data[6]).toEqual({
        gate: '14', current: true, available: false,
        conflicts: [{ flightNumber: 'AI-2415', estimatedDeparture: '2026-12-16T09:05:00.000Z', minutesApart: 40 }],
      });
      const unchanged = await request(app).patch('/api/flights/AI-915/gate').set(auth).send({ gate: '14' }).expect(200);
      expect(unchanged.body.meta.notificationsQueued).toBe(0);
    });

    it.each(GATES)('matches the unforced PATCH result for AI-503 at gate %s', async (gate) => {
      const { app, queue } = buildTestApp();
      const res = await request(app).get(gateOptions).set(auth).expect(200);
      const option = res.body.data.find((entry: { gate: string }) => entry.gate === gate);
      expect(option).toBeDefined();
      await request(app).patch('/api/flights/AI-503/gate').set(auth).send({ gate }).expect(option.available ? 200 : 409);
      await queue.drain();
    });

    it('authenticates before parsing the path or query', async () => {
      const { app } = buildTestApp();
      const malformed = '/api/flights/FOO/gate-options?availableOnly=1';
      await request(app).get(gateOptions).expect(401);
      await request(app).get(malformed).expect(401);
      await request(app).get(malformed).set('x-api-key', 'wrong-key').expect(401);
    });

    it.each([
      ['FOO', 400],
      ['AI-9999', 404],
      ['AI-101', 409],
      ['AI-475', 409],
    ] as const)('%s returns %i when invalid or inactive', async (flightNumber, status) => {
      const { app } = buildTestApp();
      await request(app).get(`/api/flights/${flightNumber}/gate-options`).set(auth).expect(status);
    });

    it('rejects arrived flights', async () => {
      const { app, repos } = buildTestApp();
      repos.flights.save({ ...repos.flights.findByNumber('AI-503')!, status: 'ARRIVED' });
      await request(app).get(gateOptions).set(auth).expect(409);
    });

    it('normalizes flight numbers and filters only for the literal true', async () => {
      const { app } = buildTestApp();
      const full = await request(app).get(gateOptions).set(auth).expect(200);
      const unfiltered = await request(app).get(`${gateOptions}?availableOnly=false`).set(auth).expect(200);
      const filtered = await request(app).get('/api/flights/ai503/gate-options?availableOnly=true').set(auth).expect(200);
      expect(unfiltered.body).toEqual(full.body);
      expect(filtered.body).toEqual({ data: full.body.data.slice(0, 6), meta: full.body.meta });
    });

    it.each(['', '1', 'yes', 'TRUE', 'true&availableOnly=false'])('rejects invalid availableOnly: "%s"', async (value) => {
      const { app } = buildTestApp();
      await request(app).get(`${gateOptions}?availableOnly=${value}`).set(auth).expect(400);
    });
  });

  it('refuses a gate that is occupied within the turnaround window', async () => {
    const { app } = buildTestApp();
    const res = await request(app).patch('/api/flights/AI-503/gate').set(auth).send({ gate: '14' }).expect(409);
    expect(res.body.error.message).toContain('AI-143');
  });

  it('allows an occupied gate when forced', async () => {
    const { app } = buildTestApp();
    await request(app).patch('/api/flights/AI-503/gate').set(auth).send({ gate: '14', force: true }).expect(200);
  });

  it('rejects unknown gates and departed flights', async () => {
    const { app } = buildTestApp();
    await request(app).patch('/api/flights/AI-503/gate').set(auth).send({ gate: '13' }).expect(400);
    await request(app).patch('/api/flights/AI-101/gate').set(auth).send({ gate: '16' }).expect(409);
  });

  it('is a no-op when the gate is unchanged', async () => {
    const { gateChanges } = buildTestApp();
    expect(gateChanges.changeGate('AI-503', '12').notifications).toHaveLength(0);
  });

  it('notifies every passenger on the flight', { retry: 2 }, async () => {
    const { gateChanges, repos, senders } = buildTestApp();
    const result = gateChanges.changeGate('AI-503', '16');
    await sleep(23);
    expect(senders.sent).toHaveLength(result.notifications.length);
    expect(repos.notifications.list({ flightNumber: 'AI-503' }).every((n) => n.status === 'SENT')).toBe(true);
    expect(senders.sent[0]?.message).toContain('now departing from gate 16 (was 12) at 10:40 IST');
  });
});
