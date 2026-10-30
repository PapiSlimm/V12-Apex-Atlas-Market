/**
 * The `MarketPort`, wired to the live store.
 *
 * WHAT THIS FILE CLOSES
 * ---------------------
 * Everything else in `server/market` is a correct decision made in memory.
 * `MarketEngine` takes a `MarketPort` and, until this file existed, no
 * production code implemented one — the market was a complete, well-tested
 * library with nowhere to write. `createMarketPort(store, tenantId, deps)` is
 * the adapter that makes `new MarketEngine(port)` operate on real rows.
 *
 * WHAT IS HERE AND WHAT IS DELIBERATELY NOT
 * -----------------------------------------
 * Everything the STORE can answer is answered from the store: offers, bids,
 * trades, inventory, listing counts, postings. Four things it cannot, because
 * they are not the trade layer's state, arrive as `deps`:
 *
 *   estate()            — who is admitted, who is sanctioned, is there a halt
 *   limitsFor()         — a participant's ceilings and margin floor
 *   authorisationFor()  — the Article IV comptroller receipt for a trade
 *   unitCostFor()       — the seller's cost basis, for the §3.5 margin floor
 *
 * Supplying those from the store would mean inventing tables for facts that
 * other parts of the estate already own, and a port that pretends to know
 * things it does not is worse than one that asks.
 *
 * THE TWO COMPARE-AND-SWAPS PASS STRAIGHT THROUGH
 * -----------------------------------------------
 * `reserveQuantity` and `markTradeSettled` return the store's ROW COUNT
 * unchanged. No `> 0`, no `Boolean(...)`, no retry hidden in here. The engine
 * is written around the distinction between "I won" and "somebody moved
 * first"; collapsing it to a boolean at this layer would silently remove the
 * control that `engine.ts` opens by explaining.
 */

import crypto from 'crypto';
import type { MarketPort } from './engine';
import type { AuthorisationFacts, EstateState, ParticipantLimits } from './guards';
import type { InventoryPosition } from './inventory';
import { buildPostings, digestRationale } from './provenance';
import type { Bid, Offer, ParticipantId, SettlementRecord, Trade } from './types';
import type { Minor } from '../constitution/money';
import type { NewAuditEntry, Store, TenantId } from '../store/types';

/** The facts the trade layer does not own. Everything else comes from the store. */
export interface MarketPortDeps {
  estate(): EstateState | Promise<EstateState>;
  limitsFor(participant: ParticipantId): ParticipantLimits | Promise<ParticipantLimits>;
  authorisationFor(tradeId: string): AuthorisationFacts | Promise<AuthorisationFacts>;
  /** The seller's unit cost, for Article III §3.5. */
  unitCostFor(seller: ParticipantId, sku: string): Minor | Promise<Minor>;
  /**
   * Who the audit chain records as having acted. The participant is carried
   * separately, in `subject`, because the two are different questions: which
   * company the action was for, and which agent or person performed it.
   */
  actor?: { id: string; name: string; role: string };
  now?: () => number;
  newId?: (prefix: string) => string;
}

/**
 * `detail` is hashed into the audit chain as JSON, and `JSON.stringify` throws
 * on a bigint rather than guessing. Monetary values become decimal strings —
 * exactly, and reversibly, which `Number()` would not be.
 */
function jsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value instanceof Set) return [...value].map(jsonSafe);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, jsonSafe(v)]),
    );
  }
  return value;
}

const SETTLEMENT_COMMITTED = 'market.settlement.committed';

export function createMarketPort(store: Store, tenantId: TenantId, deps: MarketPortDeps): MarketPort {
  const now = deps.now ?? (() => Date.now());
  const newId = deps.newId ?? ((prefix: string) => `${prefix}-${crypto.randomUUID()}`);
  const actor = deps.actor ?? { id: 'market-engine', name: 'Market engine', role: 'System Admin' };

  const auditEntry = (event: {
    event: string;
    participant: ParticipantId;
    outcome: 'allowed' | 'refused';
    detail: Record<string, unknown>;
  }): NewAuditEntry => ({
    event: event.event,
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    subject: event.participant,
    outcome: event.outcome,
    detail: jsonSafe(event.detail) as Record<string, unknown>,
  });

  return {
    // ------------------------------------------------------------- offers
    getOffer: (id: string): Promise<Offer | null> => store.market.offers.get(tenantId, id),

    /**
     * The engine's own write, not the caller's.
     *
     * `offers.put` is an insert-or-replace of the whole row, which is exactly
     * right here and exactly wrong for quantity — that is why the engine
     * never reaches for it to move units and `reserveQuantity` exists
     * instead. The money validation inside `put` is load-bearing: a float
     * unit price is refused at this boundary rather than truncated, so a
     * posting that would have been a penny wrong never becomes durable.
     */
    saveOffer: (offer: Offer): Promise<void> => store.market.offers.put(tenantId, offer),

    /** Row count, verbatim. 1 won the race, 0 means re-read. */
    reserveQuantity: (offerId: string, expected: number, quantity: number): Promise<number> =>
      store.market.offers.reserveQuantity(tenantId, offerId, expected, quantity),

    releaseQuantity: async (offerId: string, quantity: number): Promise<void> => {
      await store.market.offers.releaseQuantity(tenantId, offerId, quantity);
    },

    // --------------------------------------------------------------- bids
    /**
     * Idempotent by id. `acceptBid` may legitimately be handed a bid the
     * caller already stored — re-writing the identical row is the correct
     * outcome, and refusing it would make the engine's guarantee depend on
     * whether somebody else happened to persist it first.
     */
    saveBid: (bid: Bid): Promise<void> => store.market.bids.put(tenantId, bid),

    // ------------------------------------------------------------- trades
    saveTrade: (trade: Trade): Promise<void> => store.market.trades.put(tenantId, trade),

    getTrade: (id: string): Promise<Trade | null> => store.market.trades.get(tenantId, id),

    /** Row count, verbatim. A trade settles exactly once and this is how. */
    markTradeSettled: (id: string, expected: Trade['status'], at: number): Promise<number> =>
      store.market.trades.markSettled(tenantId, id, expected, at),

    /**
     * One transaction: both parties' legs, as linked postings, and both
     * parties' audit entries.
     *
     * The offer is required, not optional. Article V says a price has a
     * recorded reason; `buildPostings` carries that reason's digest into every
     * posting, and a settlement whose provenance cannot name the offer it came
     * from is exactly the unexplainable number the Article forbids. Refusing
     * here is louder than writing a posting with an empty `rationaleDigest`,
     * which `reconcile` would later report as a `missing_link` nobody can
     * reconstruct.
     */
    commitSettlement: async (record: SettlementRecord, trade: Trade): Promise<void> => {
      const offer = await store.market.offers.get(tenantId, trade.offerId);
      if (!offer) {
        throw new Error(
          `Article V §5.1: trade ${trade.id} cannot settle because offer ${trade.offerId} is not ` +
            'persisted. A settlement with no recorded reason for its price has no provenance.',
        );
      }

      const offerRationaleDigest = digestRationale(
        offer.rationale.summary,
        offer.rationale.inputs,
        offer.rationale.threshold,
      );

      // Recorded for BOTH sides. A settlement a participant cannot see in
      // their own chain is not one they can rely on.
      const entries = [trade.buyer, trade.seller].map((participant) =>
        auditEntry({
          event: SETTLEMENT_COMMITTED,
          participant,
          outcome: 'allowed',
          detail: {
            tradeId: trade.id,
            digest: record.digest,
            gross: trade.grossAmount.toString(),
            fee: trade.feeAmount.toString(),
          },
        }),
      );

      await store.market.trades.commitSettlement(
        tenantId,
        record,
        trade,
        (heads) =>
          buildPostings({
            record,
            trade,
            offerRationaleDigest,
            heads,
            idFor: () => newId('posting'),
          }),
        entries,
      );
    },

    // ------------------------------------------------- facts from outside
    estate: async (): Promise<EstateState> => deps.estate(),
    limitsFor: async (participant: ParticipantId): Promise<ParticipantLimits> => deps.limitsFor(participant),
    authorisationFor: async (tradeId: string): Promise<AuthorisationFacts> => deps.authorisationFor(tradeId),
    unitCostFor: async (seller: ParticipantId, sku: string): Promise<Minor> => deps.unitCostFor(seller, sku),

    // ---------------------------------------------------------- inventory
    inventoryFor: (participant: ParticipantId, sku: string): Promise<InventoryPosition | null> =>
      store.market.inventory.get(tenantId, participant, sku),

    priorListings: (participant: ParticipantId, sku: string): Promise<number> =>
      store.market.listings.count(tenantId, participant, sku),

    /** Row count, verbatim — the third compare-and-swap in this interface. */
    saveInventory: (position: InventoryPosition, expectedUpdatedAt: number): Promise<number> =>
      store.market.inventory.save(tenantId, position, expectedUpdatedAt),

    recordListing: (participant: ParticipantId, sku: string, at: number): Promise<void> =>
      store.market.listings.record(tenantId, participant, sku, at),

    // -------------------------------------------------------------- audit
    /**
     * Every event EXCEPT a settlement, which this port writes itself.
     *
     * `commitSettlement` above writes both parties' settlement entries inside
     * the transaction that writes the legs. Anything arriving here is, by
     * definition, outside a transaction — so a `market.settlement.committed`
     * reaching this method would be an un-atomic duplicate of an entry the
     * chain already carries, and could outlive a rollback of the settlement
     * it describes.
     *
     * `engine.ts` used to emit exactly that, and this method used to swallow
     * it silently. Swallowing was the wrong shape: it left the engine looking
     * correct while depending on a port to quietly undo it, so any other
     * MarketPort implementation would have reintroduced the duplicate. The
     * engine no longer emits it, and this refuses loudly if anything starts
     * again.
     */
    audit: async (event): Promise<void> => {
      if (event.event === SETTLEMENT_COMMITTED) {
        throw new Error(
          `${SETTLEMENT_COMMITTED} must be written inside the settlement transaction by ` +
            'commitSettlement, never through audit(). An entry written here is not atomic ' +
            'with the legs it describes and can survive their rollback.',
        );
      }
      await store.audit.append(tenantId, auditEntry(event));
    },

    now,
    newId,
  };
}
