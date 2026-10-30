/**
 * The market layer's persistence — offers, bids, trades, postings, mandates.
 *
 * WHAT THESE TESTS ARE ACTUALLY ABOUT
 * -----------------------------------
 * Not "does the row come back". Everything in `server/market` already decides
 * correctly; what these defend is the last step, which is where the
 * correctness is usually lost:
 *
 *   - a reservation that is a compare-and-swap rather than a read-then-write,
 *     so two buyers taking the same offer in the same millisecond cannot both
 *     fill;
 *   - a settlement that claims its trade before it writes anything, so a trade
 *     settles exactly once;
 *   - a settlement transaction that lands both parties' legs AND both parties'
 *     audit entries, or lands nothing;
 *   - money that crosses the driver boundary as an exact integer, including
 *     above `Number.MAX_SAFE_INTEGER`, where one `Number()` costs a penny for
 *     ever.
 *
 * WHICH BACKEND
 * -------------
 * SQLite when `better-sqlite3` is installed, Postgres when `TEST_DATABASE_URL`
 * is set, both when both. Two implementations of one interface diverge quietly
 * unless something forces them not to. If NEITHER is available the suite skips
 * with a stated reason rather than passing vacuously — an unproved guarantee
 * reported as a green tick is worse than no test at all.
 */

import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { PostgresStore } from '../server/store/postgres';
import { asTenantId } from '../server/store/tenancy';
import type { NewAuditEntry, Store } from '../server/store/types';

import { MarketEngine } from '../server/market/engine';
import { createMarketPort } from '../server/market/port';
import type { AuthorisationFacts, EstateState, ParticipantLimits } from '../server/market/guards';
import { buildPostings, digestRationale, reconcile, GENESIS } from '../server/market/provenance';
import { settle } from '../server/market/settlement';
import { DEFAULT_FEES, participantId, type Bid, type Listing, type Offer, type Trade } from '../server/market/types';
import type { Mandate } from '../server/market/mandate';
import { fromDecimalString } from '../server/constitution/money';
import type { Rationale } from '../server/constitution/types';

const PG_URL = process.env.TEST_DATABASE_URL;

const TENANT = asTenantId('tnt-market');
const SELLER = participantId('acme-render');
const BUYER = participantId('borealis-studios');
const NOW = 1_700_000_000_000;

/** 2^53 + 1. The first integer a JavaScript number cannot hold. */
const PAST_SAFE = 9_007_199_254_740_993n;

const LISTING: Listing = {
  sku: 'RENDER-H100',
  title: 'H100 render hours',
  category: 'render-hours',
  unit: 'hour',
};

const RATIONALE: Rationale = {
  summary: 'Listing 200 idle H100 hours at 12.50 because utilisation sat below the 60% floor for 14 days.',
  inputs: { utilisationPct: 41, idleHours: 200, daysBelowFloor: 14 },
  threshold: { name: 'utilisation_floor_pct', value: 60 },
  language: 'en-GB',
};

const BID_RATIONALE: Rationale = {
  summary: 'Taking 40 H100 hours at the ask because in-house capacity is booked until the 9th and the shot is due.',
  inputs: { hoursNeeded: 40, inHouseFreeFrom: 9 },
  threshold: { name: 'max_unit_price_minor', value: 1300 },
  language: 'en-GB',
};

const RATIONALE_DIGEST = digestRationale(RATIONALE.summary, RATIONALE.inputs, RATIONALE.threshold);

const offerFixture = (over: Partial<Offer> = {}): Offer => ({
  id: 'offer-1',
  seller: SELLER,
  listing: LISTING,
  unitPrice: fromDecimalString('12.50'),
  quantityAvailable: 200,
  minimumQuantity: 10,
  status: 'open',
  postedAt: NOW,
  expiresAt: null,
  rationale: RATIONALE,
  ...over,
});

const bidFixture = (over: Partial<Bid> = {}): Bid => ({
  id: 'bid-1',
  offerId: 'offer-1',
  buyer: BUYER,
  quantity: 40,
  unitPrice: fromDecimalString('12.50'),
  placedAt: NOW,
  expiresAt: NOW + 3_600_000,
  rationale: BID_RATIONALE,
  ...over,
});

const tradeFixture = (over: Partial<Trade> = {}): Trade => ({
  id: 'trade-1',
  offerId: 'offer-1',
  bidId: 'bid-1',
  seller: SELLER,
  buyer: BUYER,
  listing: LISTING,
  quantity: 40,
  unitPrice: fromDecimalString('12.50'),
  grossAmount: fromDecimalString('500.00'),
  feeAmount: fromDecimalString('5.00'),
  status: 'authorised',
  authorisationSerial: 'rcpt-1',
  proposedAt: NOW,
  settledAt: null,
  ...over,
});

const mandateFixture = (over: Partial<Mandate> = {}): Mandate => ({
  id: 'mdt-1',
  participant: BUYER,
  agentId: 'agent-7',
  grantedBy: { id: 'usr-1', name: 'Dana Okafor' },
  maxPerTrade: fromDecimalString('5000.00'),
  maxPerDay: fromDecimalString('20000.00'),
  skus: ['RENDER-H100'],
  counterparties: [SELLER],
  sides: ['buy'],
  grantedAt: NOW,
  expiresAt: NOW + 86_400_000,
  revokedAt: null,
  signature: Buffer.from('not-a-real-signature').toString('base64'),
  ...over,
});

const entry = (event: string, subject: string, detail: Record<string, unknown>): NewAuditEntry => ({
  event,
  actorId: 'market-engine',
  actorName: 'Market engine',
  actorRole: 'System Admin',
  subject,
  outcome: 'allowed',
  detail,
});

/* ---------------------------------------------------------------- *
 * Backends
 * ---------------------------------------------------------------- */

type Made = { store: Store; cleanup: () => void };

let sqliteModule: typeof import('../server/store/sqlite') | null = null;
try {
  sqliteModule = await import('../server/store/sqlite');
} catch {
  // better-sqlite3 is an optionalDependency with a native addon. Its absence
  // is a missing backend, not a failing test.
  sqliteModule = null;
}

function makeSqlite(): Made {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-market-persist-'));
  const { SqliteStore } = sqliteModule!;
  return {
    store: new SqliteStore(path.join(dir, 'test.db')),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makePostgres(): Made {
  return { store: new PostgresStore(PG_URL!), cleanup: () => undefined };
}

/* ---------------------------------------------------------------- *
 * The suite, run once per available backend
 * ---------------------------------------------------------------- */

function runSuite(label: string, make: () => Made) {
  describe(`market persistence — ${label}`, () => {
    let store: Store;
    let cleanup: () => void;

    before(async () => {
      const made = make();
      store = made.store;
      cleanup = made.cleanup;
      await store.init();
    });

    beforeEach(async () => {
      await store.reset();
    });

    after(async () => {
      await store.close();
      cleanup();
    });

    /* ------------------------------------------------------ round trips */

    it('an offer round-trips through the database unchanged, nulls included', async () => {
      const offer = offerFixture();
      await store.market.offers.put(TENANT, offer);
      assert.deepEqual(await store.market.offers.get(TENANT, 'offer-1'), offer);

      const expiring = offerFixture({
        id: 'offer-2',
        expiresAt: NOW + 604_800_000,
        status: 'partially_taken',
        quantityAvailable: 35,
      });
      await store.market.offers.put(TENANT, expiring);
      assert.deepEqual(await store.market.offers.get(TENANT, 'offer-2'), expiring);

      assert.equal(await store.market.offers.get(TENANT, 'offer-nope'), null);
      assert.equal((await store.market.offers.listOpen(TENANT, 'RENDER-H100')).length, 2);
      assert.equal((await store.market.offers.listFor(TENANT, BUYER)).length, 0, 'not shared between companies');
    });

    it('a bid and a trade round-trip unchanged', async () => {
      const bid = bidFixture();
      await store.market.bids.put(TENANT, bid);
      assert.deepEqual(await store.market.bids.get(TENANT, 'bid-1'), bid);
      assert.deepEqual(await store.market.bids.forOffer(TENANT, 'offer-1'), [bid]);

      const trade = tradeFixture({ status: 'proposed', authorisationSerial: null });
      await store.market.trades.put(TENANT, trade);
      assert.deepEqual(await store.market.trades.get(TENANT, 'trade-1'), trade);
      assert.deepEqual(await store.market.trades.forParticipant(TENANT, SELLER), [trade]);
    });

    it('a mandate round-trips, and revocation is immediate and happens once', async () => {
      const mandate = mandateFixture();
      await store.market.mandates.put(TENANT, mandate);
      assert.deepEqual(await store.market.mandates.get(TENANT, 'mdt-1'), mandate);
      assert.deepEqual(await store.market.mandates.forAgent(TENANT, BUYER, 'agent-7'), mandate);

      assert.equal(await store.market.mandates.revoke(TENANT, 'mdt-1', NOW + 10), 1);
      assert.equal(await store.market.mandates.revoke(TENANT, 'mdt-1', NOW + 20), 0, 'already revoked');
      assert.equal(
        (await store.market.mandates.get(TENANT, 'mdt-1'))?.revokedAt,
        NOW + 10,
        'the first revocation time stands',
      );
      assert.equal(
        await store.market.mandates.forAgent(TENANT, BUYER, 'agent-7'),
        null,
        'a revoked mandate empowers nobody',
      );
    });

    /* -------------------------------------------- the reservation CAS */

    it('reserveQuantity returns 1 for the winner and 0 for a stale expected', async () => {
      await store.market.offers.put(TENANT, offerFixture({ quantityAvailable: 200 }));

      // Both buyers read the same offer. This is the realistic race: in memory
      // BOTH of them are looking at 200 units and both decisions are sound.
      const read = (await store.market.offers.get(TENANT, 'offer-1'))!;

      const first = await store.market.offers.reserveQuantity(TENANT, 'offer-1', read.quantityAvailable, 40);
      const second = await store.market.offers.reserveQuantity(TENANT, 'offer-1', read.quantityAvailable, 40);

      assert.equal(first, 1, 'one buyer wins the race');
      assert.equal(second, 0, 'the other is told to re-read rather than taking units that moved');

      const after = (await store.market.offers.get(TENANT, 'offer-1'))!;
      assert.equal(after.quantityAvailable, 160, 'not 120 — only one reservation landed');
    });

    it('the loser of the race succeeds once it re-reads', async () => {
      await store.market.offers.put(TENANT, offerFixture({ quantityAvailable: 200 }));
      const stale = (await store.market.offers.get(TENANT, 'offer-1'))!;

      assert.equal(await store.market.offers.reserveQuantity(TENANT, 'offer-1', stale.quantityAvailable, 40), 1);
      assert.equal(await store.market.offers.reserveQuantity(TENANT, 'offer-1', stale.quantityAvailable, 40), 0);

      const reread = (await store.market.offers.get(TENANT, 'offer-1'))!;
      assert.equal(await store.market.offers.reserveQuantity(TENANT, 'offer-1', reread.quantityAvailable, 40), 1);
      assert.equal((await store.market.offers.get(TENANT, 'offer-1'))!.quantityAvailable, 120);
    });

    it('two concurrent reservations of the same units produce exactly one fill', async () => {
      await store.market.offers.put(TENANT, offerFixture({ quantityAvailable: 50 }));
      const read = (await store.market.offers.get(TENANT, 'offer-1'))!;

      const rows = await Promise.all([
        store.market.offers.reserveQuantity(TENANT, 'offer-1', read.quantityAvailable, 50),
        store.market.offers.reserveQuantity(TENANT, 'offer-1', read.quantityAvailable, 50),
      ]);

      assert.deepEqual([...rows].sort(), [0, 1], 'exactly one caller may take the last 50 hours');
      assert.equal((await store.market.offers.get(TENANT, 'offer-1'))!.quantityAvailable, 0);
    });

    it('quantity never goes negative, however the caller asks', async () => {
      await store.market.offers.put(TENANT, offerFixture({ quantityAvailable: 5, minimumQuantity: 1 }));

      assert.equal(
        await store.market.offers.reserveQuantity(TENANT, 'offer-1', 5, 10),
        0,
        'asking for more than exists is a refusal, not a negative balance',
      );
      assert.equal((await store.market.offers.get(TENANT, 'offer-1'))!.quantityAvailable, 5, 'untouched');

      assert.equal(await store.market.offers.reserveQuantity(TENANT, 'offer-1', 5, 5), 1, 'draining exactly is fine');
      assert.equal((await store.market.offers.get(TENANT, 'offer-1'))!.quantityAvailable, 0);

      assert.equal(await store.market.offers.reserveQuantity(TENANT, 'offer-1', 0, 1), 0, 'and an empty offer stays empty');
      assert.equal((await store.market.offers.get(TENANT, 'offer-1'))!.quantityAvailable, 0);

      // A release puts units back, and it is the only way they come back.
      assert.equal(await store.market.offers.releaseQuantity(TENANT, 'offer-1', 5), 1);
      assert.equal((await store.market.offers.get(TENANT, 'offer-1'))!.quantityAvailable, 5);
    });

    /* -------------------------------------------- the settlement CAS */

    it('markSettled settles exactly once under two concurrent callers', async () => {
      await store.market.trades.put(TENANT, tradeFixture());

      const rows = await Promise.all([
        store.market.trades.markSettled(TENANT, 'trade-1', 'authorised', NOW + 1),
        store.market.trades.markSettled(TENANT, 'trade-1', 'authorised', NOW + 2),
      ]);

      assert.deepEqual([...rows].sort(), [0, 1], 'a trade settles exactly once');

      const after = (await store.market.trades.get(TENANT, 'trade-1'))!;
      assert.equal(after.status, 'settled');
      assert.ok(after.settledAt === NOW + 1 || after.settledAt === NOW + 2, 'and carries one settlement time');

      assert.equal(
        await store.market.trades.markSettled(TENANT, 'trade-1', 'authorised', NOW + 3),
        0,
        'a later caller finds the claim already taken',
      );
    });

    it('markSettled refuses a trade that was never authorised', async () => {
      await store.market.trades.put(TENANT, tradeFixture({ status: 'proposed', authorisationSerial: null }));
      assert.equal(await store.market.trades.markSettled(TENANT, 'trade-1', 'authorised', NOW + 1), 0);
      assert.equal((await store.market.trades.get(TENANT, 'trade-1'))!.status, 'proposed');
    });

    /* ------------------------------------------ the settlement transaction */

    it('a settlement writes both parties\' legs and both audit entries, and they reconcile', async () => {
      const trade = tradeFixture();
      await store.market.offers.put(TENANT, offerFixture());
      await store.market.trades.put(TENANT, trade);

      const outcome = settle(trade, DEFAULT_FEES, NOW + 10);
      assert.equal(outcome.settled, true);
      if (!outcome.settled) return;

      await store.market.trades.commitSettlement(
        TENANT,
        outcome.record,
        trade,
        (heads) =>
          buildPostings({
            record: outcome.record,
            trade,
            offerRationaleDigest: RATIONALE_DIGEST,
            heads,
            idFor: (index) => `posting-${index}`,
          }),
        [
          entry('market.settlement.committed', BUYER, { tradeId: trade.id, digest: outcome.record.digest }),
          entry('market.settlement.committed', SELLER, { tradeId: trade.id, digest: outcome.record.digest }),
        ],
      );

      const postings = await store.market.postings.forTrade(TENANT, 'trade-1');
      assert.equal(postings.length, outcome.record.legs.length, 'every leg landed');
      assert.ok(postings.some((p) => p.participant === SELLER), 'the seller has legs');
      assert.ok(postings.some((p) => p.participant === BUYER), 'the buyer has legs');

      for (const participant of [SELLER, BUYER]) {
        const own = postings.filter((p) => p.participant === participant);
        assert.equal(own.reduce((acc, p) => acc + p.amount, 0n), 0n, `${participant}'s books balance on their own`);
      }

      const log = await store.audit.list(TENANT, 50);
      assert.equal(
        log.filter((e) => e.event === 'market.settlement.committed').length,
        2,
        'one entry per party, committed with the legs',
      );
      assert.equal((await store.audit.verify(TENANT)).ok, true, 'and the chain still verifies');

      // The strongest statement available: what came back out of the database
      // IS this trade, by provenance.ts's own reckoning.
      assert.deepEqual(reconcile(trade, postings, { get: () => GENESIS }), { ok: true });

      assert.equal(
        await store.market.postings.headFor(TENANT, SELLER),
        postings.filter((p) => p.participant === SELLER).at(-1)!.digest,
        'the chain head is the seller\'s latest posting',
      );
      assert.equal(
        (await store.market.trades.get(TENANT, 'trade-1'))!.settledAt,
        NOW + 10,
      );
    });

    it('a settlement that fails mid-transaction leaves nothing behind', async () => {
      const trade = tradeFixture();
      await store.market.offers.put(TENANT, offerFixture());
      await store.market.trades.put(TENANT, trade);

      const outcome = settle(trade, DEFAULT_FEES, NOW + 10);
      assert.equal(outcome.settled, true);
      if (!outcome.settled) return;

      /*
       * The forced failure. The trade row is updated and every posting is
       * inserted BEFORE the audit entries are appended, so an entry that
       * cannot be hashed — `detail` carrying a bigint, which `canonicalise`
       * refuses rather than guessing at — fails at the last step with
       * everything else already written. If the transaction is not real, the
       * legs survive and the audit trail does not, which is the worst of the
       * three possible outcomes.
       */
      await assert.rejects(() =>
        store.market.trades.commitSettlement(
          TENANT,
          outcome.record,
          trade,
          (heads) =>
            buildPostings({
              record: outcome.record,
              trade,
              offerRationaleDigest: RATIONALE_DIGEST,
              heads,
              idFor: (index) => `posting-${index}`,
            }),
          [
            entry('market.settlement.committed', BUYER, { tradeId: trade.id }),
            entry('market.settlement.committed', SELLER, { gross: trade.grossAmount as unknown as string }),
          ],
        ),
      );

      assert.deepEqual(
        await store.market.postings.forTrade(TENANT, 'trade-1'),
        [],
        'no legs — not the buyer\'s, not the seller\'s',
      );
      assert.equal(await store.market.postings.headFor(TENANT, SELLER), GENESIS, 'and no chain was advanced');
      assert.deepEqual(await store.audit.list(TENANT, 50), [], 'no audit entry for something that did not happen');
      assert.equal(
        (await store.market.trades.get(TENANT, 'trade-1'))!.settledAt,
        null,
        'and the trade is not marked settled',
      );
    });

    it('a settlement cannot be committed against a trade that was never persisted', async () => {
      const trade = tradeFixture();
      await store.market.offers.put(TENANT, offerFixture());

      const outcome = settle(trade, DEFAULT_FEES, NOW + 10);
      assert.equal(outcome.settled, true);
      if (!outcome.settled) return;

      await assert.rejects(
        () =>
          store.market.trades.commitSettlement(
            TENANT,
            outcome.record,
            trade,
            (heads) =>
              buildPostings({
                record: outcome.record,
                trade,
                offerRationaleDigest: RATIONALE_DIGEST,
                heads,
                idFor: (index) => `posting-${index}`,
              }),
            [],
          ),
        /never persisted/,
      );
      assert.deepEqual(await store.market.postings.forTrade(TENANT, 'trade-1'), []);
    });

    /* ------------------------------------------------------------ money */

    it('money survives the round trip exactly above Number.MAX_SAFE_INTEGER', async () => {
      assert.equal(
        Number(PAST_SAFE.toString()),
        9_007_199_254_740_992,
        'the premise: a JavaScript number cannot hold this value, so nothing on the path may be one',
      );

      await store.market.offers.put(
        TENANT,
        offerFixture({ unitPrice: PAST_SAFE, quantityAvailable: 1, minimumQuantity: 1 }),
      );
      assert.equal((await store.market.offers.get(TENANT, 'offer-1'))!.unitPrice, PAST_SAFE);

      const trade = tradeFixture({
        quantity: 1,
        unitPrice: PAST_SAFE,
        grossAmount: PAST_SAFE,
        feeAmount: 0n,
      });
      await store.market.trades.put(TENANT, trade);

      const read = (await store.market.trades.get(TENANT, 'trade-1'))!;
      assert.equal(read.grossAmount, PAST_SAFE, 'to the minor unit');
      assert.equal(read.unitPrice, PAST_SAFE);
      assert.equal(read.grossAmount - PAST_SAFE, 0n, 'and the difference is exactly nothing');

      // ...and through the legs, which is where it would actually be spent.
      const outcome = settle(trade, DEFAULT_FEES, NOW + 10);
      assert.equal(outcome.settled, true);
      if (!outcome.settled) return;

      await store.market.trades.commitSettlement(
        TENANT,
        outcome.record,
        trade,
        (heads) =>
          buildPostings({
            record: outcome.record,
            trade,
            offerRationaleDigest: RATIONALE_DIGEST,
            heads,
            idFor: (index) => `posting-${index}`,
          }),
        [],
      );

      const postings = await store.market.postings.forTrade(TENANT, 'trade-1');
      const buyerCash = postings.find((p) => p.participant === BUYER && p.account === 'cash')!;
      assert.equal(buyerCash.amount, -PAST_SAFE, 'the buyer is out exactly what the seller is owed');
      for (const participant of [SELLER, BUYER]) {
        assert.equal(
          postings.filter((p) => p.participant === participant).reduce((acc, p) => acc + p.amount, 0n),
          0n,
        );
      }
    });

    it('a float on the money path is refused, not rounded', async () => {
      await assert.rejects(
        () => store.market.offers.put(TENANT, offerFixture({ unitPrice: 12.5 as unknown as bigint })),
        /Article III/,
        'a fractional price must not be silently truncated into minor units',
      );

      await assert.rejects(
        () => store.market.trades.put(TENANT, tradeFixture({ grossAmount: 500 as unknown as bigint })),
        /Article III/,
        'even an integer-valued JS number is refused — by the time it is a number the loss has happened',
      );

      assert.equal(await store.market.offers.get(TENANT, 'offer-1'), null, 'and nothing was written');
      assert.equal(await store.market.trades.get(TENANT, 'trade-1'), null);
    });

    /* --------------------------------------------- the port, end to end */

    it('a MarketEngine built on createMarketPort trades against live rows', async () => {
      let clock = NOW;
      let ids = 0;

      const estate: EstateState = {
        halted: false,
        sanctionedParticipants: new Set<string>(),
        admittedParticipants: new Set<string>([SELLER, BUYER]),
      };
      const limits: ParticipantLimits = {
        maxOrderNotional: fromDecimalString('100000.00'),
        maxDailyNotional: fromDecimalString('500000.00'),
        committedToday: 0n,
        marginFloorBasisPoints: 0,
      };
      const auth: AuthorisationFacts = {
        serial: 'rcpt-1',
        authorisedParty: BUYER,
        ceiling: fromDecimalString('100000.00'),
        expiresAt: NOW + 86_400_000,
        requestedBy: 'buying-agent',
        authorisedBy: 'comptroller',
      };

      const port = createMarketPort(store, TENANT, {
        estate: () => estate,
        limitsFor: () => limits,
        authorisationFor: () => auth,
        unitCostFor: () => fromDecimalString('5.00'),
        now: () => clock,
        newId: (prefix) => `${prefix}-${++ids}`,
      });
      const engine = new MarketEngine(port);

      await store.market.offers.put(TENANT, offerFixture());
      await store.market.bids.put(TENANT, bidFixture());

      const accepted = await engine.acceptBid(bidFixture());
      assert.equal(accepted.ok, true, accepted.ok ? '' : accepted.refusal.detail);
      if (!accepted.ok) return;

      assert.equal(
        (await store.market.offers.get(TENANT, 'offer-1'))!.quantityAvailable,
        160,
        'the reservation went through the real compare-and-swap',
      );
      assert.equal((await store.market.trades.get(TENANT, accepted.value.id))!.status, 'proposed');

      clock = NOW + 1_000;
      const authorised = await engine.authorise(accepted.value.id);
      assert.equal(authorised.ok, true, authorised.ok ? '' : authorised.refusal.detail);
      if (!authorised.ok) return;
      assert.equal((await store.market.trades.get(TENANT, accepted.value.id))!.authorisationSerial, 'rcpt-1');

      clock = NOW + 2_000;
      const settled = await engine.settleTrade(accepted.value.id);
      assert.equal(settled.ok, true, settled.ok ? '' : settled.refusal.detail);
      if (!settled.ok) return;

      const postings = await store.market.postings.forTrade(TENANT, accepted.value.id);
      assert.equal(postings.length, 6, 'three legs each, persisted');
      const log = await store.audit.list(TENANT, 50);
      assert.equal(
        log.filter((e) => e.event === 'market.settlement.committed').length,
        2,
        'exactly one committed entry per party — written inside the settlement transaction',
      );
      assert.equal((await store.audit.verify(TENANT)).ok, true);

      // Settling again is a refusal, not a second set of legs.
      const again = await engine.settleTrade(accepted.value.id);
      assert.equal(again.ok, false);
      assert.equal((await store.market.postings.forTrade(TENANT, accepted.value.id)).length, 6);
    });

    /* ------------------------------ the engine's own writes, against real rows
     *
     * `postOffer` and `acceptBid` both spend something before they have
     * anything to return: capacity is committed against the seller's position
     * and a listing is recorded. Until the offer and the bid were written,
     * that spend was charged against rows nothing could find — a reservation
     * with no offer, and a trade naming a bid that did not exist.
     *
     * What follows is deliberately end-to-end rather than a port unit test:
     * the claim is "the engine's output is in the database", and only the
     * database can answer it.
     */

    const POSITION = {
      participant: SELLER,
      sku: LISTING.sku,
      kind: 'depleting' as const,
      onHand: 200,
      committed: 0,
      delivered: 0,
      periodStart: null,
      periodEnd: null,
      issuanceCap: null,
      issued: 0,
      updatedAt: NOW - 1_000,
    };

    function makeEngine(over: { marginFloorBasisPoints?: number } = {}) {
      let ids = 0;
      const clock = { now: NOW };
      const port = createMarketPort(store, TENANT, {
        estate: (): EstateState => ({
          halted: false,
          sanctionedParticipants: new Set<string>(),
          admittedParticipants: new Set<string>([SELLER, BUYER]),
        }),
        limitsFor: (): ParticipantLimits => ({
          maxOrderNotional: fromDecimalString('100000.00'),
          maxDailyNotional: fromDecimalString('500000.00'),
          committedToday: 0n,
          marginFloorBasisPoints: over.marginFloorBasisPoints ?? 0,
        }),
        authorisationFor: (): AuthorisationFacts => ({
          serial: 'rcpt-1',
          authorisedParty: BUYER,
          ceiling: fromDecimalString('100000.00'),
          expiresAt: NOW + 86_400_000,
          requestedBy: 'buying-agent',
          authorisedBy: 'comptroller',
        }),
        unitCostFor: () => fromDecimalString('5.00'),
        now: () => clock.now,
        newId: (prefix) => `${prefix}-${++ids}`,
      });
      return { engine: new MarketEngine(port, DEFAULT_FEES), clock };
    }

    const postArgs = (over: Record<string, unknown> = {}) => ({
      seller: SELLER,
      listing: LISTING,
      unitPrice: fromDecimalString('12.50'),
      quantity: 40,
      minimumQuantity: 10,
      expiresAt: null,
      rationale: RATIONALE,
      ...over,
    });

    it('a posted offer is retrievable by id afterwards', async () => {
      await store.market.inventory.put(TENANT, POSITION);
      const { engine } = makeEngine();

      const posted = await engine.postOffer(postArgs());
      assert.equal(posted.ok, true, posted.ok ? '' : posted.refusal.detail);
      if (!posted.ok) return;

      const read = await store.market.offers.get(TENANT, posted.value.id);
      assert.notEqual(read, null, 'the reservation is already committed; an unfindable offer is what orphans it');
      assert.equal(read!.id, posted.value.id);
      assert.equal(read!.status, 'open');
      assert.equal(read!.quantityAvailable, 40);
    });

    it('a posted offer appears in listOpen, and in listOpen(sku) for its own SKU only', async () => {
      await store.market.inventory.put(TENANT, POSITION);
      await store.market.inventory.put(TENANT, { ...POSITION, sku: 'STORAGE-TB', updatedAt: NOW - 1_000 });
      const { engine } = makeEngine();

      const render = await engine.postOffer(postArgs());
      const storage = await engine.postOffer(
        postArgs({ listing: { ...LISTING, sku: 'STORAGE-TB', title: 'Cold storage', category: 'storage-tb-month', unit: 'tb-month' } }),
      );
      assert.equal(render.ok, true, render.ok ? '' : render.refusal.detail);
      assert.equal(storage.ok, true, storage.ok ? '' : storage.refusal.detail);
      if (!render.ok || !storage.ok) return;

      const open = await store.market.offers.listOpen(TENANT);
      assert.deepEqual(
        new Set(open.map((o) => o.id)),
        new Set([render.value.id, storage.value.id]),
        'an offer nobody can list is an offer nobody can take',
      );

      const renderOnly = await store.market.offers.listOpen(TENANT, LISTING.sku);
      assert.deepEqual(
        renderOnly.map((o) => o.id),
        [render.value.id],
        'the SKU filter must not leak another SKU into a buyer\'s book',
      );
      assert.deepEqual((await store.market.offers.listOpen(TENANT, 'STORAGE-TB')).map((o) => o.id), [storage.value.id]);
    });

    it('an accepted bid is retrievable, and the trade\'s offerId and bidId both resolve', async () => {
      await store.market.inventory.put(TENANT, POSITION);
      const { engine } = makeEngine();

      const posted = await engine.postOffer(postArgs({ quantity: 200 }));
      assert.equal(posted.ok, true, posted.ok ? '' : posted.refusal.detail);
      if (!posted.ok) return;

      const bid = bidFixture({ id: 'bid-live', offerId: posted.value.id });
      const accepted = await engine.acceptBid(bid);
      assert.equal(accepted.ok, true, accepted.ok ? '' : accepted.refusal.detail);
      if (!accepted.ok) return;

      assert.deepEqual(
        await store.market.bids.get(TENANT, accepted.value.bidId),
        bid,
        'the engine never stored this bid before; the trade below names it',
      );
      assert.deepEqual(await store.market.bids.forOffer(TENANT, posted.value.id), [bid]);

      // The link check, which is the thing `reconcile` actually walks.
      const trade = (await store.market.trades.get(TENANT, accepted.value.id))!;
      assert.notEqual(await store.market.offers.get(TENANT, trade.offerId), null, 'offerId resolves to a real row');
      assert.notEqual(await store.market.bids.get(TENANT, trade.bidId), null, 'bidId resolves to a real row');
    });

    it('a REFUSED postOffer persists nothing: no offer row and no stranded reservation', async () => {
      // 10 units declared, 40 asked for. The refusal arrives at the inventory
      // compare-and-swap — the LATEST point postOffer can still say no, and
      // therefore the point at which a premature write would already have
      // landed. This is the test that distinguishes "writes the offer" from
      // "writes the offer in the right place".
      await store.market.inventory.put(TENANT, { ...POSITION, onHand: 10 });
      const { engine } = makeEngine();

      const refused = await engine.postOffer(postArgs({ quantity: 40 }));
      assert.equal(refused.ok, false);
      if (refused.ok) return;
      assert.equal(refused.refusal.code, 'inventory_insufficient');

      assert.deepEqual(await store.market.offers.listOpen(TENANT), [], 'a refused offer is not in the book');
      assert.deepEqual(await store.market.offers.listFor(TENANT, SELLER), [], 'nor in the seller\'s own');
      assert.equal(await store.market.offers.get(TENANT, 'offer-1'), null, 'and not under the id it would have had');

      const position = (await store.market.inventory.get(TENANT, SELLER, LISTING.sku))!;
      assert.equal(position.committed, 0, 'capacity consumed by a refused offer is capacity nothing accounts for');
      assert.equal(position.onHand, 10, 'and stock does not move on a refusal either');
      assert.equal(
        await store.market.listings.count(TENANT, SELLER, LISTING.sku),
        0,
        'a refused offer is not a listing, so it cannot make the next one look like a repeat',
      );
    });

    it('the Offer read back out of the store equals the one the engine returned, to the minor unit', async () => {
      await store.market.inventory.put(TENANT, POSITION);
      const { engine } = makeEngine();

      const posted = await engine.postOffer(
        postArgs({ unitPrice: fromDecimalString('12.57'), quantity: 40, expiresAt: NOW + 604_800_000 }),
      );
      assert.equal(posted.ok, true, posted.ok ? '' : posted.refusal.detail);
      if (!posted.ok) return;

      const read = (await store.market.offers.get(TENANT, posted.value.id))!;

      // Whole-value equality first: anything the driver dropped or coerced
      // shows up here rather than in whichever field a later test happens to
      // look at.
      assert.deepEqual(read, posted.value, 'the row IS the offer, not a lossy likeness of it');

      // Then the two fields a round trip actually tends to break, stated
      // separately so a failure names the cause.
      assert.equal(typeof read.unitPrice, 'bigint');
      assert.equal(read.unitPrice, fromDecimalString('12.57'), 'exact minor units, not 12.57 via a float');
      assert.equal(read.unitPrice - posted.value.unitPrice, 0n);
      assert.equal(
        digestRationale(read.rationale.summary, read.rationale.inputs, read.rationale.threshold),
        RATIONALE_DIGEST,
        'the rationale digest survives storage — it is what every posting for this offer is chained to',
      );
    });
  });
}

if (sqliteModule) runSuite('sqlite', makeSqlite);
if (PG_URL) runSuite('postgres', makePostgres);

if (!sqliteModule && !PG_URL) {
  describe('market persistence', () => {
    it('has no backend to prove anything against', {
      skip:
        'better-sqlite3 could not be loaded (optional native dependency) and TEST_DATABASE_URL is not set. ' +
        'Set TEST_DATABASE_URL to a Postgres this test may own, or install better-sqlite3, and run again.',
    }, () => {});
  });
}
