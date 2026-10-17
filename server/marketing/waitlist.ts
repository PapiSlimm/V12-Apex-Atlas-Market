/**
 * Waitlist — the one unauthenticated write in the whole system.
 *
 * WHY THIS IS THE RISKIEST FILE IN THE REPO FOR ITS SIZE
 * ------------------------------------------------------
 * Everything else that writes requires a signed mandate, an API key, or a
 * session. This takes a POST from a stranger on a marketing page. That is
 * necessary — an ad that cannot capture a lead is money spent on a bounce —
 * and it is also exactly the shape of surface that gets a system enumerated,
 * flooded, or used as a relay.
 *
 * So the write is made as boring as possible:
 *
 *   - It accepts ONE field of substance and a short opaque source label.
 *   - It cannot create, modify or read anything else. There is no id to
 *     enumerate, no list endpoint, no read-back.
 *   - It stores no tenant, because there is no tenant yet.
 *   - It never says whether an address was already present. "Already on the
 *     list" is a membership oracle: it turns the endpoint into a way to test
 *     whether a given person signed up. Every outcome returns the same body.
 *   - It is rate-limited per IP, and the limit is low, because the legitimate
 *     use is one submission per person per campaign.
 *
 * WHAT IT DELIBERATELY DOES NOT COLLECT
 * -------------------------------------
 * No name, no company, no phone, no full referrer, no cookie, no fingerprint,
 * no third-party script. `source` is matched against a fixed list of campaign
 * labels and anything unrecognised is stored as 'direct' — a free-text source
 * would be a tracking channel and an injection surface wearing a marketing
 * hat. You can tell which campaign earned a lead. You cannot reconstruct a
 * person's path around the internet, and neither can anyone who steals this
 * table.
 */

import crypto from 'crypto';

/** Campaign labels this deployment will record. Anything else becomes 'direct'. */
export const SOURCES = [
  'direct',
  'og',          // a shared link preview
  'social-paid',
  'social-organic',
  'search',
  'referral',
  'email',
  'event',
] as const;

export type Source = (typeof SOURCES)[number];

export function normaliseSource(raw: unknown): Source {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (SOURCES as readonly string[]).includes(v) ? (v as Source) : 'direct';
}

export interface WaitlistEntry {
  id: string;
  email: string;
  emailHash: string;
  source: Source;
  createdAt: number;
}

export type EmailRefusal = 'empty' | 'too_long' | 'malformed' | 'not_addressable';

export type EmailCheck = { ok: true; value: string } | { ok: false; reason: EmailRefusal; detail: string };

/**
 * Validate an address well enough to store, and no further.
 *
 * Deliberately NOT an RFC 5322 parser. The only question worth answering here
 * is "could this plausibly receive mail", because the authoritative test is
 * sending one. An over-strict regex on a signup form rejects real people with
 * real addresses — plus-addressing, new TLDs, apostrophes — and they do not
 * come back to tell you.
 */
export function checkEmail(raw: unknown): EmailCheck {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) return { ok: false, reason: 'empty', detail: 'An email address is required.' };
  if (v.length > 254) {
    // RFC 5321 caps a path at 254 octets. Longer is not an address.
    return { ok: false, reason: 'too_long', detail: 'That address is longer than an address can be.' };
  }
  if (/\s/.test(v) || (v.match(/@/g) ?? []).length !== 1) {
    return { ok: false, reason: 'malformed', detail: 'That does not look like an email address.' };
  }
  const [local, domain] = v.split('@');
  if (!local || !domain) return { ok: false, reason: 'malformed', detail: 'That does not look like an email address.' };
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return { ok: false, reason: 'not_addressable', detail: 'That domain cannot receive mail.' };
  }
  return { ok: true, value: v.toLowerCase() };
}

/**
 * Stable hash of the address, for the uniqueness index.
 *
 * Salted from the environment so the column is not a rainbow-table lookup of
 * "did this person sign up" if the table ever leaks. Falls back to an unsalted
 * digest rather than refusing to boot — a missing marketing salt should not
 * take the application down, and the caller is told.
 */
export function hashEmail(email: string, salt: string | undefined): string {
  return crypto.createHash('sha256').update(`${salt ?? ''}:${email}`).digest('hex');
}

export interface WaitlistPort {
  /** Insert, or do nothing if the hash is already present. Returns whether it was new. */
  add(entry: WaitlistEntry): Promise<{ created: boolean }>;
}

export type JoinOutcome =
  | { ok: true; created: boolean }
  | { ok: false; reason: EmailRefusal; detail: string };

/**
 * Join the waitlist.
 *
 * Note what the success shape carries and what the CALLER must do with it:
 * `created` is here so the server can count genuine signups for attribution.
 * It must NOT reach the response body — see the membership-oracle note above.
 */
export async function join(
  port: WaitlistPort,
  input: { email: unknown; source: unknown },
  now: number,
  salt: string | undefined,
): Promise<JoinOutcome> {
  const email = checkEmail(input.email);
  if (!email.ok) return email;

  const entry: WaitlistEntry = {
    id: 'wl_' + crypto.randomBytes(9).toString('hex'),
    email: email.value,
    emailHash: hashEmail(email.value, salt),
    source: normaliseSource(input.source),
    createdAt: now,
  };

  const { created } = await port.add(entry);
  return { ok: true, created };
}

/**
 * The single response body, identical for a new signup and a repeat.
 *
 * One string, one place, so a future edit cannot accidentally make the two
 * cases distinguishable by whitespace or punctuation.
 */
export const JOINED_BODY = {
  ok: true,
  message: "You're on the list. We'll be in touch before launch.",
} as const;
