import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Poll until the server responds on /healthz or we time out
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
      return; // server is up
    } catch {
      await wait(80);
    }
  }
  throw new Error(`Server at ${base} did not start within ${timeoutMs}ms`);
}

// helper: POST and return status code only
async function postStatus(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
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

test('rate limit: allow 5 per minute, 6th is 429', async () => {
  const dbPath = tmpDb('rl1');
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9092', RATE_LIMIT_PER_MIN: '5', DATABASE_URL: dbPath },
  });
  const base = 'http://localhost:9092';
  try {
    await waitForServer(base);

    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const code = await postStatus(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'user-rl', type: 'note', payload: String(i) },
      });
      statuses.push(code);
    }

    const counts = statuses.reduce((acc, c) => {
      acc[c] = (acc[c] || 0) + 1;
      return acc;
    }, {});

    assert.ok(counts[201] >= 5, `Expected at least 5 x 201, got: ${JSON.stringify(counts)}`);
    assert.ok(counts[429] >= 1, `Expected at least 1 x 429, got: ${JSON.stringify(counts)}`);
  } finally {
    proc.kill();
  }
});

test('rate limit: different users have independent limits', async () => {
  const dbPath = tmpDb('rl2');
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9093', RATE_LIMIT_PER_MIN: '2', DATABASE_URL: dbPath },
  });
  const base = 'http://localhost:9093';
  try {
    await waitForServer(base);

    // user-A and user-B each get 2 requests — none should be 429
    const results = await Promise.all([
      postStatus(`${base}/v1/signals`, { headers: { 'x-api-key': 'k' }, body: { userId: 'user-A', type: 'x', payload: '1' } }),
      postStatus(`${base}/v1/signals`, { headers: { 'x-api-key': 'k' }, body: { userId: 'user-B', type: 'x', payload: '1' } }),
      postStatus(`${base}/v1/signals`, { headers: { 'x-api-key': 'k' }, body: { userId: 'user-A', type: 'x', payload: '2' } }),
      postStatus(`${base}/v1/signals`, { headers: { 'x-api-key': 'k' }, body: { userId: 'user-B', type: 'x', payload: '2' } }),
    ]);

    assert.ok(
      results.every((s) => s === 201),
      `Expected all 201 for separate users, got: ${results}`
    );
  } finally {
    proc.kill();
  }
});

test('rate limit: concurrent burst respects limit', async () => {
  const dbPath = tmpDb('rl3');
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9094', RATE_LIMIT_PER_MIN: '5', DATABASE_URL: dbPath },
  });
  const base = 'http://localhost:9094';
  try {
    await waitForServer(base);

    // Fire 10 parallel requests for the same user
    const statuses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        postStatus(`${base}/v1/signals`, {
          headers: { 'x-api-key': 'k' },
          body: { userId: 'burst-user', type: 'hit', payload: String(i) },
        })
      )
    );

    const ok = statuses.filter((s) => s === 201).length;
    const denied = statuses.filter((s) => s === 429).length;

    assert.ok(ok <= 5, `Expected at most 5 allowed, got ${ok}`);
    assert.ok(denied >= 5, `Expected at least 5 denied, got ${denied}`);
  } finally {
    proc.kill();
  }
});
