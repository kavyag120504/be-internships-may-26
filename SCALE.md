# Scale Plan

How I'd take this from a single-process SQLite setup to handling 10k requests/sec.

## Data model / indexes

Right now the schema has:
- UNIQUE on `idempotency_key` — handles dedup at the DB level
- Composite index on `(user_id, created_at)` — makes the GET endpoint fast
- Partial index on `idempotency_key WHERE NOT NULL` — so NULL keys don't bloat the index

At scale I'd switch to Postgres and keep the same indexes. Could also add hash partitioning on `user_id` (maybe 16 partitions) if one hot user starts slowing down writes for everyone else.

## Idempotency across instances

Currently using SQLite's `INSERT OR IGNORE` — works because all requests hit the same DB file, and the UNIQUE constraint makes it atomic.

With multiple instances behind a load balancer, they'd all point at the same Postgres. `INSERT ... ON CONFLICT DO NOTHING` gives the same behaviour. The idempotency keys would need a TTL — I'd go with a pg_cron job that runs `DELETE FROM signals WHERE created_at < now() - interval '24 hours'` nightly. Simpler than handling expiry at the application level and doesn't add a Redis dependency just for TTL.

Could also put a Redis layer in front (`SET key NX EX 86400`) for faster lookups if the DB becomes the bottleneck, but that adds complexity so I'd only do it if needed.

## Rate limiting across instances

Right now the rate limiter uses an in-memory Map, which is fine for a single process. But if there are multiple instances, each one has its own Map and a user could get 5x the limit by hitting different servers.

Fix: use Redis sorted sets. Each request does:
1. `ZREMRANGEBYSCORE userId 0 (now - 60000)` — prune old entries
2. `ZCARD userId` — count remaining
3. If under limit, `ZADD userId now requestId`

These three commands need to be atomic, so wrap them in a Redis Lua script. Redis is single-threaded so there's no race.

## Observability

- Fastify already logs JSON, so just ship those to something like Loki or CloudWatch
- Add a `/metrics` endpoint with prom-client for Prometheus scraping — request counts, latency histogram, rate limit hits, DB error counts
- Alert if error rate goes above a few percent or p99 latency spikes

## Failure modes

- **DB busy/locked**: the `withRetry` wrapper handles this — 3 retries with exponential backoff + jitter
- **DB fully down**: after retries are exhausted, return 503. If I had more time I'd add a proper circuit breaker that short-circuits to 503 immediately after N consecutive failures, and periodically retries to see if the DB is back
- **Redis down** (in a multi-instance setup): fail open — let requests through without rate limiting, and log a warning. Blocking all users because Redis is down would be worse
- **Instance crash**: health check endpoint already exists, load balancer removes it from rotation

## 10k RPS — what it would look like

Rough setup:
- **App servers**: 4-6 Node.js instances (Fastify handles ~2k RPS per instance easily), behind an ALB
- **Database**: Postgres (something like RDS `db.r6g.xlarge`), with pgBouncer for connection pooling. 10k inserts/sec is doable with WAL + connection pool
- **Redis**: one instance for rate limiting + optional idempotency caching. Even a small Redis handles 100k+ ops/sec so this won't be the bottleneck
- **Read replicas**: route GET requests to a read replica to take load off primary

That would probably run around $800-1200/month on AWS depending on exact sizing. Main cost driver is the DB instance.

If writes become the bottleneck, could add a message queue (SQS) in front — accept the signal, return 201, process asynchronously. But that changes the API semantics so I'd avoid it unless necessary.
