/**
 * Apex Atlas's signed links to its V12 peers. A link is on only when both of its values are set:
 *
 *   V12_LINK_<PEER>_URL    where the peer runs
 *   V12_LINK_<PEER>_KEY    the key shared with that one peer
 *
 * PEER is HUB (V12 Multimedia), V12_OS, SONICSTREAM, SONICWAVE or ORION_PRIME. The names are deliberately not V12_<APP>_WEBHOOK_SECRET: the vendored intakes
 * accept any key of that shape as an INBOUND credential, so a key kept only for sending would also open this app.
 *
 * Outbound messages carry event types and counts, never a name or an email. The one inbound route is V12 OS asking
 * for totals; it is read-only and changes nothing.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { refuseForeignCertificate } from './constitution/sovereignty';

type Env = Record<string, string | undefined>;
type Data = Record<string, unknown>;
export interface SendResult {
  sent: boolean;
  status?: number;
  reason?: string;
}

const SELF = 'v12-apex-atlas';
/** This app's id in V12 OS's registry (its backend/src/core/ecosystem.js). */
const V12_OS_ID = 'apex-atlas-market';
const SKEW_MS = 5 * 60 * 1000;

function link(peer: string, env: Env): { url: string; key: string } | null {
  const url = env[`V12_LINK_${peer}_URL`]?.trim().replace(/\/+$/, '');
  const key = env[`V12_LINK_${peer}_KEY`]?.trim();
  return url && key && key.length >= 32 ? { url, key } : null;
}

async function post(url: string, headers: Record<string, string>, body: string): Promise<SendResult> {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    return r.ok
      ? { sent: true, status: r.status }
      : { sent: false, status: r.status, reason: (await r.text()).slice(0, 200) };
  } catch (e) {
    return { sent: false, reason: (e as Error)?.name === 'TimeoutError' ? 'timeout' : 'network error' };
  }
}

/** `V12-Signature: t=<unix>,v1=<hmac of "t.body">`, the scheme the hub, SonicStream and Orion Prime all verify. */
function signed(peer: string, path: string, envelope: (type: string, data: Data) => Data) {
  return async (type: string, data: Data, env: Env): Promise<SendResult> => {
    const to = link(peer, env);
    if (!to) return { sent: false, reason: 'not_configured' };
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type, source: SELF, ...envelope(type, data) });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', to.key).update(`${t}.${body}`).digest('hex');
    return post(to.url + path, { 'V12-Signature': `t=${t},v1=${v1}`, 'X-V12-Service': SELF }, body);
  };
}
const event = (_type: string, data: Data): Data => ({ createdAt: new Date().toISOString(), data });
/** The feed intake that SonicWave and Orion Prime run wants the versioned envelope. */
const feed = (_type: string, payload: Data): Data => ({ version: '1.0', occurredAt: new Date().toISOString(), payload });

/** V12 OS signs over a key-sorted body (its backend/src/core/transit.js). */
function stable(o: unknown): string {
  if (Array.isArray(o)) return `[${o.map(stable).join(',')}]`;
  if (o && typeof o === 'object') {
    const rec = o as Data;
    const fields = Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(rec[k])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(o === undefined ? null : o);
}

export function signTransit(
  key: string,
  p: { ts: number; nonce: string; tenant: string; correlation: string; body: unknown },
): string {
  const text = `v1:${p.ts}:${p.nonce}:${p.tenant}:${p.correlation}:${stable(p.body || {})}`;
  return 'sha256=' + createHmac('sha256', key).update(text).digest('hex');
}

async function toV12OS(type: string, data: Data, env: Env): Promise<SendResult> {
  const to = link('V12_OS', env);
  if (!to) return { sent: false, reason: 'not_configured' };
  const body = JSON.stringify({
    action: { type, data },
    rationale: `Apex Atlas reports ${type} for the ecosystem record.`,
  });
  const p = {
    ts: Date.now(),
    nonce: randomBytes(12).toString('hex'),
    tenant: V12_OS_ID,
    correlation: `cor_${randomBytes(8).toString('hex')}`,
    body: JSON.parse(body) as unknown,
  };
  return post(
    `${to.url}/api/v1/transit/inbound/${V12_OS_ID}`,
    {
      'x-v12-origin': V12_OS_ID,
      'x-v12-tenant': p.tenant,
      'x-v12-correlation': p.correlation,
      'x-v12-timestamp': String(p.ts),
      'x-v12-nonce': p.nonce,
      'x-v12-signature': signTransit(to.key, p),
    },
    body,
  );
}

const LINKS: [string, (type: string, data: Data, env: Env) => Promise<SendResult>][] = [
  ['V12 Multimedia', signed('HUB', '/api/ecosystem/webhook', event)],
  ['V12 OS', toV12OS],
  ['SonicStream', signed('SONICSTREAM', '/api/ecosystem/webhook', event)],
  ['SonicWave', signed('SONICWAVE', '/api/ecosystem/feed/events', feed)],
  ['Orion Prime', signed('ORION_PRIME', '/api/ecosystem/feed/events', feed)],
];

/** Fire and forget: a peer being down must never slow or break a sign-up. */
export function notifyEcosystem(type: string, data: Data = {}, env: Env = process.env): void {
  for (const [name, send] of LINKS) {
    void send(type, data, env).then((r) => {
      if (!r.sent && r.reason !== 'not_configured')
        console.error(`[ecosystem] ${type} not delivered to ${name}: ${r.status ?? ''} ${r.reason}`);
    });
  }
}

/** Proves at boot that both sides really share a key, instead of merely both having one. */
export async function logEcosystemCheck(env: Env = process.env): Promise<void> {
  for (const [name, send] of LINKS) {
    const r = await send(`${SELF}.online`, {}, env);
    if (r.sent) console.log(`[ecosystem] ${name} link: OK (${r.status})`);
    else console.error(`[ecosystem] ${name} link: NOT WORKING ${r.status ?? ''} ${r.reason ?? ''}`);
  }
}

/**
 * V12 OS asking for totals over its signed bus. Mount before the app's own body parser and before CSRF, which
 * a peer is not a browser and cannot satisfy.
 */
export function createLinkRoutes(totals: () => Data | Promise<Data>, env: Env = process.env): Router {
  const router = Router();
  const seen = new Map<string, number>();
  router.post(/^\/v12-os(\/.*)?$/, express.json({ limit: '32kb' }), async (req, res) => {
    const key = link('V12_OS', env)?.key;
    if (!key) return res.status(503).json({ dropped: true, reason: 'channel-not-established' });
    const ts = Number(req.get('x-v12-timestamp'));
    const [nonce, tenant, correlation] = ['nonce', 'tenant', 'correlation'].map((k) => req.get(`x-v12-${k}`) ?? '');
    const drop = (reason: string) => res.status(401).json({ dropped: true, reason });
    if (!ts || !nonce || !tenant || !correlation) return drop('missing-signature-headers');
    const now = Date.now();
    if (Math.abs(now - ts) > SKEW_MS) return drop('stale-timestamp');
    const want = Buffer.from(signTransit(key, { ts, nonce, tenant, correlation, body: req.body }));
    const got = Buffer.from(req.get('x-v12-signature') ?? '');
    if (want.length !== got.length || !timingSafeEqual(want, got)) return drop('bad-signature');
    for (const [k, expires] of seen) if (expires < now) seen.delete(k);
    if (seen.has(nonce)) return drop('replay');
    seen.set(nonce, now + 2 * SKEW_MS);
    // Facts may come in; permission may not (BOUNDARIES.md §1).
    const foreign = refuseForeignCertificate(req.body);
    if (foreign.ok === false) return res.status(403).json({ dropped: true, reason: foreign.reason });
    try {
      return res.json({ ok: true, app: SELF, correlation, time: new Date().toISOString(), totals: await totals() });
    } catch (e) {
      console.error('[ecosystem] totals failed:', (e as Error)?.message);
      return res.status(500).json({ error: 'internal_error' });
    }
  });
  return router;
}
