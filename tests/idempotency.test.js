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

test('idempotency: same key returns same resource', async () => {
  const dbPath = tmpDb('id1');
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9091', RATE_LIMIT_PER_MIN: '100', DATABASE_URL: dbPath },
  });
  const base = 'http://localhost:9091';
  try {
    await waitForServer(base);

    const idem = 'idem-key-same';
    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'idempotency-key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'idempotency-key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });

    assert.equal(a.status, 201, 'First request should be 201');
    assert.equal(b.status, 200, 'Second request with same key should be 200');
    assert.equal(a.body.id, b.body.id, 'Both responses must have the same id');
    assert.equal(a.body.idempotencyKey, b.body.idempotencyKey, 'idempotencyKey must match');
  } finally {
    proc.kill();
  }
});

test('idempotency: different keys create different resources', async () => {
  const dbPath = tmpDb('id2');
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9095', RATE_LIMIT_PER_MIN: '100', DATABASE_URL: dbPath },
  });
  const base = 'http://localhost:9095';
  try {
    await waitForServer(base);

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'idempotency-key': 'key-alpha' },
      body: { userId: 'u2', type: 'note', payload: 'first' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'idempotency-key': 'key-beta' },
      body: { userId: 'u2', type: 'note', payload: 'second' },
    });

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.id, b.body.id, 'Different keys must produce different ids');
  } finally {
    proc.kill();
  }
});

test('idempotency: concurrent requests with same key return same resource', async () => {
  const dbPath = tmpDb('id3');
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9096', RATE_LIMIT_PER_MIN: '100', DATABASE_URL: dbPath },
  });
  const base = 'http://localhost:9096';
  try {
    await waitForServer(base);

    const idem = 'concurrent-idem-key';

    // Fire 5 parallel requests with the exact same idempotency key
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        postJson(`${base}/v1/signals`, {
          headers: { 'x-api-key': 'k', 'idempotency-key': idem },
          body: { userId: 'u3', type: 'click', payload: 'p' },
        })
      )
    );

    // All must succeed (201 or 200) — never an error
    assert.ok(
      responses.every((r) => r.status === 200 || r.status === 201),
      `All should be 200/201, got: ${responses.map((r) => r.status)}`
    );

    // All must return the exact same id
    const ids = responses.map((r) => r.body.id);
    assert.ok(
      ids.every((id) => id === ids[0]),
      `All ids must be equal, got: ${ids}`
    );
  } finally {
    proc.kill();
  }
});

test('idempotency: no key creates independent signals', async () => {
  const dbPath = tmpDb('id4');
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9097', RATE_LIMIT_PER_MIN: '100', DATABASE_URL: dbPath },
  });
  const base = 'http://localhost:9097';
  try {
    await waitForServer(base);

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'u4', type: 'ping', payload: '1' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'u4', type: 'ping', payload: '2' },
    });

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.id, b.body.id, 'No key means each request is independent');
  } finally {
    proc.kill();
  }
});
