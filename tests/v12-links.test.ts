import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createLinkRoutes, signTransit } from '../server/v12-links';
import type { AddressInfo } from 'node:net';

const KEY_A = 'a'.repeat(40);
const KEY_B = 'b'.repeat(40);
const listen = (app: express.Express) =>
  new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });

const env = { V12_LINK_V12_OS_URL: 'https://v12-os.example', V12_LINK_V12_OS_KEY: KEY_A };

function ask(url: string, key: string, over: { ts?: number; nonce?: string; sent?: unknown; body?: unknown } = {}) {
  const body = over.body ?? { b: 1, a: [2, { z: null }] };
  const p = { ts: over.ts ?? Date.now(), nonce: over.nonce ?? 'n1', tenant: 'v12-os', correlation: 'c1', body };
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-v12-tenant': p.tenant,
      'x-v12-correlation': p.correlation,
      'x-v12-timestamp': String(p.ts),
      'x-v12-nonce': p.nonce,
      'x-v12-signature': signTransit(key, p),
    },
    body: JSON.stringify(over.sent ?? body),
  });
}

test('V12 OS can read totals once per signed request, and nobody else can', async () => {
  const a = express();
  a.use(
    '/api/ecosystem',
    createLinkRoutes(() => ({ members: 3 }), env),
  );
  a.use('/api/ecosystem', (_req, res) => res.status(418).end());
  const s = await listen(a);
  const url = `${s.url}/api/ecosystem/v12-os`;
  try {
    const ok = await ask(url, KEY_A);
    assert.equal(ok.status, 200);
    assert.deepEqual(((await ok.json()) as { totals: unknown }).totals, { members: 3 });
    assert.equal((await ask(url, KEY_A)).status, 401, 'replayed');
    assert.equal((await ask(url, KEY_B, { nonce: 'n2' })).status, 401, 'wrong key');
    assert.equal((await ask(url, KEY_A, { nonce: 'n3', ts: Date.now() - 600_000 })).status, 401, 'stale');
    assert.equal((await ask(url, KEY_A, { nonce: 'n4', sent: { b: 2 } })).status, 401, 'altered body');
    assert.equal((await fetch(url, { method: 'POST' })).status, 401, 'unsigned');
    assert.equal((await ask(`${url}/anything`, KEY_A, { nonce: 'n5' })).status, 200, 'V12 OS adds a path');
    const foreign = await ask(url, KEY_A, { nonce: 'n6', body: { certificateOfRelease: 'x' } });
    assert.equal(foreign.status, 403, 'a peer may send facts, not permission');
    assert.equal((await fetch(`${s.url}/api/ecosystem/other`)).status, 418, 'other routes are untouched');
  } finally {
    await s.close();
  }
});

test('with no key the route is closed', async () => {
  const a = express();
  a.use(createLinkRoutes(() => ({}), {}));
  const s = await listen(a);
  try {
    assert.equal((await ask(`${s.url}/v12-os`, KEY_A)).status, 503);
  } finally {
    await s.close();
  }
});
