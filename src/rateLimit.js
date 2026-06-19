// sliding window rate limiter
// instead of a fixed window (which has boundary issues), i'm tracking individual
// request timestamps per user. this way the count is always accurate within
// the trailing 60s, no matter when requests come in.
//
// for multi-instance: would need to move this to Redis sorted sets
// (ZADD + ZREMRANGEBYSCORE + ZCARD in a Lua script for atomicity)

const RATE = Number(process.env.RATE_LIMIT_PER_MIN || 5);
const WINDOW_MS = 60_000;

const windows = new Map(); // userId -> timestamp array

// clean up stale entries periodically so memory doesn't leak
setInterval(() => {
  const cutoff = Date.now() - WINDOW_MS;
  for (const [uid, ts] of windows) {
    if (ts.length === 0 || ts[ts.length - 1] < cutoff) {
      windows.delete(uid);
    }
  }
}, 30_000).unref();

export function checkAndConsume(userId, nowMs = Date.now()) {
  const cutoff = nowMs - WINDOW_MS;

  let log = windows.get(userId);
  if (!log) {
    log = [];
    windows.set(userId, log);
  }

  // drop old timestamps that fell out of the window
  let i = 0;
  while (i < log.length && log[i] <= cutoff) i++;
  if (i > 0) log.splice(0, i);

  if (log.length >= RATE) {
    const resetMs = log[0] + WINDOW_MS;
    return { ok: false, remaining: 0, resetMs };
  }

  log.push(nowMs);
  const remaining = RATE - log.length;
  const resetMs = log.length > 0 ? log[0] + WINDOW_MS : nowMs + WINDOW_MS;
  return { ok: true, remaining, resetMs };
}
