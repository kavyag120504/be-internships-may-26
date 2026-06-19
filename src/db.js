import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const dbPath = process.env.DATABASE_URL || './data/signals.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

// schema
db.exec(`
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_created ON signals(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_idem_key ON signals(idempotency_key) WHERE idempotency_key IS NOT NULL;
`);

// failure simulation
function maybeFail() {
  const rate = Number(process.env.DB_FAIL_RATE || 0);
  if (rate > 0 && Math.random() < rate) {
    const err = new Error('simulated_db_failure');
    err.code = 'SQLITE_BUSY';
    throw err;
  }
}

// wraps a db call with retries on transient failures.
// uses exponential backoff so we don't hammer the db.
export async function withRetry(fn, maxRetries = 3) {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      const transient =
        err.code === 'SQLITE_BUSY' ||
        err.code === 'SQLITE_LOCKED' ||
        (err.message && err.message.includes('simulated_db_failure'));

      if (!transient || attempt >= maxRetries) throw err;

      const delay = 50 * Math.pow(2, attempt) + Math.random() * 50;
      await new Promise(r => setTimeout(r, delay));
      attempt++;
    }
  }
}

// uses INSERT OR IGNORE so we never get the check-then-insert race.
// if the row exists already (changes===0), just fetch and return it.
export function insertOrIgnoreSignal(userId, type, payload, idemKey, nowMs) {
  maybeFail();
  const insert = db.prepare(
    'INSERT OR IGNORE INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,?,?)'
  );
  const result = insert.run(userId, type, String(payload), idemKey, nowMs);

  if (result.changes === 0) {
    const existing = db
      .prepare(
        'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE idempotency_key = ?'
      )
      .get(idemKey);
    return { row: existing, created: false };
  }

  return {
    row: {
      id: result.lastInsertRowid,
      userId,
      type,
      payload: String(payload),
      idempotencyKey: idemKey,
      createdAt: nowMs,
    },
    created: true,
  };
}

export function insertSignal(userId, type, payload, nowMs) {
  maybeFail();
  const stmt = db.prepare(
    'INSERT INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,NULL,?)'
  );
  const result = stmt.run(userId, type, String(payload), nowMs);
  return {
    row: {
      id: result.lastInsertRowid,
      userId,
      type,
      payload: String(payload),
      idempotencyKey: null,
      createdAt: nowMs,
    },
    created: true,
  };
}

export function getByIdemKey(idemKey) {
  maybeFail();
  return db
    .prepare(
      'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE idempotency_key = ?'
    )
    .get(idemKey);
}

export function listSignals(userId, limit) {
  maybeFail();
  return db
    .prepare(
      'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'
    )
    .all(userId, limit);
}
