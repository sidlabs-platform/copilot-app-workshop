# flight-ops-api ✈️

REST API for a **fictional** Air India flight-operations desk at Delhi (DEL) Terminal 3: today's departures, gates, passenger manifests, gate-change and cancellation notifications, delay alerts and on-time performance.

> Demo application for GitHub Copilot sessions. All data is synthetic. Never put real Air India code or passenger data here.

## Quick start

```bash
npm install
npm run dev          # http://localhost:3000/api
npm test             # Vitest + supertest
npm run lint && npm run typecheck && npm run build
```

Try it:

```bash
curl localhost:3000/api/flights?status=DELAYED
curl localhost:3000/api/flights/AI-503/events
curl localhost:3000/api/stats/on-time
curl -X PATCH localhost:3000/api/flights/AI-503/gate \
  -H 'x-api-key: dev-ops-key' -H 'content-type: application/json' -d '{"gate":"16"}'
```

| Env var | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `OPS_API_KEY` | `dev-ops-key` (non-production only) | Key for operations endpoints (`x-api-key` header) |
| `DATA_FILE` | unset | Persist the in-memory DB to a JSON snapshot on shutdown and reload it (with migrations) on start |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |

## Working with persisted data

By default the database is rebuilt from seed data on every start. To keep changes between restarts:

```bash
DATA_FILE=.data/flight-ops.json npm run dev     # saved on Ctrl+C, reloaded and migrated on start
npm run db:migrate -- .data/flight-ops.json 2   # roll the snapshot back to schema version 2
npm run db:migrate -- .data/flight-ops.json     # and forward to the latest
```

## API

Full contract: [`docs/openapi.yaml`](docs/openapi.yaml).

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/api/flights` | – | Departures, filter by `status`, `gate`, `destination`, `q` |
| GET | `/api/flights/:flightNumber` | – | One flight |
| GET | `/api/flights/:flightNumber/events` | – | Status / gate / delay timeline |
| GET | `/api/flights/:flightNumber/gate-options` | key | Gate availability and conflicts; `?availableOnly=true` hides unavailable gates |
| PATCH | `/api/flights/:flightNumber/status` | key | Status transitions (state machine), delays, cancellations |
| PATCH | `/api/flights/:flightNumber/gate` | key | Gate change with 45-min conflict check + passenger notifications |
| GET | `/api/flights/:flightNumber/passengers` | key | Manifest (PII) |
| GET | `/api/flights/:flightNumber/manifest.csv` | key | Manifest CSV export |
| GET | `/api/gates` | – | Gates with their flights |
| GET | `/api/stats/on-time` | – | On-time performance |
| GET | `/api/bookings/:pnr` | – | Passenger self-service lookup (masked name) |
| GET | `/api/passengers?name=` | key | Passenger search |
| GET | `/api/notifications` | key | Outbound passenger notifications |
| GET | `/api/ops-alerts` | key | Delay alerts raised for operations |

Gate options are a read-only preview, not a reservation. Availability uses the same conflict check as an unforced gate move. The current gate can be unavailable even though PATCH to the unchanged gate is a no-op.

## Architecture

```
routes (zod validation, auth) ──► services ──► repositories ──► in-memory Database
                                    │                              ▲
                                    └► NotificationQueue ─► sms/email/push stubs
                                                                   │
                              migrations (up/down) + JSON snapshots ┘
```

- **Flight status** follows a state machine (`SCHEDULED → BOARDING → DEPARTED → ARRIVED`, with `DELAYED` / `CANCELLED`). Delays recalculate estimated times and raise ops alerts (INFO / WARNING / CRITICAL, de-duplicated for 10 minutes).
- **Notifications** fan out to each passenger's preferred channels, dispatch asynchronously with jitter and retries, and are recorded with their delivery status.
- **Migrations** live in `src/store/migrations/`, each with `up` and `down`. Run `npm run db:migrate -- data.json [version]` to migrate a snapshot up or down.
- **PII**: the logger redacts `name`, `pnr`, `email` and `phone`; the request logger never logs query strings.

## Copilot customization in this repo

- `.github/copilot-instructions.md`: short always-on conventions
- `AGENTS.md`: layout and rules for agents
- `.github/skills/release-notes/`: sprint release notes skill
- `.github/agents/`: `spec-writer`, `implementer`, `test-writer`, `security-reviewer` pipeline
