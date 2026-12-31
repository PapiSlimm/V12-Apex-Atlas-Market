import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { createRmpmIntake } from '../v12-rmpm-intake';

const KEY = 'b'.repeat(64);

test("BST's daily product requests are accepted with its own key and refused with any other", async () => {
  const app = express();
  app.use('/api', createRmpmIntake({
    serviceId: 'apexatlas', allowedSenders: ['rmpm', 'v12-trading'], requireV2: ['rmpm'],
    secretsFor: (s) => (s === 'v12-trading' ? [KEY] : []),
  }));
  const server = app.listen(0);
  try {
    const send = async (sender: string, key: string) => {
      const raw = JSON.stringify({ origin_app: sender, target_app: 'apexatlas', operation: 'marketable/ingest', organization_id: 'o', correlation_id: `bst_${Math.random()}`, issued_at: new Date().toISOString(), payload: { items: [{ type: 'product_request', id: 'p1' }], surface: 'bst-daily-product-request' } });
      const t = Math.floor(Date.now() / 1000);
      const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/marketable/ingest`, {
        method: 'POST', body: raw,
        headers: { 'content-type': 'application/json', 'X-V12-Service': sender, 'V12-Signature': `t=${t},v1=${createHmac('sha256', key).update(`${t}.${raw}`).digest('hex')}` },
      });
      return { status: r.status, body: await r.json() };
    };
    const good = await send('v12-trading', KEY);
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.accepted, 1);
    assert.equal((await send('v12-trading', 'c'.repeat(64))).status, 401);
    assert.notEqual((await send('someone-else', KEY)).status, 200);
  } finally { server.close(); }
});
