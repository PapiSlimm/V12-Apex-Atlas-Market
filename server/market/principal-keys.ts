/**
 * Principal public keys — the thing a mandate's signature is checked against.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `checkMandate` verifies an Ed25519 signature against "the granting
 * principal's public key". Until now Apex had no such key anywhere: no table,
 * no registration path, no rotation story. `server.ts` therefore passed `null`
 * and every mandate check refused with `signature_invalid` — correct, and
 * useless. This is the key store that refusal was waiting for.
 *
 * THE THREE OPERATIONS, AND WHY THEY ARE NOT THE SAME OPERATION
 * -------------------------------------------------------------
 *   REGISTER is trust-on-first-registration, and there is no way around that.
 *   The first key has no predecessor to counter-sign it, so nothing
 *   cryptographic can distinguish the real principal from whoever reached the
 *   endpoint first. The honest response is not to pretend otherwise: require
 *   admin authentication, name the human who did it in the row AND in the
 *   audit log, and refuse outright if an active key already exists — because
 *   the second key is exactly the attack the first one cannot defend against.
 *
 *   ROTATE is different in kind, and this is the whole point of the design.
 *   The incoming key must be COUNTER-SIGNED BY THE OUTGOING KEY over a
 *   canonical statement that names the participant, both keys and a timestamp.
 *   That proves continuity of control — the holder of the current key chose
 *   the next one — rather than merely proving somebody got as far as an admin
 *   endpoint. An attacker with admin access can still register a key for a
 *   participant that has none; they cannot rotate one they do not hold.
 *
 *   REVOKE is one-way and immediate. There is no un-revoke and no path back to
 *   `active`, because "the key is compromised, but we changed our minds" is not
 *   a state a market should be able to enter.
 *
 * WHY THE CANONICAL STATEMENT MUST BIND ALL FOUR FIELDS
 * ----------------------------------------------------
 * A counter-signature that merely EXISTS proves nothing. If the statement did
 * not name the participant, a signature made for one company's rotation could
 * be replayed into another's. If it did not name the incoming key, the
 * signature would authorise "a rotation" rather than "a rotation to THIS key",
 * and whoever relayed it could substitute their own. If it did not name the
 * outgoing key, a signature made under an older key could be replayed after
 * that key was retired. So the bytes bind all four, `rotationCanonical` is the
 * only place they are assembled — exactly as `mandateCanonical` is for a
 * mandate — and `checkRotation` additionally compares every field of the
 * statement against the world before trusting it. Verifying the signature and
 * then writing something the statement did not describe would be a signature
 * check in name only.
 *
 * NOTHING HERE TOUCHES A STORE. The decisions are pure so they can be tested
 * without a database and reused by whatever calls them; the writes, and the
 * at-most-one-active-key constraint that makes them safe under concurrency,
 * live in the database.
 */

import crypto from 'crypto';
import type { ParticipantId } from './types';

export type PrincipalKeyStatus = 'active' | 'rotated' | 'revoked';

/**
 * One registered key, in whatever state it has reached.
 *
 * Rows are never deleted and never edited back into `active`. A principal's
 * key history is the evidence that answers "whose signature was valid on the
 * day that mandate was granted", and a history that loses its superseded rows
 * cannot answer it.
 */
export interface PrincipalKey {
  keyId: string;
  participant: ParticipantId;
  /**
   * Ed25519 SPKI DER, base64 — byte-identical to the format `verifyMandate`
   * already takes. Deliberately the same encoding and the same primitive: a
   * second key format would mean two ways to be wrong about the same key.
   */
  publicKey: string;
  status: PrincipalKeyStatus;
  registeredAt: number;
  /** The admin who did it. Not nullable: an unattributed registration is one nobody made. */
  registeredBy: string;
  /** Set when this key was rotated out — the key id that replaced it. */
  rotatedTo: string | null;
  revokedAt: number | null;
  revocationReason: string | null;
}

/** What the outgoing key counter-signs. Four fields, all load-bearing. */
export interface RotationStatement {
  participant: ParticipantId;
  outgoingPublicKey: string;
  incomingPublicKey: string;
  at: number;
}

/**
 * Versioned, so a future statement shape cannot be mistaken for this one. A
 * signature over `v12-principal-key-rotation-2` bytes will not verify here,
 * which is the correct outcome rather than an inconvenience.
 */
export const ROTATION_STATEMENT_VERSION = 'v12-principal-key-rotation-1';

/**
 * The bytes the outgoing key signs when handing over to the incoming one.
 *
 * ONE definition, the way `mandateCanonical` is one definition. A second place
 * that assembles these bytes is a second thing that can disagree about what was
 * signed, and the disagreement surfaces as "the signature is valid but we
 * rotated to a different key".
 */
export function rotationCanonical(statement: RotationStatement): string {
  return [
    ROTATION_STATEMENT_VERSION,
    statement.participant,
    statement.outgoingPublicKey,
    statement.incomingPublicKey,
    String(statement.at),
  ].join('\n');
}

/** Parse a base64 SPKI Ed25519 key, or null. Same decoding `verifyMandate` does. */
export function parsePublicKey(publicKey: string): crypto.KeyObject | null {
  try {
    const key = crypto.createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    // An RSA key in an Ed25519 slot would parse and then fail every
    // verification in a way that reads as "the principal's signatures stopped
    // working", which is a much worse bug report than "that is not an Ed25519
    // key".
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

export function isWellFormedPublicKey(publicKey: string): boolean {
  return parsePublicKey(publicKey) !== null;
}

/**
 * Does `counterSignature` verify as the OUTGOING key's signature over this
 * statement?
 *
 * Nothing here checks that the statement describes the rotation actually being
 * performed — that is `checkRotation`'s job and it is not optional. This
 * function answers only "were these exact bytes signed by that exact key".
 */
export function verifyRotation(
  statement: RotationStatement,
  counterSignature: string,
  outgoingPublicKey: string,
): boolean {
  const key = parsePublicKey(outgoingPublicKey);
  if (!key) return false;
  try {
    return crypto.verify(
      null,
      Buffer.from(rotationCanonical(statement), 'utf8'),
      key,
      Buffer.from(counterSignature, 'base64'),
    );
  } catch {
    return false;
  }
}

export type RegistrationRefusal = 'malformed_public_key' | 'unattributed' | 'active_key_exists';

export type RotationRefusal =
  | 'no_active_key'
  | 'malformed_public_key'
  | 'same_key'
  | 'statement_mismatch'
  | 'counter_signature_invalid';

export interface KeyRefusalDetail<R extends string> {
  reason: R;
  detail: string;
  /** What a person would have to do. Same contract as `MandateRefusalDetail`. */
  escalation: string;
}

export type KeyDecision<R extends string> =
  | { permitted: true }
  | ({ permitted: false } & KeyRefusalDetail<R>);

const deny = <R extends string>(reason: R, detail: string, escalation: string): KeyDecision<R> => ({
  permitted: false,
  reason,
  detail,
  escalation,
});

/**
 * May this first key be registered?
 *
 * TRUST ON FIRST REGISTRATION, SAID OUT LOUD. There is no outgoing key to
 * counter-sign, so the only controls available are: an authenticated admin
 * (enforced by whatever route calls this — a pure function cannot authenticate
 * anybody), a named human in the row, and a hard refusal once an active key
 * exists. The caller must treat the resulting write as security-relevant and
 * log it accordingly.
 */
export function checkRegistration(args: {
  participant: ParticipantId;
  publicKey: string;
  /** The authenticated admin. Pure logic cannot verify it; it can refuse its absence. */
  registeredBy: string;
  /** The participant's current active key, if any. */
  existingActive: PrincipalKey | null;
}): KeyDecision<RegistrationRefusal> {
  if (!isWellFormedPublicKey(args.publicKey)) {
    return deny(
      'malformed_public_key',
      'The supplied key is not a base64 Ed25519 SPKI public key.',
      'Export the principal\'s Ed25519 public key as DER/SPKI and base64-encode it.',
    );
  }
  if (args.registeredBy.trim().length === 0) {
    return deny(
      'unattributed',
      'A first-key registration is trust-on-first-registration and must name the admin who performed it.',
      'Register through an authenticated admin path that records who is acting.',
    );
  }
  if (args.existingActive) {
    /*
     * REGISTRATION IS NOT A WAY TO REPLACE A KEY. Allowing a second
     * registration would hand anyone who reaches the admin endpoint the
     * ability to become the principal — which is precisely what rotation's
     * counter-signature exists to prevent. The second key must prove the first
     * one chose it.
     */
    return deny(
      'active_key_exists',
      `${args.participant} already has an active key (${args.existingActive.keyId}). ` +
        'Re-registering would let an admin endpoint replace a principal\'s identity without the ' +
        'principal\'s consent.',
      'Rotate: have the current key counter-sign the incoming one. Or revoke first, deliberately, ' +
        'accepting that re-registration is trust-on-first-registration again.',
    );
  }
  return { permitted: true };
}

/**
 * May this rotation be written?
 *
 * Every field of the statement is compared against the world BEFORE the
 * signature is trusted and after it is verified, because a validly-signed
 * statement about some other rotation is not authority for this one.
 */
export function checkRotation(args: {
  participant: ParticipantId;
  /** The participant's current active key, read inside the same transaction that writes. */
  active: PrincipalKey | null;
  incomingPublicKey: string;
  statement: RotationStatement;
  counterSignature: string;
}): KeyDecision<RotationRefusal> {
  const { active, statement } = args;

  if (!active) {
    return deny(
      'no_active_key',
      `${args.participant} has no active key, so there is nothing to counter-sign a rotation.`,
      'Register a first key through the authenticated admin path.',
    );
  }
  if (!isWellFormedPublicKey(args.incomingPublicKey)) {
    return deny(
      'malformed_public_key',
      'The incoming key is not a base64 Ed25519 SPKI public key.',
      'Export the new Ed25519 public key as DER/SPKI and base64-encode it.',
    );
  }
  if (args.incomingPublicKey === active.publicKey) {
    // Not merely pointless: it would leave two rows claiming the same key
    // material with only one of them active, which makes the history lie about
    // when the key changed.
    return deny(
      'same_key',
      'The incoming key is the key already active. A rotation to the same material is not a rotation.',
      'Generate a new key pair and rotate to that.',
    );
  }

  /*
   * THE BINDING CHECK, AND IT IS THE POINT OF THE WHOLE STATEMENT.
   *
   * `verifyRotation` below would happily accept a signature over a statement
   * naming a different participant or a different incoming key, because the
   * principal really did sign those bytes — just not about this. Comparing the
   * statement to the rotation being performed is what turns "a signature
   * exists" into "the outgoing key authorised THIS".
   */
  if (
    statement.participant !== args.participant ||
    statement.outgoingPublicKey !== active.publicKey ||
    statement.incomingPublicKey !== args.incomingPublicKey
  ) {
    return deny(
      'statement_mismatch',
      'The counter-signed statement does not describe this rotation: it names ' +
        `${statement.participant}, ${statement.outgoingPublicKey.slice(0, 12)}… → ` +
        `${statement.incomingPublicKey.slice(0, 12)}…, but the rotation is ${args.participant}, ` +
        `${active.publicKey.slice(0, 12)}… → ${args.incomingPublicKey.slice(0, 12)}…`,
      'Have the principal counter-sign a statement naming this participant and these two keys.',
    );
  }

  if (!verifyRotation(statement, args.counterSignature, active.publicKey)) {
    return deny(
      'counter_signature_invalid',
      'The rotation statement does not verify against the outgoing key. Anyone can ask for a ' +
        'rotation; only the holder of the current key can authorise one.',
      'Sign the canonical rotation statement with the OUTGOING private key.',
    );
  }

  return { permitted: true };
}

/**
 * The only sanctioned way to turn a stored key into something that may verify a
 * mandate.
 *
 * A `rotated` or `revoked` key MUST NOT verify anything. Its signatures are
 * still mathematically valid — that is exactly why this exists. Revocation
 * means "stop believing this key", and a market that kept accepting a revoked
 * key's signatures because they still check out has no revocation at all.
 *
 * Written as one function so there is one place to get it wrong, and one place
 * a reviewer has to read.
 */
export function keyForVerification(key: PrincipalKey | null): string | null {
  if (!key) return null;
  return key.status === 'active' ? key.publicKey : null;
}

/** Plain language, for the audit entry and the person reading it later. */
export function describePrincipalKey(key: PrincipalKey): string {
  const fingerprint = crypto.createHash('sha256').update(key.publicKey, 'utf8').digest('hex').slice(0, 16);
  const state =
    key.status === 'active'
      ? 'ACTIVE'
      : key.status === 'rotated'
        ? `ROTATED to ${key.rotatedTo}`
        : `REVOKED${key.revocationReason ? ` — ${key.revocationReason}` : ''}`;
  return `Key ${key.keyId} (${fingerprint}) for ${key.participant}, registered by ${key.registeredBy}: ${state}.`;
}
