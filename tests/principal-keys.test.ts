/**
 * Principal public keys — registration, rotation, revocation, and the one
 * invariant the database holds rather than the code.
 *
 * WHAT THESE TESTS ARE ACTUALLY DEFENDING
 * ---------------------------------------
 * A mandate is only as good as the key its signature is checked against. Three
 * things can go wrong with that key, and each of them is a way for the whole
 * mandate system to become decoration:
 *
 *   TWO ACTIVE KEYS. Then two parties can sign as the same principal and
 *   nobody can say which one IS the principal. The code checks for this, and
 *   the code is not what is being trusted: one test inserts a second active
 *   row DIRECTLY, bypassing every application path, and asserts the database
 *   refuses it. If that test ever passes by accident, the partial unique index
 *   has been dropped.
 *
 *   A ROTATION NOBODY AUTHORISED. Anyone who reaches an admin endpoint can ask
 *   for a rotation; only the holder of the current key can authorise one. The
 *   counter-signature is what makes that difference, and it is not enough for
 *   it to merely EXIST — it has to bind the participant, both keys and a
 *   timestamp, or a signature made about some other rotation can be replayed
 *   into this one. Three tests cover that: wrong signer, wrong participant,
 *   wrong incoming key. All three use signatures that verify perfectly against
 *   SOMETHING, which is the only interesting case.
 *
 *   A DEAD KEY THAT STILL WORKS. A revoked key's signatures remain
 *   mathematically valid for ever — that is why revocation has to be a
 *   decision about belief rather than about mathematics. Two tests sign a
 *   mandate with a key that is cryptographically perfect and assert the market
 *   refuses it anyway.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { SqliteStore } from '../server/store/sqlite';
import { DEFAULT_TENANT_ID } from '../server/store/tenancy';
import { fromDecimalString } from '../server/constitution/money';
import { participantId, type Offer } from '../server/market/types';
import { checkMandate, mandateCanonical, type Mandate } from '../server/market/mandate';
import {
  checkRotation,
  keyForVerification,
  rotationCanonical,
  verifyRotation,
  type PrincipalKey,
  type RotationStatement,
} from '../server/market/principal-keys';
import { createCommandCentrePort, limitsFromStore } from '../server/mcp/port';
import type { NewAuditEntry, ParticipantLimitRecord } from '../server/store/types';

const TENANT = DEFAULT_TENANT_ID;
const ME = participantId('borealis-studios');
const THEM = participantId('acme-render');
const NOW = 1_700_000_000_000;

/*
 * The store, with one door opened.
 *
 * `exec` is protected on purpose — nothing in the application has a reason to
 * write arbitrary SQL. A test does: the claim "the DATABASE rejects two active
 * keys" cannot be made through a method that checks first, because then the
 * check is what is being tested. A subclass is the smallest way to say "go
 * round the application entirely".
 */
class RawSqliteStore extends SqliteStore {
  async raw(sql: string, params: unknown[] = []): Promise<void> {
    await this.exec(sql, params);
  }
}

async function freshStore(): Promise<RawSqliteStore> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-principal-keys-'));
  const store = new RawSqliteStore(path.join(dir, 'test.db'));
  await store.init();
  return store;
}

/** An Ed25519 pair in exactly the encoding `verifyMandate` already takes. */
function keypair() {
  const kp = crypto.generateKeyPairSync('ed25519');
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

const sign = (bytes: string, privateKey: crypto.KeyObject) =>
  crypto.sign(null, Buffer.from(bytes, 'utf8'), privateKey).toString('base64');

function principalKey(over: Partial<PrincipalKey> = {}): PrincipalKey {
  return {
    keyId: 'pk-1',
    participant: ME,
    publicKey: keypair().publicKey,
    status: 'active',
    registeredAt: NOW,
    registeredBy: 'admin:j.reyes',
    rotatedTo: null,
    revokedAt: null,
    revocationReason: null,
    ...over,
  };
}

const auditEntry = (event: string, detail: Record<string, unknown> = {}): NewAuditEntry => ({
  event,
  actorId: 'admin-api',
  actorName: 'admin-api',
  actorRole: 'Platform Operator',
  subject: ME,
  outcome: 'allowed',
  detail,
});

/** A mandate signed by whichever private key is handed in. */
function mandate(privateKey: crypto.KeyObject, over: Partial<Omit<Mandate, 'signature'>> = {}): Mandate {
  const unsigned: Omit<Mandate, 'signature'> = {
    id: 'm-1',
    participant: ME,
    agentId: 'agent-7',
    grantedBy: { id: 'p-2', name: 'J. Reyes' },
    maxPerTrade: fromDecimalString('1000.00'),
    maxPerDay: fromDecimalString('5000.00'),
    skus: [],
    counterparties: [],
    sides: ['buy'],
    grantedAt: NOW,
    expiresAt: NOW + 86_400_000,
    revokedAt: null,
    ...over,
  };
  return { ...unsigned, signature: sign(mandateCanonical(unsigned), privateKey) };
}

/** `checkMandate` as the mount calls it: whatever key the store says is live. */
const checkAgainst = (publicKey: string | null, m: Mandate) =>
  checkMandate({
    actor: { id: 'agent-7', name: 'Buying agent', kind: 'agent', participant: ME },
    mandate: m,
    usage: { spentToday: 0n },
    principalPublicKey: publicKey,
    side: 'buy',
    sku: 'RENDER-H100',
    counterparty: THEM,
    amount: fromDecimalString('500.00'),
    now: NOW + 1_000,
    participantMaxPerTrade: fromDecimalString('100000.00'),
  });

const statement = (over: Partial<RotationStatement> & Pick<RotationStatement, 'outgoingPublicKey' | 'incomingPublicKey'>): RotationStatement => ({
  participant: ME,
  at: NOW + 500,
  ...over,
});

const limits = (over: Partial<ParticipantLimitRecord> = {}): ParticipantLimitRecord => ({
  participant: ME,
  maxOrderNotional: fromDecimalString('100000.00'),
  maxDailyNotional: fromDecimalString('500000.00'),
  marginFloorBasisPoints: 0,
  updatedAt: NOW,
  ...over,
});

const offer = (over: Partial<Offer> = {}): Offer =>
  ({
    id: 'off-1',
    seller: THEM,
    listing: { sku: 'RENDER-H100', title: 'H100 render hours', category: 'compute', unit: 'hour' },
    unitPrice: fromDecimalString('19.99'),
    quantityAvailable: 100,
    minimumQuantity: 1,
    status: 'open',
    postedAt: NOW - 1_000,
    expiresAt: null,
    rationale: { summary: 'spare capacity this period', inputs: {}, threshold: null },
    ...over,
  }) as Offer;

/* ------------------------------------------------------------------ *
 * Registration
 * ------------------------------------------------------------------ */

test('a first registration succeeds and its key verifies a mandate signed by it', async () => {
  const store = await freshStore();
  const principal = keypair();
  const key = principalKey({ publicKey: principal.publicKey });

  const outcome = await store.market.principalKeys.register(
    TENANT,
    key,
    auditEntry('market.principal_key.registered', { keyId: key.keyId, registeredBy: key.registeredBy }),
  );
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);

  const active = await store.market.principalKeys.activeKeyFor(TENANT, ME);
  assert.ok(active, 'the registered key is the participant\'s active key');
  assert.equal(active.publicKey, principal.publicKey);
  assert.equal(active.status, 'active');
  assert.equal(active.registeredBy, 'admin:j.reyes');

  const result = checkAgainst(keyForVerification(active), mandate(principal.privateKey));
  assert.equal(result.permitted, true, result.permitted ? '' : result.detail);

  await store.close();
});

test('a first registration is LOUD — the audit entry lands in the same transaction', async () => {
  // Trust-on-first-registration is the one write here that no signature backs.
  // The compensating control is that it cannot be performed quietly.
  const store = await freshStore();
  const key = principalKey();

  await store.market.principalKeys.register(
    TENANT,
    key,
    auditEntry('market.principal_key.registered', { keyId: key.keyId, registeredBy: key.registeredBy }),
  );

  const log = await store.audit.list(TENANT, 50);
  const entry = log.find((e) => e.event === 'market.principal_key.registered');
  assert.ok(entry, 'a registration with no audit entry is a principal nobody can account for');
  assert.equal((entry.detail as Record<string, unknown>).registeredBy, 'admin:j.reyes');
  assert.equal((await store.audit.verify(TENANT)).ok, true);

  await store.close();
});

test('a registration that names nobody is refused — there is no anonymous first key', async () => {
  const store = await freshStore();
  const outcome = await store.market.principalKeys.register(
    TENANT,
    principalKey({ registeredBy: '   ' }),
    auditEntry('market.principal_key.registered'),
  );
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'unattributed');
  assert.equal((await store.market.principalKeys.listFor(TENANT, ME)).length, 0);
  await store.close();
});

test('a second registration is refused while one is active — rotation is the path, not re-registration', async () => {
  const store = await freshStore();
  const first = principalKey({ keyId: 'pk-1' });
  await store.market.principalKeys.register(TENANT, first, auditEntry('market.principal_key.registered'));

  const second = principalKey({ keyId: 'pk-2', publicKey: keypair().publicKey });
  const outcome = await store.market.principalKeys.register(
    TENANT,
    second,
    auditEntry('market.principal_key.registered'),
  );

  assert.equal(outcome.ok, false, 'otherwise an admin endpoint can replace a principal without the principal');
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'active_key_exists');
  assert.match(outcome.escalation, /Rotate/);

  const all = await store.market.principalKeys.listFor(TENANT, ME);
  assert.equal(all.length, 1, 'and nothing was written');
  assert.equal(all[0].keyId, 'pk-1');

  await store.close();
});

test('the DATABASE refuses two active keys for one participant, with the code check bypassed entirely', async () => {
  // The point of this test is that it does NOT go through `register`. Two
  // concurrent registrations both pass the application's SELECT; the partial
  // unique index is the only thing that makes exactly one of them land.
  const store = await freshStore();
  await store.market.principalKeys.register(TENANT, principalKey({ keyId: 'pk-1' }), auditEntry('x'));

  await assert.rejects(
    () =>
      store.raw(
        `INSERT INTO market_principal_keys
           (tenant_id, key_id, participant, public_key, status, registered_at, registered_by,
            rotated_to, revoked_at, revocation_reason)
         VALUES (?, ?, ?, ?, 'active', ?, 'smuggled', NULL, NULL, NULL)`,
        [TENANT, 'pk-smuggled', ME, keypair().publicKey, NOW + 1],
      ),
    /UNIQUE|constraint/i,
    'two active keys means two things can sign as the same principal',
  );

  assert.equal((await store.market.principalKeys.listFor(TENANT, ME)).length, 1);
  await store.close();
});

test('history may pile up — only ACTIVE rows are unique', async () => {
  // The partial index must not become a general one: a participant accumulates
  // rotated and revoked keys, and the record of which key was live when is the
  // thing an auditor reads.
  const store = await freshStore();
  for (const keyId of ['pk-old-1', 'pk-old-2', 'pk-old-3']) {
    await store.raw(
      `INSERT INTO market_principal_keys
         (tenant_id, key_id, participant, public_key, status, registered_at, registered_by,
          rotated_to, revoked_at, revocation_reason)
       VALUES (?, ?, ?, ?, 'revoked', ?, 'admin', NULL, ?, 'drill')`,
      [TENANT, keyId, ME, keypair().publicKey, NOW, NOW],
    );
  }
  assert.equal((await store.market.principalKeys.listFor(TENANT, ME)).length, 3);
  assert.equal(await store.market.principalKeys.activeKeyFor(TENANT, ME), null);
  await store.close();
});

/* ------------------------------------------------------------------ *
 * Rotation
 * ------------------------------------------------------------------ */

test('rotation with a valid counter-signature succeeds, and old→rotated / new→active land together', async () => {
  const store = await freshStore();
  const outgoing = keypair();
  const incoming = keypair();

  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: incoming.publicKey });
  const outcome = await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: incoming.publicKey, registeredAt: NOW + 500 }),
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    },
    auditEntry('market.principal_key.rotated', { from: 'pk-1', to: 'pk-2' }),
  );

  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
  if (!outcome.ok) return;
  assert.equal(outcome.outgoingKeyId, 'pk-1');

  const old = (await store.market.principalKeys.get(TENANT, 'pk-1'))!;
  assert.equal(old.status, 'rotated');
  assert.equal(old.rotatedTo, 'pk-2', 'the chain of custody is written down, not inferred');

  const active = (await store.market.principalKeys.activeKeyFor(TENANT, ME))!;
  assert.equal(active.keyId, 'pk-2');
  assert.equal(active.publicKey, incoming.publicKey);

  const log = await store.audit.list(TENANT, 50);
  assert.equal(log.filter((e) => e.event === 'market.principal_key.rotated').length, 1);
  assert.equal((await store.audit.verify(TENANT)).ok, true);

  await store.close();
});

test('a rotation counter-signed by the WRONG key is refused and writes nothing', async () => {
  const store = await freshStore();
  const outgoing = keypair();
  const incoming = keypair();
  const impostor = keypair();

  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('market.principal_key.registered'),
  );
  const before = (await store.audit.list(TENANT, 50)).length;

  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: incoming.publicKey });
  // A perfectly valid signature — just not by the outgoing key. This is what
  // "someone reached the admin endpoint" looks like.
  const outcome = await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: incoming.publicKey }),
      statement: st,
      counterSignature: sign(rotationCanonical(st), impostor.privateKey),
    },
    auditEntry('market.principal_key.rotated'),
  );

  assert.equal(outcome.ok, false, 'reaching the endpoint is not the same as holding the key');
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'counter_signature_invalid');

  const all = await store.market.principalKeys.listFor(TENANT, ME);
  assert.equal(all.length, 1, 'no new row');
  assert.equal(all[0].keyId, 'pk-1');
  assert.equal(all[0].status, 'active', 'and the outgoing key was not retired');
  assert.equal(all[0].rotatedTo, null);
  assert.equal((await store.audit.list(TENANT, 50)).length, before, 'and nothing was logged as happening');

  await store.close();
});

test('a counter-signed statement naming a DIFFERENT PARTICIPANT is refused — the signature must bind who', async () => {
  const store = await freshStore();
  const outgoing = keypair();
  const incoming = keypair();

  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  // Genuinely signed by the outgoing key — about somebody else's rotation.
  const st = statement({
    participant: THEM,
    outgoingPublicKey: outgoing.publicKey,
    incomingPublicKey: incoming.publicKey,
  });
  assert.equal(
    verifyRotation(st, sign(rotationCanonical(st), outgoing.privateKey), outgoing.publicKey),
    true,
    'the signature itself is valid — that is the whole point of this case',
  );

  const outcome = await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: incoming.publicKey }),
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    },
    auditEntry('market.principal_key.rotated'),
  );

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'statement_mismatch');

  const all = await store.market.principalKeys.listFor(TENANT, ME);
  assert.equal(all.length, 1);
  assert.equal(all[0].status, 'active');

  await store.close();
});

test('a counter-signed statement naming a DIFFERENT INCOMING KEY is refused — the signature must bind to what', async () => {
  const store = await freshStore();
  const outgoing = keypair();
  const blessed = keypair();
  const substituted = keypair();

  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  // The principal signed over to `blessed`. Whoever relayed it tries to write
  // `substituted` instead, carrying the real signature along.
  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: blessed.publicKey });
  const outcome = await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: substituted.publicKey }),
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    },
    auditEntry('market.principal_key.rotated'),
  );

  assert.equal(outcome.ok, false, 'otherwise the counter-signature authorises "a rotation", not "this one"');
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'statement_mismatch');
  assert.equal((await store.market.principalKeys.listFor(TENANT, ME)).length, 1);

  await store.close();
});

test('a statement naming a stale OUTGOING key is refused even when signed by that stale key', async () => {
  // Replay after a rotation: the old key's holder re-presents their own
  // historic statement. The outgoing key named in it is no longer the active
  // one, so there is nothing for it to authorise.
  const store = await freshStore();
  const first = keypair();
  const second = keypair();
  const third = keypair();

  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: first.publicKey }),
    auditEntry('market.principal_key.registered'),
  );
  const st1 = statement({ outgoingPublicKey: first.publicKey, incomingPublicKey: second.publicKey });
  await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: second.publicKey }),
      statement: st1,
      counterSignature: sign(rotationCanonical(st1), first.privateKey),
    },
    auditEntry('market.principal_key.rotated'),
  );

  const stale = statement({ outgoingPublicKey: first.publicKey, incomingPublicKey: third.publicKey });
  const outcome = await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-3', publicKey: third.publicKey }),
      statement: stale,
      counterSignature: sign(rotationCanonical(stale), first.privateKey),
    },
    auditEntry('market.principal_key.rotated'),
  );

  assert.equal(outcome.ok, false, 'a retired key cannot nominate its own successor after the fact');
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'statement_mismatch');
  assert.equal((await store.market.principalKeys.activeKeyFor(TENANT, ME))!.keyId, 'pk-2');

  await store.close();
});

test('a rotation that fails half-way leaves the OLD key active, not the participant keyless', async () => {
  /*
   * ATOMICITY, MADE OBSERVABLE.
   *
   * A rotation retires the old row and writes the new one. If those are two
   * statements rather than one transaction, a failure between them leaves a
   * participant with NO active key at all — every mandate they hold stops
   * verifying, and nothing in the log says why.
   *
   * The failure is forced by giving the incoming key the outgoing key's own
   * id, so the INSERT violates the primary key AFTER the UPDATE has already
   * retired the old row. Inside a transaction that rolls back and the old key
   * is active again. Outside one it does not, and this assertion is the only
   * thing that would ever notice.
   */
  const store = await freshStore();
  const outgoing = keypair();
  const incoming = keypair();

  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: incoming.publicKey });
  await assert.rejects(
    () =>
      store.market.principalKeys.rotate(
        TENANT,
        {
          participant: ME,
          // Collides with the row the UPDATE just rewrote.
          incoming: principalKey({ keyId: 'pk-1', publicKey: incoming.publicKey }),
          statement: st,
          counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
        },
        auditEntry('market.principal_key.rotated'),
      ),
    /UNIQUE|constraint|PRIMARY/i,
  );

  const active = await store.market.principalKeys.activeKeyFor(TENANT, ME);
  assert.ok(active, 'a half-applied rotation would have left this participant with no key at all');
  assert.equal(active.keyId, 'pk-1');
  assert.equal(active.publicKey, outgoing.publicKey);
  assert.equal(active.rotatedTo, null, 'and not marked as having been replaced by something that does not exist');

  const log = await store.audit.list(TENANT, 50);
  assert.equal(
    log.filter((e) => e.event === 'market.principal_key.rotated').length,
    0,
    'nor a log entry for a rotation that did not happen',
  );
  assert.equal((await store.audit.verify(TENANT)).ok, true);

  await store.close();
});

test('rotating to the key already active is refused', async () => {
  const store = await freshStore();
  const outgoing = keypair();
  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: outgoing.publicKey });
  const outcome = await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: outgoing.publicKey }),
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    },
    auditEntry('market.principal_key.rotated'),
  );
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'same_key');
  await store.close();
});

test('there is nothing to rotate before a key is registered', async () => {
  const store = await freshStore();
  const incoming = keypair();
  const st = statement({ outgoingPublicKey: keypair().publicKey, incomingPublicKey: incoming.publicKey });
  const outcome = await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-1', publicKey: incoming.publicKey }),
      statement: st,
      counterSignature: 'AAAA',
    },
    auditEntry('market.principal_key.rotated'),
  );
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.reason, 'no_active_key');
  await store.close();
});

test('the canonical rotation statement is one definition and it binds all four fields', () => {
  // Written out literally rather than derived: a test that rebuilds the string
  // the same way the implementation does would pass a change to both.
  const st: RotationStatement = {
    participant: participantId('borealis-studios'),
    outgoingPublicKey: 'OUT',
    incomingPublicKey: 'IN',
    at: 1700,
  };
  assert.equal(
    rotationCanonical(st),
    'v12-principal-key-rotation-1\nborealis-studios\nOUT\nIN\n1700',
  );

  // Change any one field and the bytes change — which is what makes the
  // signature bind that field rather than merely accompany it.
  const base = rotationCanonical(st);
  assert.notEqual(rotationCanonical({ ...st, participant: participantId('acme-render') }), base);
  assert.notEqual(rotationCanonical({ ...st, outgoingPublicKey: 'OTHER' }), base);
  assert.notEqual(rotationCanonical({ ...st, incomingPublicKey: 'OTHER' }), base);
  assert.notEqual(rotationCanonical({ ...st, at: 1701 }), base);
});

test('checkRotation is pure and refuses without a store ever being touched', () => {
  const outgoing = keypair();
  const incoming = keypair();
  const active = principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey });
  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: incoming.publicKey });

  assert.equal(
    checkRotation({
      participant: ME,
      active,
      incomingPublicKey: incoming.publicKey,
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    }).permitted,
    true,
  );
  assert.equal(
    checkRotation({
      participant: ME,
      active,
      incomingPublicKey: 'not-a-key',
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    }).permitted,
    false,
  );
});

/* ------------------------------------------------------------------ *
 * Revocation, and keys that must stop working
 * ------------------------------------------------------------------ */

test('a mandate signed by a REVOKED key refuses, though the signature itself is valid', async () => {
  const store = await freshStore();
  const principal = keypair();
  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: principal.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  const m = mandate(principal.privateKey);
  assert.equal(
    checkAgainst(principal.publicKey, m).permitted,
    true,
    'before revocation the same mandate passes — so the refusal below is about belief, not mathematics',
  );

  const changed = await store.market.principalKeys.revoke(
    TENANT,
    'pk-1',
    NOW + 1_000,
    'laptop lost',
    auditEntry('market.principal_key.revoked'),
  );
  assert.equal(changed, 1);

  const active = await store.market.principalKeys.activeKeyFor(TENANT, ME);
  assert.equal(active, null, 'a revoked key is not a live key');

  const result = checkAgainst(keyForVerification(active), m);
  assert.equal(result.permitted, false);
  if (result.permitted) return;
  assert.equal(result.reason, 'signature_invalid');

  // And the row itself refuses to be used for verification, whatever reads it.
  const row = (await store.market.principalKeys.get(TENANT, 'pk-1'))!;
  assert.equal(row.status, 'revoked');
  assert.equal(row.revocationReason, 'laptop lost');
  assert.equal(keyForVerification(row), null);

  await store.close();
});

test('a mandate signed by a ROTATED key refuses', async () => {
  const store = await freshStore();
  const outgoing = keypair();
  const incoming = keypair();

  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('market.principal_key.registered'),
  );
  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: incoming.publicKey });
  await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: incoming.publicKey }),
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    },
    auditEntry('market.principal_key.rotated'),
  );

  const active = await store.market.principalKeys.activeKeyFor(TENANT, ME);
  const oldMandate = mandate(outgoing.privateKey);
  const result = checkAgainst(keyForVerification(active), oldMandate);
  assert.equal(result.permitted, false, 'rotation is not just bookkeeping — the old key stops being authority');
  if (result.permitted) return;
  assert.equal(result.reason, 'signature_invalid');

  // The new key still works, so this is not "rotation breaks everything".
  const fresh = mandate(incoming.privateKey);
  assert.equal(checkAgainst(keyForVerification(active), fresh).permitted, true);

  assert.equal(keyForVerification((await store.market.principalKeys.get(TENANT, 'pk-1'))!), null);
  await store.close();
});

test('revoke is idempotent — the second call changes nothing and says so', async () => {
  const store = await freshStore();
  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1' }),
    auditEntry('market.principal_key.registered'),
  );

  assert.equal(await store.market.principalKeys.revoke(TENANT, 'pk-1', NOW + 1, 'compromised'), 1);
  assert.equal(
    await store.market.principalKeys.revoke(TENANT, 'pk-1', NOW + 2, 'compromised again'),
    0,
    'a retried revocation is not a second event',
  );

  const row = (await store.market.principalKeys.get(TENANT, 'pk-1'))!;
  assert.equal(row.revokedAt, NOW + 1, 'the first revocation is the one that counts');
  assert.equal(row.revocationReason, 'compromised');

  // Revoking an unknown key is also zero, not an error.
  assert.equal(await store.market.principalKeys.revoke(TENANT, 'pk-nope', NOW + 3, 'x'), 0);
  await store.close();
});

test('there is no path back to active — revocation is one-way', async () => {
  const store = await freshStore();
  await store.market.principalKeys.register(TENANT, principalKey({ keyId: 'pk-1' }), auditEntry('x'));
  await store.market.principalKeys.revoke(TENANT, 'pk-1', NOW + 1, 'compromised');

  // Registering again for the same participant is now permitted — the active
  // key is gone — and that is trust-on-first-registration all over again,
  // deliberately: it needs an admin and it is logged.
  const second = principalKey({ keyId: 'pk-2', publicKey: keypair().publicKey, registeredAt: NOW + 2 });
  assert.equal((await store.market.principalKeys.register(TENANT, second, auditEntry('x'))).ok, true);

  // But the revoked row stays revoked.
  assert.equal((await store.market.principalKeys.get(TENANT, 'pk-1'))!.status, 'revoked');
  assert.equal((await store.market.principalKeys.activeKeyFor(TENANT, ME))!.keyId, 'pk-2');
  await store.close();
});

test('a rotated key can still be revoked afterwards', async () => {
  const store = await freshStore();
  const outgoing = keypair();
  const incoming = keypair();
  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: outgoing.publicKey }),
    auditEntry('x'),
  );
  const st = statement({ outgoingPublicKey: outgoing.publicKey, incomingPublicKey: incoming.publicKey });
  await store.market.principalKeys.rotate(
    TENANT,
    {
      participant: ME,
      incoming: principalKey({ keyId: 'pk-2', publicKey: incoming.publicKey }),
      statement: st,
      counterSignature: sign(rotationCanonical(st), outgoing.privateKey),
    },
    auditEntry('x'),
  );

  // "That old key leaked" is a thing that happens, and the row should say so.
  assert.equal(await store.market.principalKeys.revoke(TENANT, 'pk-1', NOW + 9, 'old key leaked'), 1);
  const old = (await store.market.principalKeys.get(TENANT, 'pk-1'))!;
  assert.equal(old.status, 'revoked');
  assert.equal(old.rotatedTo, 'pk-2', 'and it remembers what replaced it');
  assert.equal((await store.market.principalKeys.activeKeyFor(TENANT, ME))!.keyId, 'pk-2');
  await store.close();
});

/* ------------------------------------------------------------------ *
 * Participant limits
 * ------------------------------------------------------------------ */

test('participant limits round-trip as exact integers', async () => {
  const store = await freshStore();
  const big = limits({ maxOrderNotional: 9_007_199_254_740_993n, marginFloorBasisPoints: 250 });
  await store.market.participantLimits.put(TENANT, big);
  const read = (await store.market.participantLimits.get(TENANT, ME))!;
  assert.equal(read.maxOrderNotional, 9_007_199_254_740_993n, 'past 2^53 and still exact');
  assert.equal(read.marginFloorBasisPoints, 250);

  await store.market.participantLimits.put(TENANT, limits({ maxOrderNotional: fromDecimalString('1.00'), updatedAt: NOW + 1 }));
  assert.equal((await store.market.participantLimits.get(TENANT, ME))!.maxOrderNotional, 100n, 'one row per participant');
  await store.close();
});

/* ------------------------------------------------------------------ *
 * The mount, end to end
 * ------------------------------------------------------------------ */

function portFor(store: RawSqliteStore) {
  return createCommandCentrePort({
    store,
    tenantId: TENANT,
    participant: ME,
    agent: { id: 'agent-7', name: 'Buying agent' },
    constitution: { sanctions: { halted: false }, inspectorate: { hasQuorum: true, seated: [1, 2, 3] } },
    // The SAME resolver `server.ts` mounts. A copy here would test a copy.
    limitsFor: limitsFromStore(store, TENANT),
    now: () => NOW + 1_000,
  });
}

const proposal = {
  offerId: 'off-1',
  quantity: 2,
  unitPrice: '19.99',
  mandateId: 'm-1',
  rationale: 'Capacity shortfall for the Tuesday render queue.',
};

test('with NO key registered the mandate path refuses with signature_invalid — not with something permissive', async () => {
  const store = await freshStore();
  const principal = keypair();
  await store.market.offers.put(TENANT, offer());
  await store.market.mandates.put(TENANT, mandate(principal.privateKey));
  await store.market.participantLimits.put(TENANT, limits());

  const result = (await portFor(store).proposeTrade(proposal)) as Record<string, any>;
  assert.equal(result.ok, true, 'the draft answers');
  assert.equal(result.wouldBeAccepted, false, 'absence of a key must not become absence of a check');
  assert.deepEqual(
    result.refusals.map((r: { code: string }) => r.code),
    ['signature_invalid'],
    'and the refusal names the missing verification, not something vague',
  );
  await store.close();
});

test('with a registered key AND recorded limits the same proposal is acceptable', async () => {
  // Without this the fail-closed tests above would also pass on a system that
  // refuses everything for unrelated reasons.
  const store = await freshStore();
  const principal = keypair();
  await store.market.offers.put(TENANT, offer());
  await store.market.mandates.put(TENANT, mandate(principal.privateKey));
  await store.market.participantLimits.put(TENANT, limits());
  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: principal.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  const result = (await portFor(store).proposeTrade(proposal)) as Record<string, any>;
  assert.deepEqual(result.refusals, [], 'the key work has to be observable or it is not work');
  assert.equal(result.wouldBeAccepted, true);
  await store.close();
});

test('a registered key with NO recorded limits still refuses — zero is not a generous default', async () => {
  const store = await freshStore();
  const principal = keypair();
  await store.market.offers.put(TENANT, offer());
  await store.market.mandates.put(TENANT, mandate(principal.privateKey));
  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: principal.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  const result = (await portFor(store).proposeTrade(proposal)) as Record<string, any>;
  assert.equal(result.wouldBeAccepted, false);
  assert.deepEqual(
    result.refusals.map((r: { code: string }) => r.code),
    ['exceeds_principal_limits'],
    'a participant whose authority nobody recorded has none',
  );
  await store.close();
});

test('revoking the key turns an acceptable proposal back into a refusal', async () => {
  const store = await freshStore();
  const principal = keypair();
  await store.market.offers.put(TENANT, offer());
  await store.market.mandates.put(TENANT, mandate(principal.privateKey));
  await store.market.participantLimits.put(TENANT, limits());
  await store.market.principalKeys.register(
    TENANT,
    principalKey({ keyId: 'pk-1', publicKey: principal.publicKey }),
    auditEntry('market.principal_key.registered'),
  );

  const port = portFor(store);
  assert.equal(((await port.proposeTrade(proposal)) as Record<string, any>).wouldBeAccepted, true);

  await store.market.principalKeys.revoke(TENANT, 'pk-1', NOW + 500, 'compromised');

  const after = (await port.proposeTrade(proposal)) as Record<string, any>;
  assert.equal(after.wouldBeAccepted, false, 'revocation takes effect on the next call, not "shortly"');
  assert.deepEqual(after.refusals.map((r: { code: string }) => r.code), ['signature_invalid']);
  await store.close();
});
