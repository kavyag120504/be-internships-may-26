import { insertSignal, insertOrIgnoreSignal, listSignals, withRetry } from './db.js';
import { checkAndConsume } from './rateLimit.js';

export async function postSignal(req, reply) {
  const idem = req.headers['idempotency-key'] || null;
  const { userId, type, payload } = req.body || {};

  if (!userId || !type || typeof payload === 'undefined') {
    return reply.code(400).send({ error: 'invalid_body' });
  }

  const { ok, remaining, resetMs } = checkAndConsume(userId);
  if (!ok) {
    reply.header('X-RateLimit-Remaining', 0);
    reply.header('X-RateLimit-Reset', resetMs);
    return reply.code(429).send({ error: 'rate_limited', remaining, resetMs });
  }

  const nowMs = Date.now();

  try {
    if (idem) {
      // INSERT OR IGNORE handles the race — safe to retry too
      const { row, created } = await withRetry(() =>
        insertOrIgnoreSignal(userId, type, payload, idem, nowMs)
      );
      return reply.code(created ? 201 : 200).send(row);
    } else {
      const { row } = await withRetry(() =>
        insertSignal(userId, type, payload, nowMs)
      );
      return reply.code(201).send(row);
    }
  } catch (err) {
    req.log.error({ err, ctx: 'postSignal' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}

export async function getSignals(req, reply) {
  const { userId, limit = 20 } = req.query || {};
  if (!userId) return reply.code(400).send({ error: 'missing_userId' });

  const lim = Math.min(Number(limit) || 20, 100);

  try {
    const rows = await withRetry(() => listSignals(userId, lim));
    return reply.code(200).send({ items: rows });
  } catch (err) {
    req.log.error({ err, ctx: 'getSignals' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}
