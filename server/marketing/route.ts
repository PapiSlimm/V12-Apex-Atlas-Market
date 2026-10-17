/**
 * The waitlist route — CORS, rate limiting, and the one write a stranger may do.
 *
 * MOUNTED SEPARATELY FROM `/api/v1/*` AND THAT IS DELIBERATE
 * -----------------------------------------------------------
 * Every other `/api/v1` route is authenticated by an API key and read-only.
 * This one is neither. Folding it into `createExternalRouter` would mean the
 * sentence "every external route is read-only and key-authenticated" stops
 * being true, and that sentence is load-bearing — it is what makes the
 * external surface safe to point a stranger at. A different kind of route
 * gets its own file so the claim survives.
 *
 * CORS IS AN ALLOWLIST, NOT A WILDCARD
 * ------------------------------------
 * `*` on a POST endpoint means any page on the internet can submit to it from
 * a visitor's browser. The origin is pinned to the marketing host, configured
 * rather than hardcoded so a preview deploy does not require a code change.
 * An unconfigured deployment allows nothing and says so at boot — failing
 * closed on a marketing feature costs a signup; failing open costs the list.
 *
 * WHAT A HOSTILE CALLER GETS
 * --------------------------
 * The same body every time. New signup, repeat signup, and an address already
 * present are indistinguishable, because a difference turns this into a way to
 * ask "did this person sign up?" of anybody's address. Only a malformed
 * address gets a different answer, and that answer is about the string they
 * sent, not about the contents of the list.
 */

import type { Express, Request, RequestHandler, Response } from 'express';
import express from 'express';
import crypto from 'crypto';
import { join, JOINED_BODY, type WaitlistPort } from './waitlist';

export interface WaitlistRouteDeps {
  port: WaitlistPort;
  /** Exact origins permitted to POST. Empty means none, and that is announced. */
  allowedOrigins: readonly string[];
  /** Salts the uniqueness hash so the column is not a rainbow-table lookup. */
  salt: string | undefined;
  /** Signups per IP per window. Low on purpose: the honest use is one. */
  limit?: number;
  windowMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Fixed-window counter, in memory.
 *
 * Honest about its limits: it is per-instance, so two instances mean two
 * windows, and it resets on deploy. For a marketing signup that is an
 * acceptable floor — the thing it has to stop is a script submitting
 * thousands of rows, and it does. Move it to Redis at the same time as the
 * API rate limiter, not before.
 */
class Window {
  private hits = new Map<string, { n: number; resets: number }>();
  constructor(private limit: number, private windowMs: number) {}

  take(key: string, now: number): boolean {
    const e = this.hits.get(key);
    if (!e || e.resets <= now) {
      this.hits.set(key, { n: 1, resets: now + this.windowMs });
      if (this.hits.size > 10_000) this.sweep(now);
      return true;
    }
    e.n += 1;
    return e.n <= this.limit;
  }

  private sweep(now: number): void {
    for (const [k, v] of this.hits) if (v.resets <= now) this.hits.delete(k);
  }
}

/** Hashed, so the limiter's own memory is not a log of who visited. */
const ipKey = (req: Request): string => {
  const raw =
    (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ||
    req.socket.remoteAddress ||
    'unknown';
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
};

export function mountWaitlist(app: Express, deps: WaitlistRouteDeps): void {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  const gate = new Window(deps.limit ?? 5, deps.windowMs ?? 60 * 60 * 1000);
  const allowed = new Set(deps.allowedOrigins.filter(Boolean));

  if (allowed.size === 0) {
    log(
      '[waitlist] No MARKETING_ORIGIN configured — the endpoint will refuse every ' +
        'cross-origin submission. Set it to the marketing host to accept signups.',
    );
  }
  if (!deps.salt) {
    log('[waitlist] No WAITLIST_SALT set. Addresses are hashed unsalted; set one before launch.');
  }

  const cors: RequestHandler = (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowed.has(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
      res.setHeader('access-control-max-age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };

  app.options('/api/v1/waitlist', cors);

  app.post(
    '/api/v1/waitlist',
    cors,
    express.json({ limit: '2kb' }),
    async (req: Request, res: Response): Promise<void> => {
      const origin = req.headers.origin;
      // A browser submission from an unlisted origin is refused outright. A
      // request with no Origin at all is a server or a curl, which the rate
      // limit still bounds — blocking those would break legitimate testing
      // without stopping anyone determined.
      if (origin && !allowed.has(origin)) {
        res.status(403).json({ ok: false, detail: 'This origin may not submit to the waitlist.' });
        return;
      }

      if (!gate.take(ipKey(req), now())) {
        res.status(429).json({ ok: false, detail: 'Too many submissions. Try again later.' });
        return;
      }

      const body = (req.body ?? {}) as { email?: unknown; source?: unknown };
      const outcome = await join(deps.port, { email: body.email, source: body.source }, now(), deps.salt);

      if (!outcome.ok) {
        res.status(400).json({ ok: false, detail: outcome.detail });
        return;
      }

      // `outcome.created` is NOT sent. See the module header: the difference
      // between a new signup and a repeat is a membership oracle.
      log(`[waitlist] signup source=${String(body.source ?? 'direct')} new=${outcome.created}`);
      res.status(200).json(JOINED_BODY);
    },
  );
}

export const WAITLIST_ROUTE = {
  method: 'POST',
  path: '/api/v1/waitlist',
  description:
    'Join the pre-launch waitlist. Unauthenticated, CORS-pinned to the marketing host, rate-limited per IP. ' +
    'Returns an identical body whether or not the address was already present.',
} as const;
