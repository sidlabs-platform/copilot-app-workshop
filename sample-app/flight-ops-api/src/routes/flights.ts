import { Router, type RequestHandler } from 'express';
import { parseBody, parseParams, parseQuery } from '../middleware/validate.js';
import type { FlightService } from '../services/flightService.js';
import type { GateChangeService } from '../services/gateChangeService.js';
import type { PassengerService } from '../services/passengerService.js';
import {
  flightListQuery,
  flightNumberParam,
  gateChangeBody,
  gateOptionsQuery,
  statusUpdateBody,
} from './schemas.js';

export function flightRoutes(deps: {
  flights: FlightService;
  gateChanges: GateChangeService;
  passengers: PassengerService;
  requireApiKey: RequestHandler;
}): Router {
  const router = Router();

  router.get('/', (req, res) => {
    const data = deps.flights.list(parseQuery(flightListQuery, req));
    res.json({ data, meta: { count: data.length, generatedAt: new Date().toISOString() } });
  });

  router.get('/:flightNumber', (req, res) => {
    const { flightNumber } = parseParams(flightNumberParam, req);
    res.json({ data: deps.flights.get(flightNumber) });
  });

  router.get('/:flightNumber/events', (req, res) => {
    const { flightNumber } = parseParams(flightNumberParam, req);
    res.json({ data: deps.flights.events(flightNumber) });
  });

  router.patch('/:flightNumber/status', deps.requireApiKey, (req, res) => {
    const { flightNumber } = parseParams(flightNumberParam, req);
    res.json({ data: deps.flights.updateStatus(flightNumber, parseBody(statusUpdateBody, req)) });
  });

  router.patch('/:flightNumber/gate', deps.requireApiKey, (req, res) => {
    const { flightNumber } = parseParams(flightNumberParam, req);
    const { gate, force } = parseBody(gateChangeBody, req);
    const result = deps.gateChanges.changeGate(flightNumber, gate, { force });
    res.json({
      data: result.flight,
      meta: { previousGate: result.previousGate, notificationsQueued: result.notifications.length },
    });
  });

  router.get('/:flightNumber/gate-options', deps.requireApiKey, (req, res) => {
    const { flightNumber } = parseParams(flightNumberParam, req);
    const { availableOnly } = parseQuery(gateOptionsQuery, req);
    const result = deps.gateChanges.getGateOptions(flightNumber, { availableOnly });
    res.json({
      data: result.options,
      meta: {
        flightNumber: result.flightNumber,
        turnaroundMinutes: result.turnaroundMinutes,
        recommendedGate: result.recommendedGate,
      },
    });
  });

  router.get('/:flightNumber/passengers', deps.requireApiKey, (req, res) => {
    const { flightNumber } = parseParams(flightNumberParam, req);
    const data = deps.passengers.manifest(flightNumber);
    res.json({ data, meta: { count: data.length } });
  });

  router.get('/:flightNumber/manifest.csv', deps.requireApiKey, (req, res) => {
    const { flightNumber } = parseParams(flightNumberParam, req);
    res
      .type('text/csv')
      .attachment(`${flightNumber}-manifest.csv`)
      .send(deps.passengers.manifestCsv(flightNumber));
  });

  return router;
}
