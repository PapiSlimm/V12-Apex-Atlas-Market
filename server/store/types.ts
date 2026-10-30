/**
 * Storage contract.
 *
 * Everything above this line in the stack talks to `Store` and nothing else, so
 * swapping SQLite for Postgres — or Postgres for something else later — is a
 * factory change rather than a rewrite. Two implementations ship and both are
 * exercised by the same conformance suite (`tests/store.test.ts`), which is the
 * only way an interface like this stays honest.
 *
 * All methods are async even where the backing driver is synchronous. A
 * synchronous interface would have made the Postgres implementation impossible
 * without changing every call site.
 */

import type { MarketAsset } from '../hermes';
import type { Fill, Order, OrderStatus } from '../assets/types';
import type { Tenant, TenantId, TenantPlan } from './tenancy';
import type { AiUsage, Invite, RedeemResult, UsageDelta } from './beta';
import type { ExternalKeyRecord, Scope } from '../external/keys';
import type { InventoryPosition } from '../market/inventory';
import type { Bid, Leg, Offer, ParticipantId, SettlementRecord, Trade } from '../market/types';
import type { ChainHeads, Posting } from '../market/provenance';
import type { Mandate } from '../market/mandate';
import type { PrincipalKey, RotationStatement } from '../market/principal-keys';
import type { Minor } from '../constitution/money';
import type { WaitlistEntry } from '../marketing/waitlist';

export * from './tenancy';
export * from './beta';
export type { ExternalKeyRecord, Scope, InventoryPosition, WaitlistEntry, PrincipalKey };

/**
 * A refund or an escrow release, committed as one atomic fact.
 *
 * `kind` is part of the uniqueness constraint, so a trade may have exactly one
 * refund and exactly one release and never two of either. `decidedBy` is not
 * optional: Article X reserves dispute resolution to a human, and a correction
 * with no named decider is a correction nobody made.
 */
export interface CorrectionRecord {
  id: string;
  tradeId: string;
  kind: 'refund' | 'release';
  legs: Leg[];
  /** SHA-256 over the legs, linking this into the trade's provenance. */
  digest: string;
  reason: string;
  decidedBy: string;
  createdAt: number;
}

/**
 * A participant's own ceilings — the authority a mandate delegates a slice of.
 *
 * Money is `Minor` here and an exact integer column underneath, like every
 * other monetary value in the system. There is no default: a participant with
 * no row has no limits on record, and the read path must treat that as a
 * refusal rather than as permission.
 */
export interface ParticipantLimitRecord {
  participant: ParticipantId;
  maxOrderNotional: Minor;
  maxDailyNotional: Minor;
  marginFloorBasisPoints: number;
  updatedAt: number;
}

/** Why a rotation was refused, as the store reports it. */
export type RotationOutcome =
  | { ok: true; outgoingKeyId: string }
  | { ok: false; reason: string; detail: string; escalation: string };

export type RegistrationOutcome =
  | { ok: true }
  | { ok: false; reason: string; detail: string; escalation: string };

export type UserRole = 'Executive' | 'Arbitrage Trader' | 'LoRABlender Engineer' | 'System Admin';

export interface UserRecord {
  id: string;
  tenantId: TenantId;
  email: string;
  name: string;
  passwordHash: string;
  role: UserRole;
  createdAt: string;
}

export interface TwinNode {
  id: string;
  name: string;
  type: 'city_hub' | 'factory_node' | 'warehouse_node';
  node_id: string;
  parent_hub?: string;
  filePath: string;
  coordinates?: [number, number];
  connectedNodes: string[];
  metrics: Record<string, unknown> & { status: 'operational' | 'degraded' | 'maintenance' };
  content: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface TradeRecord {
  id: string;
  asset_id: string;
  action: string;
  quantity: number;
  unit_price: number;
  realized_net_per_unit: number;
  realized_net_total: number;
  executedBy: string;
  executedById: string;
  timestamp: string;
  simulated: boolean;
}

/**
 * One link in the audit chain. Refusals are recorded with the same weight as
 * fills: for anything money-adjacent, "why did the system say no" is as much a
 * compliance question as "why did it say yes".
 */
export interface AuditEntry {
  seq: number;
  id: string;
  timestamp: string;
  /** e.g. 'trade.executed', 'trade.refused', 'vault.updated', 'auth.login' */
  event: string;
  actorId: string | null;
  actorName: string | null;
  actorRole: string | null;
  subject: string | null;
  outcome: 'allowed' | 'refused' | 'info';
  detail: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export type NewAuditEntry = Omit<AuditEntry, 'seq' | 'id' | 'timestamp' | 'prevHash' | 'hash'>;

export interface ChainVerification {
  ok: boolean;
  entries: number;
  /** Sequence number of the first entry whose hash does not match. */
  brokenAt?: number;
  reason?: string;
}

/** Result of an atomic liquidation attempt. */
export interface LiquidationResult {
  asset: MarketAsset;
  quantity: number;
  unitPrice: number;
}

export type { Order, Fill, OrderStatus };

export interface Store {
  readonly dialect: 'sqlite' | 'postgres';
  init(): Promise<void>;
  close(): Promise<void>;
  /** Drop and recreate every table. Test-only. */
  reset(): Promise<void>;

  /** Tenants themselves are the one collection that is not tenant-scoped. */
  tenants: {
    create(tenant: Tenant): Promise<Tenant>;
    get(id: TenantId): Promise<Tenant | null>;
    getBySlug(slug: string): Promise<Tenant | null>;
    list(): Promise<Tenant[]>;
    setPlan(id: TenantId, plan: TenantPlan): Promise<Tenant | null>;
    count(): Promise<number>;
  };

  users: {
    /**
     * Email is unique GLOBALLY, not per tenant. Two tenants cannot both own
     * alice@example.com: a login form takes an email and a password with no
     * tenant selector, so a per-tenant unique constraint would make sign-in
     * ambiguous. Revisit only alongside multi-org membership.
     */
    findByEmail(email: string): Promise<UserRecord | null>;
    findById(id: string): Promise<UserRecord | null>;
    create(user: UserRecord): Promise<UserRecord>;
    /** Seats currently consumed by a tenant, for seat-limit enforcement. */
    countForTenant(tenantId: TenantId): Promise<number>;
    listForTenant(tenantId: TenantId): Promise<UserRecord[]>;
    count(): Promise<number>;
  };

  nodes: {
    list(tenantId: TenantId): Promise<TwinNode[]>;
    get(tenantId: TenantId, id: string): Promise<TwinNode | null>;
    update(
      tenantId: TenantId,
      id: string,
      patch: { content?: string; metrics?: Record<string, unknown> },
      actor: string,
    ): Promise<TwinNode | null>;
  };

  assets: {
    list(tenantId: TenantId): Promise<MarketAsset[]>;
    get(tenantId: TenantId, id: string): Promise<MarketAsset | null>;
    /**
     * Compare-and-swap liquidation: zeroes the position only if it still has
     * inventory, and reports what it actually took.
     *
     * This has to be one statement. With the previous in-memory store the
     * check-then-write pair happened without an await between them, so it was
     * accidentally safe; the moment storage became async, two concurrent
     * requests could both pass the Hermes gate and both "sell" the same
     * position — double-spending the inventory and booking the profit twice.
     * Returns null when another request got there first.
     */
    liquidate(tenantId: TenantId, id: string): Promise<LiquidationResult | null>;
  };

  trades: {
    record(tenantId: TenantId, trade: TradeRecord): Promise<TradeRecord>;
    list(tenantId: TenantId, limit?: number): Promise<TradeRecord[]>;
  };

  /** One independently-verifiable hash chain per tenant. */
  audit: {
    append(tenantId: TenantId, entry: NewAuditEntry): Promise<AuditEntry>;
    list(tenantId: TenantId, limit?: number): Promise<AuditEntry[]>;
    verify(tenantId: TenantId): Promise<ChainVerification>;
    /** Platform-level health: verifies every tenant's chain. */
    verifyAll(): Promise<{ ok: boolean; tenants: number; broken: TenantId[] }>;
  };

  /**
   * Order book. `create` is idempotent on clientOrderId — the intent is
   * persisted BEFORE the venue is called, so a timeout is recoverable.
   */
  orders: {
    create(tenantId: TenantId, order: Order): Promise<{ order: Order; created: boolean }>;
    get(tenantId: TenantId, clientOrderId: string): Promise<Order | null>;
    update(tenantId: TenantId, clientOrderId: string, patch: Partial<Order>): Promise<Order | null>;
    list(tenantId: TenantId, limit?: number): Promise<Order[]>;
    /** Orders that are not in a terminal state — the reconciliation working set. */
    open(tenantId: TenantId): Promise<Order[]>;
  };

  fills: {
    /** Idempotent on marketplaceFillId: a replayed fill must not be counted twice. */
    record(tenantId: TenantId, fill: Fill): Promise<{ fill: Fill; created: boolean }>;
    forOrder(tenantId: TenantId, clientOrderId: string): Promise<Fill[]>;
    forAsset(tenantId: TenantId, assetId: string): Promise<Fill[]>;
    list(tenantId: TenantId, limit?: number): Promise<Fill[]>;
    /** Notional traded since a timestamp, for the rolling daily limit. */
    notionalSince(tenantId: TenantId, isoTimestamp: string): Promise<number>;
  };

  /** Small key/value store for cursors and operational flags. */
  meta: {
    get(tenantId: TenantId, key: string): Promise<string | null>;
    set(tenantId: TenantId, key: string, value: string): Promise<void>;
  };

  /**
   * Invites are the one collection that is deliberately NOT tenant-scoped:
   * they exist before the tenant they will create does.
   */
  invites: {
    create(invite: Invite): Promise<Invite>;
    /**
     * Atomic. One statement carries every precondition — not revoked, not
     * expired, uses below max — and the row count decides. A read-then-write
     * here is a race that lets two people share a single-use code.
     */
    redeem(codeHash: string, email: string): Promise<RedeemResult>;
    list(limit?: number): Promise<Invite[]>;
    revoke(id: string): Promise<Invite | null>;
    /** Codes that could still be redeemed right now. Drives the beta headroom. */
    countRedeemable(): Promise<number>;
  };

  /** Inference metering, per tenant per calendar month. */
  usage: {
    get(tenantId: TenantId, period: string): Promise<AiUsage>;
    /** Additive and idempotent-safe: an upsert, never a read-modify-write. */
    record(tenantId: TenantId, period: string, delta: UsageDelta): Promise<AiUsage>;
    list(period: string): Promise<AiUsage[]>;
  };

  /**
   * The market layer's durable state.
   *
   * Inventory is the seller's declared ability to deliver; listings are how
   * often they have offered a SKU, which is what makes "selling the same thing
   * more than once" answerable at the moment of posting; corrections are refunds
   * and escrow releases, which must land atomically or not at all.
   *
   * Offers, bids, trades, postings and mandates are the trade lifecycle itself
   * — what `MarketEngine` reads and writes through its `MarketPort`. Note what
   * these are NOT: the legacy top-level `trades` collection is the asset-desk
   * ledger, with floating-point prices and no relation to a market `Trade`.
   * Two things called a trade, deliberately kept apart.
   */
  market: {
    inventory: {
      get(tenantId: TenantId, participant: ParticipantId, sku: string): Promise<InventoryPosition | null>;
      listFor(tenantId: TenantId, participant: ParticipantId): Promise<InventoryPosition[]>;
      /** Declare or replace a position. Admission-time, not on the trade path. */
      put(tenantId: TenantId, position: InventoryPosition): Promise<void>;
      /**
       * Compare-and-swap on `updatedAt`. Returns rows changed: 1 won the race,
       * 0 means another agent of the same seller moved the position first and
       * the caller must re-read rather than overwrite.
       */
      save(tenantId: TenantId, position: InventoryPosition, expectedUpdatedAt: number): Promise<number>;
    };
    listings: {
      count(tenantId: TenantId, participant: ParticipantId, sku: string): Promise<number>;
      record(tenantId: TenantId, participant: ParticipantId, sku: string, at: number): Promise<void>;
    };
    corrections: {
      /** Exactly once per (trade, kind). The audit entries commit with it or not at all. */
      commit(
        tenantId: TenantId,
        correction: CorrectionRecord,
        entries: NewAuditEntry[],
      ): Promise<'committed' | 'already_committed'>;
      forTrade(tenantId: TenantId, tradeId: string): Promise<CorrectionRecord[]>;
    };

    /**
     * The order book.
     *
     * `reserveQuantity` is the only way units leave an offer, and it is a
     * compare-and-swap rather than a setter for the reason `engine.ts` opens
     * with: two buyers accepting the same offer in the same millisecond must
     * not both fill.
     */
    offers: {
      get(tenantId: TenantId, id: string): Promise<Offer | null>;
      /** Insert or replace an offer wholesale. Not the quantity path — see `reserveQuantity`. */
      put(tenantId: TenantId, offer: Offer): Promise<void>;
      listFor(tenantId: TenantId, seller: ParticipantId, limit?: number): Promise<Offer[]>;
      /** Everything still takeable, optionally narrowed to one SKU. */
      listOpen(tenantId: TenantId, sku?: string, limit?: number): Promise<Offer[]>;
      /**
       * Compare-and-swap. ONE conditional UPDATE:
       *
       *   SET quantity_available = quantity_available - :quantity
       *   WHERE id = :id AND quantity_available = :expected
       *
       * Returns rows changed — 1 won the race, 0 means another buyer moved
       * first and this caller must re-read. Not a boolean: a boolean invites
       * the SELECT-then-UPDATE that this signature exists to make unwritable.
       */
      reserveQuantity(
        tenantId: TenantId,
        offerId: string,
        expected: number,
        quantity: number,
      ): Promise<number>;
      /** Give unsold units back. Unconditional — a release can never oversell. */
      releaseQuantity(tenantId: TenantId, offerId: string, quantity: number): Promise<number>;
      /** Compare-and-swap on status, so a withdrawal cannot race a fill. */
      setStatus(
        tenantId: TenantId,
        offerId: string,
        expected: Offer['status'],
        next: Offer['status'],
      ): Promise<number>;
    };

    bids: {
      get(tenantId: TenantId, id: string): Promise<Bid | null>;
      put(tenantId: TenantId, bid: Bid): Promise<void>;
      forOffer(tenantId: TenantId, offerId: string, limit?: number): Promise<Bid[]>;
      forBuyer(tenantId: TenantId, buyer: ParticipantId, limit?: number): Promise<Bid[]>;
    };

    trades: {
      get(tenantId: TenantId, id: string): Promise<Trade | null>;
      put(tenantId: TenantId, trade: Trade): Promise<void>;
      forParticipant(tenantId: TenantId, participant: ParticipantId, limit?: number): Promise<Trade[]>;
      /**
       * Compare-and-swap on status. Returns rows changed: 1 claimed the
       * settlement, 0 means somebody else already did. A trade settles exactly
       * once, and this row count is what makes that true under concurrency.
       */
      markSettled(
        tenantId: TenantId,
        id: string,
        expected: Trade['status'],
        at: number,
      ): Promise<number>;
      /**
       * Both parties' legs and both parties' audit entries, in ONE transaction.
       *
       * The legs are written as linked postings — `makePostings` is handed the
       * per-participant chain heads READ INSIDE the transaction, because a head
       * read outside it is a head that can be stale by the time it is chained
       * onto. Either everything here lands or nothing does: a settlement with
       * half its postings is a ledger that does not balance, and an audit entry
       * for a settlement that rolled back is a record of something that never
       * happened.
       */
      commitSettlement(
        tenantId: TenantId,
        record: SettlementRecord,
        trade: Trade,
        makePostings: (heads: ChainHeads) => Posting[],
        entries: NewAuditEntry[],
      ): Promise<void>;
    };

    /** Append-only. A correction is a new reversing posting, never an edit. */
    postings: {
      append(tenantId: TenantId, postings: Posting[]): Promise<void>;
      forTrade(tenantId: TenantId, tradeId: string): Promise<Posting[]>;
      forParticipant(tenantId: TenantId, participant: ParticipantId, limit?: number): Promise<Posting[]>;
      /** This participant's latest posting digest, or GENESIS if they have never posted. */
      headFor(tenantId: TenantId, participant: ParticipantId): Promise<string>;
    };

    mandates: {
      get(tenantId: TenantId, id: string): Promise<Mandate | null>;
      put(tenantId: TenantId, mandate: Mandate): Promise<void>;
      /** The newest unrevoked, unexpired-by-storage mandate for this agent, if any. */
      forAgent(tenantId: TenantId, participant: ParticipantId, agentId: string): Promise<Mandate | null>;
      listFor(tenantId: TenantId, participant: ParticipantId): Promise<Mandate[]>;
      /** Immediate and one-way. Returns rows changed; 0 means it was already revoked. */
      revoke(tenantId: TenantId, id: string, at: number): Promise<number>;
    };

    /**
     * The principal public keys a mandate's signature is checked against.
     *
     * The invariant this collection exists to hold is AT MOST ONE ACTIVE KEY
     * PER PARTICIPANT, and it is held by a partial unique index rather than by
     * these methods. Everything here is written on the assumption that the
     * database is the one saying no.
     */
    principalKeys: {
      /**
       * The key that may verify a mandate right now, or null.
       *
       * Only `active` rows are returned. A `rotated` or `revoked` key must not
       * verify anything, even though its signatures are still mathematically
       * valid — that is the entire content of revocation.
       */
      activeKeyFor(tenantId: TenantId, participant: ParticipantId): Promise<PrincipalKey | null>;
      get(tenantId: TenantId, keyId: string): Promise<PrincipalKey | null>;
      /** Every key this participant has ever had, newest first. History, not state. */
      listFor(tenantId: TenantId, participant: ParticipantId): Promise<PrincipalKey[]>;

      /**
       * Trust-on-first-registration, under an authenticated admin.
       *
       * The audit entry is NOT optional and lands in the same transaction: a
       * first key is the one write in this collection that no cryptography
       * backs, so the compensating control is that it is impossible to perform
       * it quietly. Refuses when an active key already exists — rotation is
       * the path, not re-registration.
       */
      register(
        tenantId: TenantId,
        key: PrincipalKey,
        entry: NewAuditEntry,
      ): Promise<RegistrationOutcome>;

      /**
       * Replace a participant's active key with one the OUTGOING key
       * counter-signed.
       *
       * The counter-signature is verified HERE, inside the transaction,
       * against the active row as it is at write time — not by the caller
       * beforehand. A caller-side check is a check somebody can forget, and
       * an outgoing key read before the transaction is one that can have been
       * rotated or revoked by the time the write lands.
       *
       * Old row → `rotated` with `rotated_to` set, new row → `active`, audit
       * entry appended, all in ONE transaction. A rotation that wrote half of
       * that would leave a participant with either two active keys or none.
       */
      rotate(
        tenantId: TenantId,
        args: {
          participant: ParticipantId;
          incoming: PrincipalKey;
          statement: RotationStatement;
          counterSignature: string;
        },
        entry: NewAuditEntry,
      ): Promise<RotationOutcome>;

      /**
       * Immediate and one-way. Returns rows changed; 0 means it was already
       * revoked. There is no un-revoke and no path back to `active`.
       */
      revoke(
        tenantId: TenantId,
        keyId: string,
        at: number,
        reason: string,
        entry?: NewAuditEntry,
      ): Promise<number>;
    };

    /** A participant's own ceilings. No row means no limits on record. */
    participantLimits: {
      get(tenantId: TenantId, participant: ParticipantId): Promise<ParticipantLimitRecord | null>;
      put(tenantId: TenantId, limits: ParticipantLimitRecord): Promise<void>;
    };
  };

  /**
   * Keys for applications outside the V12 estate. Not tenant-scoped on read:
   * a presented key is looked up by its public handle before any tenant is
   * known — that IS the lookup that establishes the tenant.
   */
  externalKeys: {
    save(record: ExternalKeyRecord): Promise<void>;
    get(keyId: string): Promise<ExternalKeyRecord | null>;
    listFor(tenantId: TenantId): Promise<ExternalKeyRecord[]>;
    revoke(keyId: string, at: number): Promise<number>;
  };

  /**
   * Marketing leads, and the ONLY section here that takes no `TenantId`
   * because the rows belong to no tenant at all.
   *
   * `invites` and `externalKeys` are also unscoped, but for weaker reasons: an
   * invite precedes the tenant it will create, and a key's lookup IS what
   * establishes the tenant. A waitlist signup is different in kind — it is an
   * unauthenticated stranger on a public page, and there is no tenancy in the
   * picture at any point, now or later. A `tenantId` parameter here would have
   * to be invented by the caller, and an invented scope is worse than none:
   * it suggests an isolation boundary that does not exist. The table has no
   * tenant_id column and is absent from RLS_TABLES for the same reason.
   *
   * `created` is for server-side attribution counting ONLY. The route must not
   * put it in the response body: a reply that differs for a repeat turns this
   * endpoint into a way to ask "did this person sign up?" of anybody's
   * address. See the header of `server/marketing/waitlist.ts`.
   */
  waitlist: {
    /**
     * Insert, or do nothing if `emailHash` is already present. Returns whether
     * a row was actually written.
     *
     * Idempotent in ONE statement against the UNIQUE index — not a select
     * followed by an insert. Two concurrent submissions of the same address
     * would both pass a prior read and both claim to have created the row,
     * which inflates the signup count and, worse, makes `created` a value the
     * timing of a request can change.
     */
    add(entry: WaitlistEntry): Promise<{ created: boolean }>;
  };

  /** First-run population and legacy import. Not used during normal operation. */
  bootstrap: {
    isEmpty(tenantId: TenantId): Promise<boolean>;
    seed(tenantId: TenantId, nodes: TwinNode[], assets: MarketAsset[]): Promise<void>;
    importUsers(users: UserRecord[]): Promise<void>;
    importTrades(tenantId: TenantId, trades: TradeRecord[]): Promise<void>;
  };
}
