import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { GATES } from '../src/services/gates.js';
import { addMinutes } from '../src/utils/time.js';
import { auth, buildTestApp } from './helpers.js';

interface Option {
  gate: string;
  current: boolean;
  available: boolean;
  conflicts: { flightNumber: string; estimatedDeparture: string; minutesApart: number }[];
}

const get = (app: Parameters<typeof request>[0], path: string, headers: Record<string, string> = auth) =>
  request(app).get(path).set(headers);

describe('GET /api/flights/:flightNumber/gate-options', () => {
  const { app } = buildTestApp();

  it('returns one entry per known gate', async () => {
    const res = await get(app, '/api/flights/AI-503/gate-options').expect(200);
    const data = res.body.data as Option[];
    expect(data).toHaveLength(8);
    expect(data.map((o) => o.gate).sort()).toEqual([...GATES].sort());
    expect(res.body.meta).toEqual({ flightNumber: 'AI-503', turnaroundMinutes: 45, recommendedGate: '10' });
  });

  it('marks conflicting gates unavailable and orders available gates first', async () => {
    const res = await get(app, '/api/flights/AI-503/gate-options').expect(200);
    const data = res.body.data as Option[];
    expect(data.map((o) => o.gate)).toEqual(['12', '10', '11', '15', '16', '18', '14', '17']);
    const byGate = new Map(data.map((o) => [o.gate, o]));
    for (const gate of ['10', '11', '12', '15', '16', '18']) expect(byGate.get(gate)?.available).toBe(true);
    expect(byGate.get('14')).toMatchObject({
      available: false,
      conflicts: [{ flightNumber: 'AI-143', minutesApart: 10 }],
    });
    expect(byGate.get('17')).toMatchObject({
      available: false,
      conflicts: [{ flightNumber: 'AI-439', minutesApart: 10 }],
    });
    expect(byGate.get('12')?.current).toBe(true);
  });

  it('reports a current gate that is itself unavailable', async () => {
    const res = await get(app, '/api/flights/AI-915/gate-options').expect(200);
    const gate14 = (res.body.data as Option[]).find((o) => o.gate === '14');
    expect(gate14).toMatchObject({
      current: true,
      available: false,
      conflicts: [{ flightNumber: 'AI-2415', minutesApart: 40 }],
    });
  });

  it('accepts case-insensitive flight numbers without a dash', async () => {
    const res = await get(app, '/api/flights/ai503/gate-options').expect(200);
    expect(res.body.meta.flightNumber).toBe('AI-503');
  });

  it('applies the same guards as a gate change', async () => {
    await get(app, '/api/flights/AI-101/gate-options').expect(409);
    await get(app, '/api/flights/AI-9999/gate-options').expect(404);
    await get(app, '/api/flights/FOO/gate-options').expect(400);
  });

  it('requires the API key before anything else', async () => {
    await get(app, '/api/flights/AI-503/gate-options', {}).expect(401);
    await get(app, '/api/flights/FOO/gate-options', {}).expect(401);
    await get(app, '/api/flights/AI-503/gate-options', { 'x-api-key': 'wrong' }).expect(401);
  });

  it('filters with availableOnly and validates its value', async () => {
    const only = await get(app, '/api/flights/AI-503/gate-options?availableOnly=true').expect(200);
    const data = only.body.data as Option[];
    expect(data).toHaveLength(6);
    expect(data.every((o) => o.available)).toBe(true);

    const all = await get(app, '/api/flights/AI-503/gate-options').expect(200);
    const off = await get(app, '/api/flights/AI-503/gate-options?availableOnly=false').expect(200);
    expect(off.body).toEqual(all.body);

    for (const bad of ['', '1', 'yes', 'TRUE']) {
      await get(app, `/api/flights/AI-503/gate-options?availableOnly=${bad}`).expect(400);
    }
  });

  it('reuses GateChangeService.findConflicts for every gate', async () => {
    const ctx = buildTestApp();
    const spy = vi.spyOn(ctx.gateChanges, 'findConflicts');
    await get(ctx.app, '/api/flights/AI-503/gate-options').expect(200);
    expect(spy.mock.calls.map(([, gate]) => gate).sort()).toEqual([...GATES].sort());
  });

  it('matches what PATCH .../gate without force would do for every other gate', async () => {
    const res = await get(app, '/api/flights/AI-503/gate-options').expect(200);
    for (const option of (res.body.data as Option[]).filter((o) => !o.current)) {
      const fresh = buildTestApp();
      const patch = await request(fresh.app)
        .patch('/api/flights/AI-503/gate')
        .set(auth)
        .send({ gate: option.gate });
      expect(patch.status, `gate ${option.gate}`).toBe(option.available ? 200 : 409);
    }
  });

  it('treats exactly 45 minutes as free and 44 as a conflict, with absolute minutesApart', async () => {
    const ctx = buildTestApp();
    const flight = ctx.repos.flights.findByNumber('AI-503');
    const neighbour = ctx.repos.flights.findByNumber('AI-143');
    if (!flight || !neighbour) throw new Error('seed data missing');

    ctx.repos.flights.save({ ...neighbour, estimatedDeparture: addMinutes(flight.estimatedDeparture, -45) });
    let gate14 = ((await get(ctx.app, '/api/flights/AI-503/gate-options')).body.data as Option[]).find(
      (o) => o.gate === '14',
    );
    expect(gate14?.conflicts.map((c) => c.flightNumber)).not.toContain('AI-143');

    ctx.repos.flights.save({ ...neighbour, estimatedDeparture: addMinutes(flight.estimatedDeparture, -44) });
    gate14 = ((await get(ctx.app, '/api/flights/AI-503/gate-options')).body.data as Option[]).find(
      (o) => o.gate === '14',
    );
    expect(gate14?.conflicts.find((c) => c.flightNumber === 'AI-143')?.minutesApart).toBe(44);
  });

  it('returns recommendedGate null when no gate other than the current one is free', async () => {
    const ctx = buildTestApp();
    const flight = ctx.repos.flights.findByNumber('AI-503');
    if (!flight) throw new Error('seed data missing');
    const others = ctx.repos.flights.list().filter((f) => f.id !== flight.id && f.status !== 'DEPARTED');
    GATES.filter((g) => g !== flight.gate).forEach((gate, i) => {
      const blocker = others[i];
      if (!blocker) throw new Error('not enough seed flights');
      ctx.repos.flights.save({ ...blocker, gate, status: 'SCHEDULED', estimatedDeparture: flight.estimatedDeparture });
    });
    const res = await get(ctx.app, '/api/flights/AI-503/gate-options').expect(200);
    expect(res.body.meta.recommendedGate).toBeNull();
  });
});
