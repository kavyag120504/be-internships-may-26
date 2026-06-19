# Signals Challenge (Node.js + Fastify)

A production-leaning service for signal ingestion — handles rate limiting, idempotency, and DB failures gracefully.

## Setup

```bash
npm install
cp .env.example .env
# edit .env if you want to change API_KEY, PORT, etc.
```

## Running

```bash
npm run dev       # start the server
npm test          # run tests
npm run bench     # quick load test (server needs to be running)
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `API_KEY` | `change-me` | API key for auth (`X-API-Key` header) |
| `PORT` | `8080` | Server port |
| `DATABASE_URL` | `./data/signals.db` | SQLite DB path |
| `RATE_LIMIT_PER_MIN` | `5` | Max POST requests per user per minute |
| `DB_FAIL_RATE` | `0` | Simulate DB failures (0.0–1.0) |

## Endpoints

### `POST /v1/signals`
Body: `{ "userId": "string", "type": "string", "payload": "string" }`

Headers: `X-API-Key` (required), `Idempotency-Key` (optional)

Returns `201` on create, `200` if idempotency key was already used, `429` if rate limited, `503` if DB is down.

### `GET /v1/signals?userId=...&limit=...`
Returns recent signals for a user. `limit` defaults to 20, max 100.

### `GET /healthz`
Health check, no auth needed.

## What I changed and why

**Rate limiter** — rewrote it to use a sliding window instead of a fixed window. The original had a bug where you could burst 2x the limit at the window boundary. Now it tracks individual timestamps per user and prunes old ones on each request.

**Idempotency** — the original did a read-then-insert which has a race condition (two requests can both read "not found" and then both try to insert). Switched to `INSERT OR IGNORE` which lets the DB handle the uniqueness atomically. If `changes === 0`, the row already existed so we just return it.

**DB retries** — added a `withRetry` wrapper that catches transient errors (SQLITE_BUSY, etc.) and retries with backoff + jitter. Since the insert uses `OR IGNORE`, retrying is safe and won't create duplicates.

**Tests** — added tests for concurrent idempotency, burst rate limiting, DB failure handling.

See [SCALE.md](./SCALE.md) for how this would work at 10k RPS.
