/**
 * V12 R.M.P.M INTAKE — universal drop-in receiver for the operations R.M.P.M
 * sends. Companion to `v12-feed-intake.ts`, same shape, same guarantees.
 *
 * Copy this file into any V12 app and mount it BEFORE express.json():
 *
 *     import { createRmpmIntake } from './v12-rmpm-intake.ts';
 *     app.use('/api', createRmpmIntake({ serviceId: 'ceos' }));
 *
 * Then in R.M.P.M: <APP>_BASE_URL=https://<host>/api
 *
 * Endpoints (all POST — R.M.P.M signs a body on every call, and a GET with a
 * signed body is not a thing):
 *
 *     /health              reachability; every R.M.P.M client calls it first
 *     /identity/federate   Article IX §9.5 — a handoff token for an assertion
 *     /marketable/ingest   Article XIV §14.11 — marketable product data
 *     /commission/ack      Article XIV §14.6 — we accept, or refuse and say why
 *     /commission/deliver  the finished result, with its reach figure attached
 *
 * Without this file those operations reach a 404 — and in a single-page app the
 * SPA catch-all turns that 404 into a 200 with an HTML body, so R.M.P.M's
 * client throws while parsing JSON and the error names the wrong layer
 * entirely. That failure is the reason this exists.
 *
 * Contract: `X-V12-Service` names the sender and a signature proves it. TWO
 * schemes are accepted, because the ecosystem is mid-migration:
 *
 *   v2 (preferred, DATAVIST's, now the ecosystem's)
 *     X-V12-Timestamp, X-V12-Nonce, X-V12-Signature
 *     hex hmac-sha256 over "METHOD\nPATH\nTS\nNONCE\nsha256hex(body)"
 *     The method and path are signed, so a captured signature is admissible at
 *     exactly one endpoint; the nonce is single-use, so it is admissible once.
 *
 *   v1 (accepted, being retired)
 *     V12-Signature: t=<unix>,v1=<hex hmac-sha256 over "t.rawBody">
 *
 * If ANY v2 header is present, v2 is what is checked — there is deliberately no
 * fallback to v1 after a failed v2, because an attacker able to strip a header
 * must not be able to choose the weaker scheme. And because stripping ALL the
 * v2 headers leaves nothing here to see, a sender that has once presented a
 * verified v2 signature is refused v1 from then on (see AdoptionStore). Header
 * rules alone cannot close that last downgrade.
 *
 * Nonces: single-use needs somewhere to stake the claim. The default store is
 * an in-process Map, which is correct for one process and WRONG for several —
 * with N workers a replay succeeds N-1 times out of N. If this app runs more
 * than one worker, pass `nonces` backed by Redis (SET NX EX). The Map is the
 * development default, not the deployment one.
 *
 * Secrets: tried in order — V12_<SENDER>_WEBHOOK_SECRET,
 * V12_<SENDER>_SIGNING_SECRET, V12_<SELF>_WEBHOOK_SECRET, V12_WEBHOOK_SECRET,
 * ECOSYSTEM_SECRET, ECOSYSTEM_HMAC_SECRET. No configured secret = every
 * request refused (fail-closed). Never accept unsigned traffic.
 *
 * Self-contained: express + node built-ins only. Nothing here imports from the
 * host application, so the file is identical in every repository and a fix
 * made once is a fix everywhere.
 */
import express, { Request, Response, Router } from 'express';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

// ── V12-Signature verification (vendored construction — do not alter) ───────

const SERVICE_ID_PATTERN = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** True on first use of `key`. Redis in production; the Map below otherwise. */
export interface NonceStore { claim(key: string, ttlSeconds: number): boolean | Promise<boolean> }

/**
 * The migration ratchet: which senders have proved they speak v2.
 *
 * The nonce is worth nothing against a header-stripping attacker while v1 is
 * still accepted from the same sender. R.M.P.M puts a valid v1 signature beside
 * every v2 signature it sends — so peers who have not adopted keep working —
 * and deleting all three v2 headers leaves a request nothing in this file can
 * distinguish from a genuine v1 caller's. Header rules closed "delete one" and
 * "blank one"; they cannot close "delete all three", because the distinguishing
 * fact is not in the request.
 *
 * It is in the history. A sender that has presented one *verified* v2 signature
 * has proved it speaks v2, and a later v1 request from it is a downgrade or a
 * rollback. `record` is called only after verification: recording the sight of
 * v2 headers would let anyone who can reach the endpoint lock a peer out of v1
 * with one forged request.
 *
 * The default is per-process, and it fails OPEN. With several workers a peer
 * recorded on worker 1 is unrecorded on the rest, and each of those accepts the
 * v1 downgrade; a restart clears it for everyone at once. Back it with the same
 * Redis as the nonces in any deployment running more than one process, which is
 * most of them.
 *
 * ROLLBACK. Read this before deploying, not during the incident.
 *
 * Once R.M.P.M's first v2 call to this app succeeds, v1 from `rmpm` is refused
 * here for good. So reverting R.M.P.M to v1-only — a reasonable thing to want
 * if v2 turns out to have a problem — takes every adopted peer down at once,
 * and the recovery differs by store:
 *
 *   MemoryAdoptionStore  restart the process. The ratchet clears, and v1 works
 *                        again. (Which is also why it is not a deployment
 *                        store: anything that recovers by restarting also
 *                        re-opens by restarting.)
 *   Redis-backed         DEL the key for `rmpm`. It will not clear on its own.
 *
 * If you want a rollback that does not need either, set `requireV2` to [] and
 * pass an AdoptionStore whose `record` is a no-op: the ratchet is then purely
 * configuration and reverts with a deploy.
 */
export interface AdoptionStore {
  speaksV2(sender: string): boolean | Promise<boolean>;
  record(sender: string): void | Promise<void>;
}

export class MemoryAdoptionStore implements AdoptionStore {
  private seen = new Set<string>();
  speaksV2(sender: string) { return this.seen.has(sender); }
  record(sender: string) { this.seen.add(sender); }
}

/**
 * Per-process, and therefore only correct in a single-process deployment.
 *
 * With several workers this is several registers wearing one name: a nonce
 * claimed on worker 1 is unclaimed on the rest, so a replay succeeds on every
 * worker that has not seen it. That is not a small weakening of the control —
 * it is most of it. Pass a Redis-backed store when the app runs more than one
 * process.
 */
export class MemoryNonceStore implements NonceStore {
  private seen = new Map<string, number>();
  claim(key: string, ttlSeconds: number): boolean {
    const now = Date.now();
    for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
    if (this.seen.has(key)) return false;
    this.seen.set(key, now + ttlSeconds * 1000);
    return true;
  }
}

function sha256hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function stringToSign(method: string, path: string, ts: string, nonce: string,
                      body: string | Buffer): string {
  return `${method.toUpperCase()}\n${path}\n${ts}\n${nonce}\n${sha256hex(body)}`;
}

/**
 * What gets written to the nonce store for one presentation — derived from the
 * SECRET and the NONCE, and containing neither in the clear.
 *
 * Not the sender's service id: it is not inside the signed string, so a caller
 * may put anything matching SERVICE_ID_PATTERN there. This file resolves
 * secrets through a chain ending in sender-independent fallbacks
 * (V12_WEBHOOK_SECRET, ECOSYSTEM_SECRET) and `allowedSenders` is optional — so
 * on a deployment with a shared ecosystem secret, one captured request
 * replayed as `aaaa1`, `aaaa2`, `aaaa3` verifies every time and lands in a
 * fresh namespace every time.
 *
 * Not a fixed-message digest of the secret either: that is a stable offline
 * verifier for the shared secret, sitting in a store that is often a shared
 * Redis. Folding the request's random nonce in means testing a guess against a
 * stolen entry also needs the nonce, and whoever has that already holds the
 * signature, which tests a guess equally well.
 */
function claimKey(secret: string, nonce: string): string {
  return createHmac('sha256', secret).update(`v12-nonce|${nonce}`).digest('hex');
}

/**
 * v2. Everything but the nonce claim, which the caller stakes only after this
 * returns true — claiming before verifying would let anyone who can reach the
 * endpoint burn a nonce they merely observed, turning an eavesdropper into a
 * denial of service against the sender.
 */
function verifyV2(secret: string, method: string, path: string, body: string,
                  ts: string, nonce: string, given: string,
                  skewSec: number): boolean {
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(Math.floor(Date.now() / 1000) - t) > skewSec) return false;
  if (!NONCE_PATTERN.test(nonce)) return false;
  const expected = createHmac('sha256', secret)
    .update(stringToSign(method, path, ts, nonce, body)).digest('hex');
  // Compared as hex TEXT of equal length, for the reason given below.
  // Lower-cased first: DATAVIST compares decoded buffers, which makes its
  // check case-insensitive, and a peer emitting uppercase hex must not verify
  // there and fail here. A signature's case is not a secret.
  const a = Buffer.from(given.toLowerCase());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function verifySignature(secret: string, rawBody: string, header: string,
                         toleranceSec = 300): boolean {
  const parts = Object.fromEntries(
    header.split(',').map((kv) => kv.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  // Compared as hex TEXT of equal length. Buffer.from(hex, 'hex') on the
  // caller's half silently truncates invalid input, which can make a wrong
  // signature compare equal to a prefix of the right one.
  const a = Buffer.from(parts.v1);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function envKey(id: string): string {
  return id.toUpperCase().replace(/-/g, '_');
}

// ── shapes ──────────────────────────────────────────────────────────────────

export interface FederatedIdentity {
  subject: string;
  organization_id: string;
  display_name?: string;
  role?: string;
  tier?: string;
  scopes?: string[];
}

export interface MarketableItem {
  id?: string;
  type?: string;
  [field: string]: unknown;
}

export interface CommissionEvent {
  phase: 'ack' | 'deliver';
  commission_id: string;
  accepted?: boolean;
  state?: string;
  detail?: string;
  reach?: Record<string, unknown>;
  journey_id?: string | null;
  correlation_id?: string;
  received_at: string;
}

export interface RmpmIntakeOptions {
  /** This app's service id, e.g. "ceos", "sociofy", "apex-atlas". */
  serviceId: string;
  /** Override secret resolution. Default: the env lookup described above. */
  secretsFor?: (senderId: string) => string[];
  /** Seconds a signature's timestamp may be out of step. Default 300. */
  toleranceSec?: number;
  /**
   * Turn a handoff token into an identity, or undefined to refuse.
   *
   * Injected, never defaulted. Identity is the host application's to decide,
   * and a default that says yes would be a back door with a ceremony in front
   * of it. Unset means every federation attempt is refused, honestly.
   */
  federate?: (handoffToken: string) => Promise<FederatedIdentity | undefined>;
  /** Persist a marketable item. Return false to count it as not stored. */
  onMarketable?: (item: MarketableItem, context: {
    surface: string; correlationId?: string;
  }) => Promise<boolean | void> | boolean | void;
  /** Persist a commission acknowledgement or delivery. */
  onCommission?: (event: CommissionEvent) => Promise<void> | void;
  /** Which senders may call at all. Default: any that has a shared secret. */
  allowedSenders?: string[];
  /**
   * Where single-use nonces are staked. Default: an in-process Map, which is
   * correct for one worker and wrong for several — see MemoryNonceStore.
   */
  nonces?: NonceStore;
  /**
   * Which senders have proved they speak v2, so v1 from them is refused as a
   * downgrade. Default: an in-process Set — see AdoptionStore.
   */
  adoption?: AdoptionStore;
  /**
   * Senders that must present v2 from their very first call. The ratchet
   * cannot cover a peer's first request, because nothing is on file yet; name
   * a peer here as soon as you know it has adopted.
   */
  requireV2?: string[];
}

export const OPERATIONS = [
  'health', 'identity/federate', 'marketable/ingest',
  'commission/ack', 'commission/deliver',
] as const;

// ── intake factory ──────────────────────────────────────────────────────────

export function createRmpmIntake(opts: RmpmIntakeOptions): Router {
  const router = Router();
  const tolerance = opts.toleranceSec ?? 300;
  const nonces = opts.nonces ?? new MemoryNonceStore();
  const adoption = opts.adoption ?? new MemoryAdoptionStore();
  const requireV2 = new Set(opts.requireV2 ?? []);
  const recentCommissions: CommissionEvent[] = [];
  const recentMarketable: MarketableItem[] = [];

  const secretsFor = opts.secretsFor ?? ((senderId: string) => [
    process.env[`V12_${envKey(senderId)}_WEBHOOK_SECRET`],
    process.env[`V12_${envKey(senderId)}_SIGNING_SECRET`],
    process.env[`V12_${envKey(opts.serviceId)}_WEBHOOK_SECRET`],
    process.env.V12_WEBHOOK_SECRET,
    process.env.ECOSYSTEM_SECRET,
    process.env.ECOSYSTEM_HMAC_SECRET,
  ].filter((s): s is string => typeof s === 'string' && s.length >= 32));

  /**
   * The raw parser is attached PER ROUTE, never with router.use().
   *
   * This router mounts at /api, where the host application keeps its own
   * routes. A router-wide express.raw() buffers the body of every /api request
   * that enters the router — including the ones that fall straight through to
   * the host's own handlers — and express.json() further down the stack skips
   * a request whose body has already been read. Every unrelated endpoint would
   * then receive a Buffer where it expected an object, and the failure looks
   * like a bug in those endpoints rather than in this file.
   */
  const raw = express.raw({ type: '*/*', limit: '512kb' });

  const verified = async (req: Request, res: Response, next: () => void) => {
   try {
    /**
     * A header sent twice arrives as an array, and an ambiguous signature
     * header is not a signature. Refusing the array outright — rather than
     * taking the first or the last — means no argument about which copy a
     * proxy in the middle would have honoured.
     */
    const one = (v: string | string[] | undefined): string | undefined =>
      typeof v === 'string' ? v : undefined;
    const offered = (v: string | string[] | undefined) => v !== undefined;

    const sender = one(req.headers['x-v12-service']);
    const ts = one(req.headers['x-v12-timestamp']);
    const nonce = one(req.headers['x-v12-nonce']);
    const sigV2 = one(req.headers['x-v12-signature']);
    const signature = one(req.headers['v12-signature']);
    // v2 if the caller offered ANY v2 header — not all three, and offered
    // counts a duplicated header too, so sending one twice does not downgrade.
    //
    // This was written as "all three" first, and pressing delete defeated it:
    // R.M.P.M sends both schemes on every call, so every v2 request carries a
    // valid v1 header beside it, and stripping one v2 header made the receiver
    // fall through to the scheme with no nonce and no path binding. A passive
    // eavesdropper could then replay the capture for the whole tolerance
    // window with no key and no interception. A partial v2 offer is a tampered
    // v2 offer, and it is judged as v2 — which fails.
    //
    // x-v12-signature is deliberately NOT a marker, although v2 uses it: it was
    // also R.M.P.M's retired detached signature, so a peer that vendored the
    // old client would be refused for a scheme it never offered. Post-ratchet
    // it buys nothing — the only case it uniquely catches is an attacker who
    // strips exactly two of the three named headers, and anyone who can strip
    // two can strip three.
    const v2 = offered(req.headers['x-v12-timestamp'])
               || offered(req.headers['x-v12-nonce']);
    if (typeof sender !== 'string' || !SERVICE_ID_PATTERN.test(sender)
        || (!v2 && typeof signature !== 'string')) {
      return res.status(401).json({
        error: 'unsigned',
        detail: 'Requires X-V12-Service plus either X-V12-Timestamp/Nonce/'
              + 'Signature (v2) or V12-Signature: t=<unix>,v1=<hex> (v1).',
      });
    }
    if (opts.allowedSenders && !opts.allowedSenders.includes(sender)) {
      console.warn(`[rmpm-intake:${opts.serviceId}] "${sender}" is not on the allowlist`);
      return res.status(401).json({ error: 'unverifiable' });
    }

    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const candidates = secretsFor(sender);
    if (!candidates.length) {
      // Distinct in the log, identical on the wire. An unconfigured secret
      // refusing everything looks exactly like a wrong secret refusing
      // everything, and only one of those is fixed by rotating a key.
      console.error(`[rmpm-intake:${opts.serviceId}] no shared secret for ` +
                    `"${sender}" — set V12_${envKey(sender)}_WEBHOOK_SECRET`);
      return res.status(401).json({ error: 'unverifiable' });
    }
    // req.path is the path within this router; req.originalUrl is what the
    // sender addressed and therefore what it signed. Split off the query: the
    // signed string does not cover it, which is why a signed request may not
    // carry one.
    const [addressed, query] = (req.originalUrl || req.url).split('?');
    if (v2 && query) {
      console.warn(`[rmpm-intake:${opts.serviceId}] signed request carried a query string`);
      return res.status(401).json({ error: 'unverifiable' });
    }
    // The ratchet, before any signature work: this sender has already proved it
    // speaks v2, so a v1 request from it is a downgrade or a rollback.
    if (!v2 && (requireV2.has(sender) || await adoption.speaksV2(sender))) {
      console.warn(`[rmpm-intake:${opts.serviceId}] v1 from "${sender}", which ` +
                   `has already presented a verified v2 signature — refusing ` +
                   `the downgrade`);
      return res.status(401).json({ error: 'unverifiable' });
    }

    // Which secret verified, not merely whether one did: the claim key is
    // derived from it, so `some` is not enough.
    const matched = candidates.find((s) => v2
      ? verifyV2(s, req.method, addressed, body, ts ?? '', nonce ?? '',
                 sigV2 ?? '', tolerance)
      : verifySignature(s, body, signature as string, tolerance));
    if (!matched) {
      console.warn(`[rmpm-intake:${opts.serviceId}] signature refused from "${sender}"`);
      return res.status(401).json({ error: 'unverifiable' });
    }
    // Staked only now, with the signature already proving the sender holds the
    // secret. `2 * tolerance + 1`: a signature timestamped at now+tolerance is
    // admissible until now+2*tolerance inclusive, so a claim expiring exactly
    // then leaves one second in which the record is gone and the request is
    // still in the window.
    if (v2 && !(await nonces.claim(claimKey(matched, nonce as string),
                                   tolerance * 2 + 1))) {
      console.warn(`[rmpm-intake:${opts.serviceId}] replayed nonce from "${sender}"`);
      return res.status(401).json({ error: 'unverifiable' });
    }

    let envelope: any;
    try {
      envelope = body ? JSON.parse(body) : {};
    } catch {
      return res.status(400).json({ error: 'body is not JSON' });
    }

    /**
     * `X-V12-Service` names the sender; `origin_app` in the body is the same
     * claim, and unlike the header it is inside the signed string. Where both
     * are present they must agree.
     *
     * This is not pedantry about redundant fields. Without it, an on-path
     * attacker takes one genuine v2 request, rewrites the header to name a
     * different application, and — on any deployment resolving a shared
     * ECOSYSTEM_SECRET, which the fallback chain above produces by default —
     * the signature still verifies. The ratchet then arms under a name nobody
     * uses, while the real sender is never recorded and stays downgradable
     * forever. Requiring agreement binds the unsigned header to the signed
     * body, so the name the ratchet remembers is one the signature covered.
     */
    const claimed = typeof envelope?.origin_app === 'string'
      ? envelope.origin_app : undefined;
    if (claimed && claimed !== sender) {
      console.warn(`[rmpm-intake:${opts.serviceId}] body origin_app ` +
                   `"${claimed}" does not match X-V12-Service "${sender}"`);
      return res.status(422).json({ error: 'sender mismatch' });
    }

    // The ratchet arms here and nowhere earlier: after verification, after the
    // nonce, and after the header has been proved to agree with the signed
    // body. Only a sender the signature actually named is remembered.
    if (v2 && claimed) await adoption.record(sender);

    (req as any).v12Envelope = envelope;
    (req as any).v12Sender = sender;
   } catch (err) {
    // Express 4 does not catch a rejected promise from an async middleware: it
    // becomes an unhandledRejection and the request never gets a response at
    // all. The store this file recommends for production is Redis-backed, and
    // a Redis that is down throws — so the failure mode without this catch is
    // "every signed request hangs", during exactly the incident you least want
    // to be debugging. Fail closed, visibly.
    console.error(`[rmpm-intake:${opts.serviceId}] verification threw`, err);
    return res.status(401).json({ error: 'unverifiable' });
   }
   // Outside the catch, deliberately. A synchronous throw from a downstream
   // handler would otherwise be caught here, logged as a verification failure
   // and answered 401 — and if that handler had already written a response,
   // answering it again throws ERR_HTTP_HEADERS_SENT on top. Authentication
   // catches authentication's errors and nobody else's.
   next();
  };

  /** R.M.P.M puts the operands in `payload` and the tenant at the top level. */
  function operands(req: Request): Record<string, any> {
    const env = (req as any).v12Envelope ?? {};
    const payload = (env && typeof env.payload === 'object' && env.payload) || {};
    return { ...env, ...payload };
  }

  // ── reachability ──────────────────────────────────────────────────────────
  router.post('/health', raw, verified, (_req: Request, res: Response) => {
    res.json({ ok: true, app: opts.serviceId, accepts: OPERATIONS,
               federation: Boolean(opts.federate) });
  });

  // ── Article IX §9.5 — identity is federated, never re-registered ──────────
  router.post('/identity/federate', raw, verified,
              async (req: Request, res: Response) => {
    const { handoff_token } = operands(req);
    if (typeof handoff_token !== 'string' || handoff_token.length < 8) {
      return res.status(422).json({ valid: false, error: 'handoff_token is required' });
    }
    if (!opts.federate) {
      console.warn(`[rmpm-intake:${opts.serviceId}] identity/federate is not wired; refusing`);
      return res.json({ valid: false,
                        error: 'federation is not configured on this deployment' });
    }
    try {
      const identity = await opts.federate(handoff_token);
      return identity ? res.json({ valid: true, ...identity })
                      : res.json({ valid: false });
    } catch (err) {
      console.error(`[rmpm-intake:${opts.serviceId}] federate failed`, err);
      return res.status(500).json({ valid: false });
    }
  });

  // ── Article XIV §14.11 — marketable product and information data ──────────
  router.post('/marketable/ingest', raw, verified,
              async (req: Request, res: Response) => {
    const body = operands(req);
    const items: MarketableItem[] = Array.isArray(body.items) ? body.items : [];
    const surface = typeof body.surface === 'string' ? body.surface : 'unspecified';
    if (!items.length) return res.status(422).json({ error: 'items[] is required' });

    let stored = 0;
    for (const item of items) {
      const withId = { id: `mkt_${randomUUID()}`, ...item };
      try {
        const verdict = await opts.onMarketable?.(withId, {
          surface, correlationId: body.correlation_id,
        });
        if (opts.onMarketable && verdict === false) continue;
        if (!opts.onMarketable) {
          recentMarketable.unshift(withId);
          recentMarketable.length = Math.min(recentMarketable.length, 200);
        }
        stored += 1;
      } catch (err) {
        console.error(`[rmpm-intake:${opts.serviceId}] could not store an item`, err);
      }
    }

    // Partial success is reported as partial success. A 200 carrying a count
    // the sender cannot act on would let a silent failure look like delivery,
    // and R.M.P.M's §14.11 duty is discharged against what was received.
    return res.status(stored === items.length ? 200 : 207)
              .json({ accepted: stored, submitted: items.length, surface });
  });

  // ── Article XIV §14.6 — the commission channel ────────────────────────────
  async function note(event: CommissionEvent) {
    if (!event.commission_id) {
      return { recorded: false, error: 'commission_id is required' };
    }
    recentCommissions.unshift(event);
    recentCommissions.length = Math.min(recentCommissions.length, 200);
    try {
      await opts.onCommission?.(event);
    } catch (err) {
      console.error(`[rmpm-intake:${opts.serviceId}] onCommission failed`, err);
      return { recorded: false, error: 'could not persist' };
    }
    return { recorded: true, commission_id: event.commission_id, phase: event.phase };
  }

  router.post('/commission/ack', raw, verified, async (req: Request, res: Response) => {
    const b = operands(req);
    res.json(await note({
      phase: 'ack', commission_id: String(b.commission_id ?? ''),
      accepted: Boolean(b.accepted), detail: String(b.detail ?? ''),
      correlation_id: b.correlation_id, received_at: new Date().toISOString(),
    }));
  });

  router.post('/commission/deliver', raw, verified,
              async (req: Request, res: Response) => {
    const b = operands(req);
    res.json(await note({
      phase: 'deliver', commission_id: String(b.commission_id ?? ''),
      state: String(b.state ?? ''),
      reach: (b.reach && typeof b.reach === 'object') ? b.reach : {},
      journey_id: b.journey_id ?? null, correlation_id: b.correlation_id,
      received_at: new Date().toISOString(),
    }));
  });

  // An operation under one of these prefixes that is not implemented gets a
  // JSON 404 that names what IS implemented. Without this the SPA catch-all
  // answers 200 with index.html and the caller fails while parsing, pointing
  // at the wrong layer.
  router.post(['/commission', '/commission/*', '/marketable', '/marketable/*',
               '/identity', '/identity/*'], raw, verified,
              (req: Request, res: Response) => {
    res.status(404).json({ error: 'unsupported_operation', path: req.path,
                           supported: OPERATIONS });
  });

  // Read-only views, for the host app to expose behind its own admin guard.
  (router as any).recentCommissions = (limit = 50) =>
    recentCommissions.slice(0, Math.max(1, Math.min(limit, 200)));
  (router as any).recentMarketable = (limit = 50) =>
    recentMarketable.slice(0, Math.max(1, Math.min(limit, 200)));

  return router;
}
