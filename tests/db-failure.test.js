import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

async function waitForServer(base, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get(`${base}/healthz`, (res) => {
          res.resume();
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.setTimeout(200, () => { req.destroy(); reject(new Error('timeout')); });
      });
      return;
    } catch {
      await wait(80);
    }
  }
  throw new Error(`Server at ${base} did not start within ${timeoutMs}ms`);
}

async function postJson(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        let chunks = '';
        res.on('data', (d) => (chunks += d));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(chunks || '{}') });
          } catch {
            resolve({ status: res.statusCode, body: {} });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function tmpDb(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `signals-${name}-`));
  return path.join(dir, 'test.db');
}

test('db failure: service returns 503 or succeeds, never crashes (DB_FAIL_RATE=0.5)', async () => {
  const dbPath = tmpDb('df1');
  const proc = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      API_KEY: 'k',
      PORT: '9098',
      RATE_LIMIT_PER_MIN: '100',
      DB_FAIL_RATE: '0.5',
      DATABASE_URL: dbPath,
    },
  });
  const base = 'http://localhost:9098';
  try {
    await waitForServer(base);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        postJson(`${base}/v1/signals`, {
          headers: { 'x-api-key': 'k' },
          body: { userId: 'fail-user', type: 'test', payload: String(i) },
        })
      )
    );

    // Each request must be either success or a clean 503 — never an unhandled crash
    const validStatuses = [201, 200, 503];
    assert.ok(
      results.every((r) => validStatuses.includes(r.status)),
      `Unexpected status: ${results.map((r) => r.status)}`
    );
  } finally {
    proc.kill();
  }
});

test('db failure: idempotency key produces no duplicates after retries (DB_FAIL_RATE=0.3)', async () => {
  const dbPath = tmpDb('df2');
  const proc = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      API_KEY: 'k',
      PORT: '9099',
      RATE_LIMIT_PER_MIN: '100',
      DB_FAIL_RATE: '0.3',
      DATABASE_URL: dbPath,
    },
  });
  const base = 'http://localhost:9099';
  try {
    await waitForServer(base);

    const idem = 'retry-dedup-key';

    // Send the same idempotency key multiple times; some may hit DB failures
    // but those that succeed must all return the same id
    const results = [];
    for (let i = 0; i < 8; i++) {
      const r = await postJson(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k', 'idempotency-key': idem },
        body: { userId: 'retry-user', type: 'dedup', payload: 'same' },
      });
      results.push(r);
    }

    const successful = results.filter((r) => r.status === 200 || r.status === 201);
    assert.ok(successful.length >= 1, 'At least one request should succeed despite failures');

    const ids = successful.map((r) => r.body.id);
    assert.ok(
      ids.every((id) => id === ids[0]),
      `All successful responses must have same id, got: ${ids}`
    );
  } finally {
    proc.kill();
  }
});
