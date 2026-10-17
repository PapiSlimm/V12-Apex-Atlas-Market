import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkEmail,
  hashEmail,
  join,
  normaliseSource,
  SOURCES,
  JOINED_BODY,
  type WaitlistEntry,
  type WaitlistPort,
} from '../server/marketing/waitlist';

function port(existing: string[] = []): WaitlistPort & { rows: WaitlistEntry[] } {
  const seen = new Set(existing);
  const rows: WaitlistEntry[] = [];
  return {
    rows,
    add: async (e) => {
      if (seen.has(e.emailHash)) return { created: false };
      seen.add(e.emailHash);
      rows.push(e);
      return { created: true };
    },
  };
}

// ===========================================================================
// The membership oracle — the thing most likely to be got wrong
// ===========================================================================

test('a repeat signup is indistinguishable from a new one', async () => {
  // If the response differs, the endpoint becomes a way to ask "did this
  // person sign up?" of anyone's address. That is the whole risk of an
  // unauthenticated write that touches an email list.
  const p = port();
  const first = await join(p, { email: 'ron@example.com', source: 'og' }, 1, 's');
  const again = await join(p, { email: 'ron@example.com', source: 'og' }, 2, 's');

  assert.equal(first.ok, true);
  assert.equal(again.ok, true);
  assert.deepEqual(JOINED_BODY, { ok: true, message: JOINED_BODY.message });
  // The internal flag differs — that is for counting, and must not be sent.
  assert.equal((first as { created: boolean }).created, true);
  assert.equal((again as { created: boolean }).created, false);
  assert.equal(p.rows.length, 1, 'stored once');
});

test('case and surrounding space do not create a second row', async () => {
  const p = port();
  await join(p, { email: 'Ron@Example.com ', source: 'direct' }, 1, 's');
  const again = await join(p, { email: 'ron@example.com', source: 'direct' }, 2, 's');
  assert.equal((again as { created: boolean }).created, false);
  assert.equal(p.rows.length, 1);
});

// ===========================================================================
// What is collected, and what is refused
// ===========================================================================

test('an unrecognised source becomes direct rather than being stored', async () => {
  // Free-text source is a tracking channel and an injection surface wearing a
  // marketing hat. The allowlist is the control.
  const p = port();
  await join(p, { email: 'a@b.co', source: 'utm_campaign=<script>alert(1)</script>' }, 1, 's');
  assert.equal(p.rows[0]!.source, 'direct');
});

test('every stored source is one of the declared labels', async () => {
  const p = port();
  for (const [i, s] of ['og', 'social-paid', 'nonsense', '', null, 42].entries()) {
    await join(p, { email: `u${i}@b.co`, source: s }, i, 's');
  }
  for (const r of p.rows) assert.ok((SOURCES as readonly string[]).includes(r.source));
});

test('the row carries nothing but address, hash, source and time', async () => {
  const p = port();
  await join(p, { email: 'a@b.co', source: 'og' }, 99, 's');
  assert.deepEqual(Object.keys(p.rows[0]!).sort(), ['createdAt', 'email', 'emailHash', 'id', 'source']);
  // No tenant. A waitlist signup happens before there is a tenancy to join.
  assert.ok(!('tenantId' in p.rows[0]!));
});

test('the hash is salted, so the table is not a rainbow-table lookup', () => {
  const a = hashEmail('ron@example.com', 'salt-one');
  const b = hashEmail('ron@example.com', 'salt-two');
  const bare = hashEmail('ron@example.com', undefined);
  assert.notEqual(a, b);
  assert.notEqual(a, bare);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('a missing salt degrades rather than refusing to boot', () => {
  // A marketing salt nobody set should not take the application down.
  assert.match(hashEmail('a@b.co', undefined), /^[0-9a-f]{64}$/);
});

// ===========================================================================
// Address validation — permissive on purpose
// ===========================================================================

test('real addresses that strict regexes reject are accepted', () => {
  // Over-strict validation turns away real people, and they do not come back
  // to tell you. The authoritative test is sending mail.
  for (const good of [
    'ron+apex@example.com',
    "o'brien@example.com",
    'a@b.co',
    'ron@sub.domain.museum',
    'ron.dixon@urban-visions.io',
    'RON@EXAMPLE.COM',
  ]) {
    assert.equal(checkEmail(good).ok, true, `${good} should be accepted`);
  }
});

test('things that cannot receive mail are refused with a reason', () => {
  const cases: Array<[unknown, string]> = [
    ['', 'empty'],
    ['   ', 'empty'],
    [null, 'empty'],
    [undefined, 'empty'],
    [42, 'empty'],
    ['no-at-sign', 'malformed'],
    ['two@at@signs.com', 'malformed'],
    ['spaces in@example.com', 'malformed'],
    ['ron@nodot', 'not_addressable'],
    ['ron@.leading.com', 'not_addressable'],
    ['ron@trailing.', 'not_addressable'],
    ['ron@double..dot', 'not_addressable'],
    ['@example.com', 'malformed'],
    [`${'x'.repeat(250)}@example.com`, 'too_long'],
  ];
  for (const [input, reason] of cases) {
    const r = checkEmail(input);
    assert.equal(r.ok, false, `${String(input)} should be refused`);
    assert.equal((r as { reason: string }).reason, reason, `${String(input)}`);
  }
});

test('a refusal explains itself to the person typing', async () => {
  const r = await join(port(), { email: 'ron@nodot', source: 'og' }, 1, 's');
  assert.equal(r.ok, false);
  const detail = (r as { detail: string }).detail;
  assert.ok(detail.length > 15);
  // Addressed to a human filling in a form, not to a log reader.
  assert.ok(!/regex|RFC|validation failed/i.test(detail), detail);
});

test('a refused address is never stored', async () => {
  const p = port();
  await join(p, { email: 'garbage', source: 'og' }, 1, 's');
  assert.equal(p.rows.length, 0);
});

test('normaliseSource is total — it never throws on hostile input', () => {
  for (const v of [null, undefined, 42, {}, [], '\u0000', 'OG', ' og ']) {
    assert.ok((SOURCES as readonly string[]).includes(normaliseSource(v)));
  }
  // Case and padding are forgiven; the label still has to be real.
  assert.equal(normaliseSource(' OG '), 'og');
});

// ===========================================================================
// The route: CORS, rate limiting, and the oracle again at the HTTP layer
// ===========================================================================

import express from 'express';
import http from 'node:http';
import { mountWaitlist } from '../server/marketing/route';

const ORIGIN = 'https://apexatlas.v12multimedia.com';

/**
 * Run a test against a live server and ALWAYS close it.
 *
 * Without the finally, an assertion that throws leaks the listening socket,
 * node --test waits for the event loop to drain, and the run hangs instead of
 * reporting a failure. Found by mutation testing: the first broken mutant did
 * not fail, it timed out — which is the worst possible way for a test suite to
 * tell you something is wrong.
 */
async function withServer(
  opts: Partial<Parameters<typeof mountWaitlist>[1]>,
  body: (s: { base: string; store: ReturnType<typeof port> }) => Promise<void>,
): Promise<void> {
  const s = await serve(opts);
  try {
    await body(s);
  } finally {
    await s.close();
  }
}

async function serve(opts: Partial<Parameters<typeof mountWaitlist>[1]> = {}) {
  const app = express();
  const p = port();
  mountWaitlist(app, {
    port: p, allowedOrigins: [ORIGIN], salt: 's', limit: 3, windowMs: 60_000,
    now: () => 1_700_000_000_000, log: () => {}, ...opts,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return { base, store: p, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

const post = (base: string, body: unknown, origin?: string) =>
  fetch(`${base}/api/v1/waitlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });

test('a signup from the marketing origin is accepted', async () => {
  await withServer({}, async (s) => {
    const r = await post(s.base, { email: 'a@b.co', source: 'og' }, ORIGIN);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(s.store.rows.length, 1);
  });
});

test('a browser submission from an unlisted origin is refused', async () => {
  await withServer({}, async (s) => {
    const r = await post(s.base, { email: 'a@b.co' }, 'https://attacker.example');
    assert.equal(r.status, 403);
    assert.equal(s.store.rows.length, 0);
  });
});

test('CORS is never a wildcard', async () => {
  await withServer({}, async (s) => {
    const r = await post(s.base, { email: 'a@b.co' }, 'https://attacker.example');
    assert.notEqual(r.headers.get('access-control-allow-origin'), '*');
  });
});

test('an unconfigured deployment accepts nothing from a browser', async () => {
  // Failing closed on a marketing feature costs a signup. Failing open costs
  // the list.
  const s = await serve({ allowedOrigins: [] });
  assert.equal((await post(s.base, { email: 'a@b.co' }, ORIGIN)).status, 403);
  await s.close();
});

test('over the wire, a repeat is byte-identical to a new signup', async () => {
  await withServer({}, async (s) => {
    const a = await post(s.base, { email: 'dup@b.co', source: 'og' }, ORIGIN);
    const b = await post(s.base, { email: 'dup@b.co', source: 'og' }, ORIGIN);
    assert.equal(a.status, b.status);
    assert.equal(await a.text(), await b.text());
    assert.equal(s.store.rows.length, 1);
  });
});

test('the response never leaks whether the row was new', async () => {
  await withServer({}, async (s) => {
    const body = await (await post(s.base, { email: 'a@b.co' }, ORIGIN)).json();
    assert.ok(!('created' in body));
    assert.deepEqual(Object.keys(body).sort(), ['message', 'ok']);
  });
});

test('the rate limit bounds a scripted flood', async () => {
  await withServer({}, async (s) => {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await post(s.base, { email: `f${i}@b.co` }, ORIGIN)).status);
    assert.deepEqual(codes.slice(0, 3), [200, 200, 200]);
    assert.ok(codes.slice(3).every((c) => c === 429), JSON.stringify(codes));
    assert.equal(s.store.rows.length, 3, 'nothing stored past the limit');
  });
});

test('a malformed address is a 400 about the string, not about the list', async () => {
  await withServer({}, async (s) => {
    const r = await post(s.base, { email: 'nope' }, ORIGIN);
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.match(j.detail, /email address/i);
  });
});

test('preflight answers without touching the store', async () => {
  await withServer({}, async (s) => {
    const r = await fetch(`${s.base}/api/v1/waitlist`, { method: 'OPTIONS', headers: { origin: ORIGIN } });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
    assert.equal(s.store.rows.length, 0);
  });
});
