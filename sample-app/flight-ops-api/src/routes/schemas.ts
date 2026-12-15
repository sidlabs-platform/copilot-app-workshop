import { z } from 'zod';
import { FLIGHT_STATUSES } from '../domain/types.js';

export const flightNumberParam = z.object({
  flightNumber: z
    .string()
    .regex(/^AI-?\d{2,4}$/i, 'Flight number must look like AI-503')
    .transform((v) => (v.includes('-') ? v : `${v.slice(0, 2)}-${v.slice(2)}`).toUpperCase()),
});

export const flightListQuery = z.object({
  status: z.enum(FLIGHT_STATUSES).optional(),
  gate: z.string().regex(/^\d{1,2}$/).optional(),
  destination: z.string().regex(/^[A-Za-z]{3}$/).optional(),
  q: z.string().trim().max(40).optional(),
});

export const statusUpdateBody = z
  .object({
    status: z.enum(FLIGHT_STATUSES),
    delayMinutes: z.number().int().min(0).max(24 * 60).optional(),
  })
  .refine((b) => b.status !== 'DELAYED' || b.delayMinutes !== undefined, {
    message: 'delayMinutes is required when status is DELAYED',
    path: ['delayMinutes'],
  });

export const gateChangeBody = z.object({
  gate: z.string().regex(/^\d{1,2}$/, 'Gate must be a number like 14'),
  force: z.boolean().optional(),
});

export const gateOptionsQuery = z.object({
  availableOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const pnrParam = z.object({ pnr: z.string().regex(/^[A-Za-z0-9]{6}$/, 'PNR must be 6 characters') });

export const passengerSearchQuery = z.object({ name: z.string().trim().min(2).max(60) });

export const notificationsQuery = z.object({
  flightNumber: z.string().regex(/^AI-\d{2,4}$/).optional(),
  passengerId: z.string().max(40).optional(),
});
