/**
 * Shared SQL implementation of `Store`.
 *
 * The SQLite and Postgres backends differ in three ways and no more: their DDL
 * types, their placeholder syntax, and how they take a lock. Everything else —
 * every query string, every mapping, the whole audit-chain protocol — lives
 * here once. Portability is enforced by construction rather than by discipline.
 *
 * TENANCY
 * -------
 * Every scoped method takes `TenantId` first, and every scoped query carries
 * `tenant_id = ?` in its WHERE clause. There is no code path that reads a
 * scoped table without a tenant, because there is no method signature that
 * permits one. A route that forgets to scope does not leak — it fails to
 * compile.
 *
 * JSON-shaped columns are stored as TEXT in both dialects rather than
 * jsonb/JSON. It gives up in-database querying of those fields, which nothing
 * needs, and buys byte-identical round-tripping across backends, which the
 * audit hash chain does need.
 */

import crypto from 'crypto';
import type {
  AuditEntry,
  ChainVerification,
  LiquidationResult,
  NewAuditEntry,
  Store,
  TradeRecord,
  TwinNode,
  UserRecord,
  UserRole,
} from './types';
import type { Tenant, TenantId, TenantPlan } from './tenancy';
import { PLAN_DEFAULTS, asTenantId } from './tenancy';
import type { MarketAsset, AssetClass } from '../hermes';
import type { Fill, Order } from '../assets/types';
import { emptyUsage, type AiUsage, type Invite, type RedeemResult, type UsageDelta } from './beta';
import { GENESIS_HASH, hashEntry, verifyChain } from './chain';
import type {
  CorrectionRecord,
  ExternalKeyRecord,
  ParticipantLimitRecord,
  RegistrationOutcome,
  RotationOutcome,
  Scope,
} from './types';
import type { WaitlistEntry } from '../marketing/waitlist';
import type { InventoryPosition, SkuKind } from '../market/inventory';
import type {
  Bid,
  Leg,
  Offer,
  OfferStatus,
  ParticipantId,
  SettlementRecord,
  Trade,
} from '../market/types';
import { GENESIS, type ChainHeads, type Posting, type PostingKind } from '../market/provenance';
import type { Mandate } from '../market/mandate';
import {
  checkRegistration,
  checkRotation,
  type PrincipalKey,
  type PrincipalKeyStatus,
  type RotationStatement,
} from '../market/principal-keys';
import { MoneyError, assertNotFloat, type Minor } from '../constitution/money';
import type { Rationale } from '../constitution/types';
import { migrateToTenancy, type MigrationReport } from './migrate';

export type Row = Record<string, any>;

const bool = (v: unknown) => (v ? 1 : 0);
const unbool = (v: unknown) => v === 1 || v === true || v === '1' || v === 't';
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

/*
 * MONEY ACROSS THE DRIVER BOUNDARY
 * --------------------------------
 * `num` above is for counts, timestamps and sort orders. It must never touch a
 * monetary column, because it is `Number()` — and `Number('9007199254740993')`
 * is 9007199254740992. One penny, silently, for ever.
 *
 * Money is `Minor`: a bigint of integer minor units. These two functions are
 * the only sanctioned crossings.
 *
 *   minorParam  — going OUT to the driver. A bigint, which node-postgres
 *                 stringifies losslessly and better-sqlite3 binds natively to
 *                 a 64-bit integer. A `number` is REFUSED here rather than
 *                 converted: a float that got this far has already lost
 *                 whatever it lost, and rounding it is laundering the error.
 *
 *   toMinor     — coming BACK. Every monetary column is read as
 *                 `CAST(col AS TEXT)`, in both dialects, so what arrives is an
 *                 exact decimal string regardless of what the driver would
 *                 have done with a BIGINT. node-postgres hands back a string
 *                 for int8 anyway; better-sqlite3 hands back a number and
 *                 THROWS above 2^53 unless safe-integer mode is on globally,
 *                 which would turn every other integer in this file into a
 *                 bigint. Casting in the SELECT sidesteps both.
 */
const minorParam = (value: Minor, field: string): bigint => {
  assertNotFloat(value, field);
  if (typeof value !== 'bigint') {
    throw new MoneyError('Article III §3.1', `${field} must be integer minor units, not ${typeof value}.`);
  }
  return value;
};

const toMinor = (value: unknown, field: string): Minor => {
  assertNotFloat(value, field);
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  throw new MoneyError(
    'Article III §3.1',
    `${field} came back from the database as ${JSON.stringify(value)}, which is not an exact integer.`,
  );
};


export abstract class SqlStore implements Store {
  abstract readonly dialect: 'sqlite' | 'postgres';

  /** Run a query returning rows. Placeholders are always `?`. */
  protected abstract query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Run a statement for effect. */
  protected abstract exec(sql: string, params?: unknown[]): Promise<void>;
  /**
   * Like `exec`, but returns the number of rows the statement changed.
   *
   * This is what makes a compare-and-swap possible: the preconditions live in
   * the WHERE clause and the row count is the verdict. Without it, every
   * conditional update degrades into a read-then-write race.
   */
  protected abstract execCount(sql: string, params?: unknown[]): Promise<number>;
  /** Run `fn` inside a transaction that serialises audit appends. */
  protected abstract transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Statements creating the schema, in order. */
  protected abstract ddl(): string[];
  /** Statements dropping the schema, in order. */
  protected abstract dropSql(): string[];

  abstract close(): Promise<void>;

  /** Backend-specific introspection, used only by the migration. */
  protected abstract tableExists(table: string): Promise<boolean>;
  protected abstract columnsOf(table: string): Promise<string[]>;

  async init(): Promise<void> {
    // Upgrade a pre-tenancy database BEFORE creating the schema: on an existing
    // install `CREATE TABLE IF NOT EXISTS` is a no-op, so without this the
    // server boots fine and then fails on the first query.
    const report = await migrateToTenancy({
      tableExists: (t) => this.tableExists(t),
      columnsOf: (t) => this.columnsOf(t),
      exec: (sql, params) => this.exec(sql, params),
      createSchema: async () => {
        for (const statement of this.ddl()) await this.exec(statement);
      },
    });

    if (!report.ran) {
      for (const statement of this.ddl()) await this.exec(statement);
    }
  }

  /** Exposed for the migration test. */
  async lastMigration(): Promise<MigrationReport> {
    return migrateToTenancy({
      tableExists: (t) => this.tableExists(t),
      columnsOf: (t) => this.columnsOf(t),
      exec: (sql, params) => this.exec(sql, params),
      createSchema: async () => {
        for (const statement of this.ddl()) await this.exec(statement);
      },
    });
  }

  async reset(): Promise<void> {
    for (const statement of this.dropSql()) await this.exec(statement);
    await this.init();
  }

  private async one<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  // ---------------------------------------------------------------- tenants
  private toTenant = (r: Row | null): Tenant | null =>
    r
      ? {
          id: asTenantId(r.id),
          slug: r.slug,
          name: r.name,
          plan: r.plan as TenantPlan,
          status: r.status,
          seatLimit: num(r.seat_limit),
          monthlyAiCreditCents: num(r.monthly_ai_credit_cents),
          assetLedgerEnabled: unbool(r.trading_enabled),
          createdAt: r.created_at,
        }
      : null;

  tenants = {
    create: async (tenant: Tenant) => {
      await this.exec(
        `INSERT INTO tenants
           (id, slug, name, plan, status, seat_limit, monthly_ai_credit_cents, trading_enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          tenant.id,
          tenant.slug,
          tenant.name,
          tenant.plan,
          tenant.status,
          tenant.seatLimit,
          tenant.monthlyAiCreditCents,
          bool(tenant.assetLedgerEnabled),
          tenant.createdAt,
        ],
      );
      return tenant;
    },

    get: async (id: TenantId) => this.toTenant(await this.one('SELECT * FROM tenants WHERE id = ?', [id])),

    getBySlug: async (slug: string) =>
      this.toTenant(await this.one('SELECT * FROM tenants WHERE slug = ?', [slug.toLowerCase()])),

    list: async () =>
      (await this.query('SELECT * FROM tenants ORDER BY created_at')).map((r) => this.toTenant(r) as Tenant),

    setPlan: async (id: TenantId, plan: TenantPlan) => {
      const defaults = PLAN_DEFAULTS[plan];
      await this.exec(
        `UPDATE tenants SET plan = ?, seat_limit = ?, monthly_ai_credit_cents = ?, trading_enabled = ?
         WHERE id = ?`,
        [plan, defaults.seatLimit, defaults.monthlyAiCreditCents, bool(defaults.assetLedgerEnabled), id],
      );
      return this.tenants.get(id);
    },

    count: async () => num((await this.one<{ n: number }>('SELECT COUNT(*) AS n FROM tenants'))?.n),
  };

  // ------------------------------------------------------------------ users
  private toUser = (r: Row | null): UserRecord | null =>
    r
      ? {
          id: r.id,
          tenantId: asTenantId(r.tenant_id),
          email: r.email,
          name: r.name,
          passwordHash: r.password_hash,
          role: r.role as UserRole,
          createdAt: r.created_at,
        }
      : null;

  users = {
    // Global lookup by design: sign-in has an email and a password, no tenant
    // selector, so the email must resolve to exactly one account.
    findByEmail: async (email: string) =>
      this.toUser(await this.one('SELECT * FROM users WHERE email = ?', [email.trim().toLowerCase()])),

    findById: async (id: string) => this.toUser(await this.one('SELECT * FROM users WHERE id = ?', [id])),

    create: async (user: UserRecord) => {
      await this.exec(
        `INSERT INTO users (id, tenant_id, email, name, password_hash, role, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          user.id,
          user.tenantId,
          user.email.trim().toLowerCase(),
          user.name,
          user.passwordHash,
          user.role,
          user.createdAt,
        ],
      );
      return user;
    },

    countForTenant: async (tenantId: TenantId) =>
      num((await this.one<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE tenant_id = ?', [tenantId]))?.n),

    listForTenant: async (tenantId: TenantId) =>
      (await this.query('SELECT * FROM users WHERE tenant_id = ? ORDER BY created_at', [tenantId])).map(
        (r) => this.toUser(r) as UserRecord,
      ),

    count: async () => num((await this.one<{ n: number }>('SELECT COUNT(*) AS n FROM users'))?.n),
  };

  // ------------------------------------------------------------------ nodes
  private toNode = (r: Row | null): TwinNode | null =>
    r
      ? {
          id: r.id,
          name: r.name,
          type: r.type,
          node_id: r.node_id,
          parent_hub: r.parent_hub ?? undefined,
          filePath: r.file_path,
          coordinates: r.coordinates ? JSON.parse(r.coordinates) : undefined,
          connectedNodes: JSON.parse(r.connected_nodes || '[]'),
          metrics: JSON.parse(r.metrics || '{}'),
          content: r.content,
          updatedAt: r.updated_at ?? undefined,
          updatedBy: r.updated_by ?? undefined,
        }
      : null;

  nodes = {
    list: async (tenantId: TenantId) =>
      (
        await this.query('SELECT * FROM twin_nodes WHERE tenant_id = ? ORDER BY sort_order, id', [tenantId])
      ).map((r) => this.toNode(r) as TwinNode),

    get: async (tenantId: TenantId, id: string) =>
      this.toNode(await this.one('SELECT * FROM twin_nodes WHERE tenant_id = ? AND id = ?', [tenantId, id])),

    update: async (
      tenantId: TenantId,
      id: string,
      patch: { content?: string; metrics?: Record<string, unknown> },
      actor: string,
    ) => {
      const existing = await this.nodes.get(tenantId, id);
      if (!existing) return null;

      const content = patch.content ?? existing.content;
      const metrics = patch.metrics ? { ...existing.metrics, ...patch.metrics } : existing.metrics;
      const updatedAt = new Date().toISOString();

      await this.exec(
        `UPDATE twin_nodes SET content = ?, metrics = ?, updated_at = ?, updated_by = ?
         WHERE tenant_id = ? AND id = ?`,
        [content, JSON.stringify(metrics), updatedAt, actor, tenantId, id],
      );

      return { ...existing, content, metrics: metrics as TwinNode['metrics'], updatedAt, updatedBy: actor };
    },
  };

  // ----------------------------------------------------------------- assets
  private toAsset = (r: Row | null): MarketAsset | null =>
    r
      ? {
          asset_id: r.asset_id,
          name: r.name,
          asset_class: r.asset_class as AssetClass,
          acquisition_price: num(r.acquisition_price),
          current_price: num(r.current_price),
          buy_fees: num(r.buy_fees),
          sell_fees: num(r.sell_fees),
          is_guaranteed: unbool(r.is_guaranteed),
          fundamentals_intact: unbool(r.fundamentals_intact),
          quantity: num(r.quantity),
          active_offer:
            r.active_offer === null || r.active_offer === undefined ? undefined : num(r.active_offer),
          simulated: unbool(r.simulated),
        }
      : null;

  assets = {
    list: async (tenantId: TenantId) =>
      (
        await this.query('SELECT * FROM assets WHERE tenant_id = ? ORDER BY sort_order, asset_id', [tenantId])
      ).map((r) => this.toAsset(r) as MarketAsset),

    get: async (tenantId: TenantId, id: string) =>
      this.toAsset(
        await this.one('SELECT * FROM assets WHERE tenant_id = ? AND asset_id = ?', [tenantId, id]),
      ),

    /**
     * Single-statement compare-and-swap, scoped to the tenant. The
     * `quantity > 0` predicate is the double-spend guard; the `tenant_id`
     * predicate means one tenant cannot liquidate another's inventory even by
     * guessing an asset id.
     */
    liquidate: async (tenantId: TenantId, id: string): Promise<LiquidationResult | null> => {
      const before = await this.assets.get(tenantId, id);
      if (!before || before.quantity <= 0) return null;

      const rows = await this.query(
        `UPDATE assets SET quantity = 0, active_offer = NULL
         WHERE tenant_id = ? AND asset_id = ? AND quantity > 0
         RETURNING *`,
        [tenantId, id],
      );
      if (rows.length === 0) return null;

      const after = this.toAsset(rows[0]) as MarketAsset;
      return {
        asset: after,
        quantity: before.quantity,
        unitPrice: before.active_offer ?? before.current_price,
      };
    },
  };

  // ----------------------------------------------------------------- trades
  private toTrade = (r: Row): TradeRecord => ({
    id: r.id,
    asset_id: r.asset_id,
    action: r.action,
    quantity: num(r.quantity),
    unit_price: num(r.unit_price),
    realized_net_per_unit: num(r.realized_net_per_unit),
    realized_net_total: num(r.realized_net_total),
    executedBy: r.executed_by,
    executedById: r.executed_by_id,
    timestamp: r.timestamp,
    simulated: unbool(r.simulated),
  });

  trades = {
    record: async (tenantId: TenantId, trade: TradeRecord) => {
      await this.exec(
        `INSERT INTO trades
           (id, tenant_id, asset_id, action, quantity, unit_price, realized_net_per_unit,
            realized_net_total, executed_by, executed_by_id, timestamp, simulated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          trade.id,
          tenantId,
          trade.asset_id,
          trade.action,
          trade.quantity,
          trade.unit_price,
          trade.realized_net_per_unit,
          trade.realized_net_total,
          trade.executedBy,
          trade.executedById,
          trade.timestamp,
          bool(trade.simulated),
        ],
      );
      return trade;
    },

    list: async (tenantId: TenantId, limit = 100) =>
      (
        await this.query(
          'SELECT * FROM trades WHERE tenant_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?',
          [tenantId, limit],
        )
      ).map(this.toTrade),
  };

  // ------------------------------------------------------------------ audit
  private toAudit = (r: Row): AuditEntry => ({
    seq: num(r.seq),
    id: r.id,
    timestamp: r.timestamp,
    event: r.event,
    actorId: r.actor_id ?? null,
    actorName: r.actor_name ?? null,
    actorRole: r.actor_role ?? null,
    subject: r.subject ?? null,
    outcome: r.outcome,
    detail: JSON.parse(r.detail || '{}'),
    prevHash: r.prev_hash,
    hash: r.hash,
  });

  /**
   * The chain append itself, WITHOUT taking a transaction.
   *
   * Split out because a caller that is already inside `transaction()` cannot
   * open a second one: SQLite rejects a nested BEGIN, and the in-process queue
   * that serialises transactions would deadlock waiting for the outer one to
   * finish. Anything that needs to write a record and its audit entry in a
   * single atomic unit — `commitCorrection`, for one — calls this instead.
   *
   * It is private, and it stays private. An append outside a lock can fork the
   * chain, and a forked chain is indistinguishable from tampering.
   */
  private async appendAuditLocked(tenantId: TenantId, entry: NewAuditEntry): Promise<AuditEntry> {
    const last = await this.one<{ seq: number; hash: string }>(
      'SELECT seq, hash FROM audit_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT 1',
      [tenantId],
    );

    const seq = last ? num(last.seq) + 1 : 1;
    const prevHash = last ? last.hash : GENESIS_HASH;

    const base = {
      seq,
      id: `aud-${crypto.randomUUID()}`,
      timestamp: new Date().toISOString(),
      event: entry.event,
      actorId: entry.actorId,
      actorName: entry.actorName,
      actorRole: entry.actorRole,
      subject: entry.subject,
      outcome: entry.outcome,
      detail: entry.detail,
    };

    const hash = hashEntry(base, prevHash);

    await this.exec(
      `INSERT INTO audit_log
         (tenant_id, seq, id, timestamp, event, actor_id, actor_name, actor_role,
          subject, outcome, detail, prev_hash, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenantId,
        base.seq,
        base.id,
        base.timestamp,
        base.event,
        base.actorId,
        base.actorName,
        base.actorRole,
        base.subject,
        base.outcome,
        JSON.stringify(base.detail),
        prevHash,
        hash,
      ],
    );

    return { ...base, prevHash, hash };
  }

  audit = {
    /**
     * Appends inside a transaction holding an exclusive lock, because the
     * sequence number and previous hash must be read and committed without
     * another append interleaving. A gap or fork in the chain is
     * indistinguishable from tampering, so this path trades throughput for
     * correctness deliberately.
     *
     * Sequence numbers restart per tenant: each tenant owns an independently
     * verifiable chain, and a shared counter would leak other customers'
     * activity volume through the gaps in your own numbering.
     */
    append: async (tenantId: TenantId, entry: NewAuditEntry): Promise<AuditEntry> =>
      this.transaction(() => this.appendAuditLocked(tenantId, entry)),

    list: async (tenantId: TenantId, limit = 100) =>
      (
        await this.query('SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?', [
          tenantId,
          limit,
        ])
      ).map(this.toAudit),

    verify: async (tenantId: TenantId): Promise<ChainVerification> => {
      const rows = await this.query('SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY seq ASC', [
        tenantId,
      ]);
      return verifyChain(rows.map(this.toAudit));
    },

    verifyAll: async () => {
      const tenants = await this.tenants.list();
      const broken: TenantId[] = [];
      for (const tenant of tenants) {
        const result = await this.audit.verify(tenant.id);
        if (!result.ok) broken.push(tenant.id);
      }
      return { ok: broken.length === 0, tenants: tenants.length, broken };
    },
  };

  // ----------------------------------------------------------------- orders
  private toOrder = (r: Row): Order => ({
    id: r.id,
    clientOrderId: r.client_order_id,
    assetId: r.symbol,
    side: r.side,
    quantity: num(r.quantity),
    type: r.order_type,
    limitPrice: r.limit_price === null || r.limit_price === undefined ? undefined : num(r.limit_price),
    timeInForce: r.time_in_force,
    reason: r.reason,
    status: r.status,
    marketplaceOrderId: r.venue_order_id ?? null,
    filledQuantity: num(r.filled_quantity),
    averageFillPrice: num(r.average_fill_price),
    feesPaid: num(r.fees_paid),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    actorId: r.actor_id ?? null,
    actorName: r.actor_name ?? null,
    marketplace: r.venue,
    mode: r.mode,
    rejectReason: r.reject_reason ?? null,
  });

  orders = {
    /**
     * Idempotent on clientOrderId within a tenant. The intent is written here
     * BEFORE the venue is contacted, so a timeout on `place()` leaves a durable
     * record to reconcile against instead of an unanswerable question.
     */
    create: async (tenantId: TenantId, order: Order) => {
      const existing = await this.orders.get(tenantId, order.clientOrderId);
      if (existing) return { order: existing, created: false };

      await this.exec(
        `INSERT INTO orders
           (id, tenant_id, client_order_id, symbol, side, quantity, order_type, limit_price,
            time_in_force, reason, status, venue_order_id, filled_quantity,
            average_fill_price, fees_paid, created_at, updated_at, actor_id,
            actor_name, venue, mode, reject_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          order.id,
          tenantId,
          order.clientOrderId,
          order.assetId,
          order.side,
          order.quantity,
          order.type,
          order.limitPrice ?? null,
          order.timeInForce,
          order.reason,
          order.status,
          order.marketplaceOrderId,
          order.filledQuantity,
          order.averageFillPrice,
          order.feesPaid,
          order.createdAt,
          order.updatedAt,
          order.actorId,
          order.actorName,
          order.marketplace,
          order.mode,
          order.rejectReason ?? null,
        ],
      );
      return { order, created: true };
    },

    get: async (tenantId: TenantId, clientOrderId: string) => {
      const row = await this.one('SELECT * FROM orders WHERE tenant_id = ? AND client_order_id = ?', [
        tenantId,
        clientOrderId,
      ]);
      return row ? this.toOrder(row) : null;
    },

    update: async (tenantId: TenantId, clientOrderId: string, patch: Partial<Order>) => {
      const existing = await this.orders.get(tenantId, clientOrderId);
      if (!existing) return null;

      const next: Order = { ...existing, ...patch, updatedAt: new Date().toISOString() };
      await this.exec(
        `UPDATE orders SET status = ?, venue_order_id = ?, filled_quantity = ?,
           average_fill_price = ?, fees_paid = ?, updated_at = ?, reject_reason = ?
         WHERE tenant_id = ? AND client_order_id = ?`,
        [
          next.status,
          next.marketplaceOrderId,
          next.filledQuantity,
          next.averageFillPrice,
          next.feesPaid,
          next.updatedAt,
          next.rejectReason ?? null,
          tenantId,
          clientOrderId,
        ],
      );
      return next;
    },

    list: async (tenantId: TenantId, limit = 200) =>
      (
        await this.query(
          'SELECT * FROM orders WHERE tenant_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
          [tenantId, limit],
        )
      ).map(this.toOrder),

    open: async (tenantId: TenantId) =>
      (
        await this.query(
          `SELECT * FROM orders
           WHERE tenant_id = ? AND status NOT IN ('filled','cancelled','rejected','expired')
           ORDER BY created_at ASC`,
          [tenantId],
        )
      ).map(this.toOrder),
  };

  // ------------------------------------------------------------------ fills
  private toFill = (r: Row): Fill => ({
    id: r.id,
    clientOrderId: r.client_order_id,
    marketplaceFillId: r.venue_fill_id,
    assetId: r.symbol,
    side: r.side,
    quantity: num(r.quantity),
    price: num(r.price),
    fee: num(r.fee),
    timestamp: r.timestamp,
    receivedAt: r.received_at,
    sequence: r.sequence === null || r.sequence === undefined ? null : num(r.sequence),
  });

  fills = {
    /**
     * Idempotent on (tenant, marketplaceFillId). Reconciliation replays fills from a
     * cursor and the push and pull paths overlap, so the same fill WILL arrive
     * twice; counting it twice would silently double a position.
     */
    record: async (tenantId: TenantId, fill: Fill) => {
      const existing = await this.one('SELECT * FROM fills WHERE tenant_id = ? AND venue_fill_id = ?', [
        tenantId,
        fill.marketplaceFillId,
      ]);
      if (existing) return { fill: this.toFill(existing), created: false };

      await this.exec(
        `INSERT INTO fills
           (id, tenant_id, client_order_id, venue_fill_id, symbol, side, quantity, price, fee,
            timestamp, received_at, sequence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fill.id,
          tenantId,
          fill.clientOrderId,
          fill.marketplaceFillId,
          fill.assetId,
          fill.side,
          fill.quantity,
          fill.price,
          fill.fee,
          fill.timestamp,
          fill.receivedAt,
          fill.sequence,
        ],
      );
      return { fill, created: true };
    },

    forOrder: async (tenantId: TenantId, clientOrderId: string) =>
      (
        await this.query('SELECT * FROM fills WHERE tenant_id = ? AND client_order_id = ?', [
          tenantId,
          clientOrderId,
        ])
      ).map(this.toFill),

    forAsset: async (tenantId: TenantId, assetId: string) =>
      (await this.query('SELECT * FROM fills WHERE tenant_id = ? AND symbol = ?', [tenantId, assetId])).map(
        this.toFill,
      ),

    list: async (tenantId: TenantId, limit = 200) =>
      (
        await this.query(
          'SELECT * FROM fills WHERE tenant_id = ? ORDER BY sequence DESC, received_at DESC LIMIT ?',
          [tenantId, limit],
        )
      ).map(this.toFill),

    notionalSince: async (tenantId: TenantId, isoTimestamp: string) => {
      const row = await this.one<{ total: number }>(
        `SELECT COALESCE(SUM(price * quantity), 0) AS total FROM fills
         WHERE tenant_id = ? AND received_at >= ?`,
        [tenantId, isoTimestamp],
      );
      return num(row?.total);
    },
  };


  // ---------------------------------------------------------------- invites
  private toInvite = (r: Row): Invite => ({
    id: r.id,
    codeHash: r.code_hash,
    label: r.label ?? null,
    createdAt: r.created_at,
    createdBy: r.created_by ?? null,
    maxUses: Number(r.max_uses),
    uses: Number(r.uses),
    expiresAt: r.expires_at ?? null,
    revokedAt: r.revoked_at ?? null,
    lastUsedAt: r.last_used_at ?? null,
    lastUsedBy: r.last_used_by ?? null,
  });

  invites = {
    create: async (invite: Invite) => {
      await this.exec(
        `INSERT INTO invites
           (id, code_hash, label, created_at, created_by, max_uses, uses, expires_at, revoked_at,
            last_used_at, last_used_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          invite.id,
          invite.codeHash,
          invite.label,
          invite.createdAt,
          invite.createdBy,
          invite.maxUses,
          invite.uses,
          invite.expiresAt,
          invite.revokedAt,
          invite.lastUsedAt,
          invite.lastUsedBy,
        ],
      );
      return invite;
    },

    /**
     * Compare-and-swap redemption.
     *
     * Every precondition lives in the WHERE clause, so the database decides in
     * one statement whether this redemption is the one that wins. Two people
     * pasting the same single-use code at the same instant produce exactly one
     * success — a read-then-write would produce two.
     *
     * The failure reason is derived afterwards, from a plain read, purely to
     * give the operator a useful audit entry. It is never the authority.
     */
    redeem: async (codeHash: string, email: string): Promise<RedeemResult> => {
      const now = new Date().toISOString();

      const changed = await this.execCount(
        `UPDATE invites
            SET uses = uses + 1, last_used_at = ?, last_used_by = ?
          WHERE code_hash = ?
            AND revoked_at IS NULL
            AND uses < max_uses
            AND (expires_at IS NULL OR expires_at > ?)`,
        [now, email, codeHash, now],
      );

      if (changed > 0) {
        const row = await this.one('SELECT * FROM invites WHERE code_hash = ?', [codeHash]);
        return { ok: true, invite: this.toInvite(row!) };
      }

      const row = await this.one('SELECT * FROM invites WHERE code_hash = ?', [codeHash]);
      if (!row) return { ok: false, reason: 'unknown_code' };

      const invite = this.toInvite(row);
      if (invite.revokedAt) return { ok: false, reason: 'revoked' };
      if (invite.expiresAt && invite.expiresAt <= now) return { ok: false, reason: 'expired' };
      return { ok: false, reason: 'exhausted' };
    },

    list: async (limit = 200) =>
      (await this.query('SELECT * FROM invites ORDER BY created_at DESC LIMIT ?', [limit])).map(
        this.toInvite,
      ),

    revoke: async (id: string) => {
      await this.exec('UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [
        new Date().toISOString(),
        id,
      ]);
      const row = await this.one('SELECT * FROM invites WHERE id = ?', [id]);
      return row ? this.toInvite(row) : null;
    },

    countRedeemable: async () => {
      const now = new Date().toISOString();
      const row = await this.one<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM invites
          WHERE revoked_at IS NULL AND uses < max_uses AND (expires_at IS NULL OR expires_at > ?)`,
        [now],
      );
      return Number(row?.n ?? 0);
    },
  };

  // ------------------------------------------------------------------ usage
  private toUsage = (r: Row): AiUsage => ({
    tenantId: r.tenant_id,
    period: r.period,
    requests: Number(r.requests),
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    costCents: num(r.cost_cents),
    updatedAt: r.updated_at,
  });

  usage = {
    get: async (tenantId: TenantId, period: string) => {
      const row = await this.one('SELECT * FROM ai_usage WHERE tenant_id = ? AND period = ?', [
        tenantId,
        period,
      ]);
      return row ? this.toUsage(row) : emptyUsage(tenantId, period);
    },

    /**
     * Additive upsert, in ONE statement.
     *
     * This was originally UPDATE-then-INSERT-if-nothing-changed, and the
     * concurrency test found the hole immediately: on the first call of a new
     * month, twenty simultaneous requests all see zero rows updated, all
     * attempt the INSERT, and nineteen die on the primary key. The tenant's
     * first minute of every month would have thrown.
     *
     * `ON CONFLICT ... DO UPDATE` closes it — the database resolves the race,
     * and the addition happens inside the same statement so no write is lost.
     * Both backends support this form.
     */
    record: async (tenantId: TenantId, period: string, delta: UsageDelta) => {
      const now = new Date().toISOString();
      const d = {
        requests: delta.requests ?? 0,
        inputTokens: delta.inputTokens ?? 0,
        outputTokens: delta.outputTokens ?? 0,
        costCents: delta.costCents ?? 0,
      };

      await this.exec(
        `INSERT INTO ai_usage
           (tenant_id, period, requests, input_tokens, output_tokens, cost_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, period) DO UPDATE SET
           requests      = ai_usage.requests + excluded.requests,
           input_tokens  = ai_usage.input_tokens + excluded.input_tokens,
           output_tokens = ai_usage.output_tokens + excluded.output_tokens,
           cost_cents    = ai_usage.cost_cents + excluded.cost_cents,
           updated_at    = excluded.updated_at`,
        [tenantId, period, d.requests, d.inputTokens, d.outputTokens, d.costCents, now],
      );

      return this.usage.get(tenantId, period);
    },

    list: async (period: string) =>
      (await this.query('SELECT * FROM ai_usage WHERE period = ? ORDER BY cost_cents DESC', [period])).map(
        this.toUsage,
      ),
  };

  // ------------------------------------------------------------------- meta
  meta = {
    get: async (tenantId: TenantId, key: string) => {
      const row = await this.one<{ value: string }>(
        'SELECT value FROM meta WHERE tenant_id = ? AND key = ?',
        [tenantId, key],
      );
      return row ? row.value : null;
    },
    set: async (tenantId: TenantId, key: string, value: string) => {
      const existing = await this.meta.get(tenantId, key);
      if (existing === null) {
        await this.exec('INSERT INTO meta (tenant_id, key, value) VALUES (?, ?, ?)', [tenantId, key, value]);
      } else {
        await this.exec('UPDATE meta SET value = ? WHERE tenant_id = ? AND key = ?', [value, tenantId, key]);
      }
    },
  };

  // -------------------------------------------------------------- bootstrap
  bootstrap = {
    isEmpty: async (tenantId: TenantId) =>
      num(
        (
          await this.one<{ n: number }>('SELECT COUNT(*) AS n FROM twin_nodes WHERE tenant_id = ?', [
            tenantId,
          ])
        )?.n,
      ) === 0,

    seed: async (tenantId: TenantId, nodes: TwinNode[], assets: MarketAsset[]) => {
      for (const [i, n] of nodes.entries()) {
        await this.exec(
          `INSERT INTO twin_nodes
             (id, tenant_id, name, type, node_id, parent_hub, file_path, coordinates,
              connected_nodes, metrics, content, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            n.id,
            tenantId,
            n.name,
            n.type,
            n.node_id,
            n.parent_hub ?? null,
            n.filePath,
            n.coordinates ? JSON.stringify(n.coordinates) : null,
            JSON.stringify(n.connectedNodes ?? []),
            JSON.stringify(n.metrics ?? {}),
            n.content,
            i,
          ],
        );
      }

      for (const [i, a] of assets.entries()) {
        await this.exec(
          `INSERT INTO assets
             (asset_id, tenant_id, name, asset_class, acquisition_price, current_price, buy_fees,
              sell_fees, is_guaranteed, fundamentals_intact, quantity, active_offer,
              simulated, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            a.asset_id,
            tenantId,
            a.name,
            a.asset_class,
            a.acquisition_price,
            a.current_price,
            a.buy_fees,
            a.sell_fees,
            bool(a.is_guaranteed),
            bool(a.fundamentals_intact),
            a.quantity,
            a.active_offer ?? null,
            bool(a.simulated ?? true),
            i,
          ],
        );
      }
    },

    importUsers: async (users: UserRecord[]) => {
      for (const u of users) {
        if (await this.users.findByEmail(u.email)) continue;
        await this.users.create(u);
      }
    },

    importTrades: async (tenantId: TenantId, trades: TradeRecord[]) => {
      for (const t of trades) await this.trades.record(tenantId, t);
    },
  };

  // -------------------------------------------------------------- market
  /**
   * Inventory, listings and corrections.
   *
   * Everything here exists because the pure functions in `server/market` decide
   * correctly and then need somewhere to land atomically. A perfect decision
   * written non-atomically is not a control — it is a race with good manners.
   */
  private toPosition = (r: Row): InventoryPosition => ({
    participant: String(r.participant) as ParticipantId,
    sku: String(r.sku),
    kind: String(r.kind) as SkuKind,
    onHand: num(r.on_hand),
    committed: num(r.committed),
    delivered: num(r.delivered),
    periodStart: r.period_start === null || r.period_start === undefined ? null : num(r.period_start),
    periodEnd: r.period_end === null || r.period_end === undefined ? null : num(r.period_end),
    issuanceCap: r.issuance_cap === null || r.issuance_cap === undefined ? null : num(r.issuance_cap),
    issued: num(r.issued),
    updatedAt: num(r.updated_at),
  });

  /** Legs carry `bigint` amounts, which JSON refuses. Decimal strings round-trip exactly. */
  private static legsToJson = (legs: Leg[]): string =>
    JSON.stringify(legs.map((l) => ({ ...l, amount: l.amount.toString() })));

  private static legsFromJson = (raw: string): Leg[] =>
    (JSON.parse(raw) as { participant: string; account: string; amount: string; memo: string }[]).map((l) => ({
      participant: l.participant as ParticipantId,
      account: l.account,
      amount: BigInt(l.amount),
      memo: l.memo,
    }));

  /*
   * ------------------------------------------------------------------ the
   * trade layer's column lists.
   *
   * Written out rather than `SELECT *` for one reason: every monetary column
   * is CAST to text here. `SELECT *` would hand better-sqlite3 a raw 64-bit
   * integer, which it refuses to return at all once the value passes 2^53 —
   * and a market that cannot read back a large settlement is worse than one
   * that reads it back wrong, because it fails on the trades that matter most.
   */
  private static readonly OFFER_COLUMNS =
    `id, seller, sku, title, category, unit, CAST(unit_price AS TEXT) AS unit_price,
     quantity_available, minimum_quantity, status, posted_at, expires_at, rationale`;

  private static readonly BID_COLUMNS =
    `id, offer_id, buyer, quantity, CAST(unit_price AS TEXT) AS unit_price,
     placed_at, expires_at, rationale`;

  private static readonly TRADE_COLUMNS =
    `id, offer_id, bid_id, seller, buyer, sku, title, category, unit, quantity,
     CAST(unit_price AS TEXT) AS unit_price,
     CAST(gross_amount AS TEXT) AS gross_amount,
     CAST(fee_amount AS TEXT) AS fee_amount,
     status, authorisation_serial, proposed_at, settled_at, settlement_digest`;

  private static readonly POSTING_COLUMNS =
    `seq, id, kind, participant, account, CAST(amount AS TEXT) AS amount, memo, occurred_at,
     trade_id, offer_id, bid_id, settlement_digest, authorisation_serial,
     rationale_digest, counterparty, previous_digest, digest`;

  private static readonly PRINCIPAL_KEY_COLUMNS =
    `key_id, participant, public_key, status, registered_at, registered_by,
     rotated_to, revoked_at, revocation_reason`;

  private static readonly PARTICIPANT_LIMIT_COLUMNS =
    `participant,
     CAST(max_order_notional AS TEXT) AS max_order_notional,
     CAST(max_daily_notional AS TEXT) AS max_daily_notional,
     margin_floor_basis_points, updated_at`;

  private static readonly MANDATE_COLUMNS =
    `id, participant, agent_id, granted_by_id, granted_by_name,
     CAST(max_per_trade AS TEXT) AS max_per_trade,
     CAST(max_per_day AS TEXT) AS max_per_day,
     skus, counterparties, sides, granted_at, expires_at, revoked_at, signature`;

  private toOffer = (r: Row): Offer => ({
    id: String(r.id),
    seller: String(r.seller) as ParticipantId,
    listing: {
      sku: String(r.sku),
      title: String(r.title),
      category: String(r.category),
      unit: String(r.unit),
    },
    unitPrice: toMinor(r.unit_price, 'market_offers.unit_price'),
    quantityAvailable: num(r.quantity_available),
    minimumQuantity: num(r.minimum_quantity),
    status: String(r.status) as OfferStatus,
    postedAt: num(r.posted_at),
    expiresAt: r.expires_at === null || r.expires_at === undefined ? null : num(r.expires_at),
    rationale: JSON.parse(String(r.rationale)) as Rationale,
  });

  private toBid = (r: Row): Bid => ({
    id: String(r.id),
    offerId: String(r.offer_id),
    buyer: String(r.buyer) as ParticipantId,
    quantity: num(r.quantity),
    unitPrice: toMinor(r.unit_price, 'market_bids.unit_price'),
    placedAt: num(r.placed_at),
    expiresAt: num(r.expires_at),
    rationale: JSON.parse(String(r.rationale)) as Rationale,
  });

  private toMarketTrade = (r: Row): Trade => ({
    id: String(r.id),
    offerId: String(r.offer_id),
    bidId: String(r.bid_id),
    seller: String(r.seller) as ParticipantId,
    buyer: String(r.buyer) as ParticipantId,
    listing: {
      sku: String(r.sku),
      title: String(r.title),
      category: String(r.category),
      unit: String(r.unit),
    },
    quantity: num(r.quantity),
    unitPrice: toMinor(r.unit_price, 'market_trades.unit_price'),
    grossAmount: toMinor(r.gross_amount, 'market_trades.gross_amount'),
    feeAmount: toMinor(r.fee_amount, 'market_trades.fee_amount'),
    status: String(r.status) as Trade['status'],
    authorisationSerial: r.authorisation_serial === null || r.authorisation_serial === undefined
      ? null
      : String(r.authorisation_serial),
    proposedAt: num(r.proposed_at),
    settledAt: r.settled_at === null || r.settled_at === undefined ? null : num(r.settled_at),
  });

  private toPosting = (r: Row): Posting => ({
    id: String(r.id),
    kind: String(r.kind) as PostingKind,
    participant: String(r.participant) as ParticipantId,
    account: String(r.account),
    amount: toMinor(r.amount, 'market_postings.amount'),
    memo: String(r.memo),
    at: num(r.occurred_at),
    provenance: {
      tradeId: String(r.trade_id),
      offerId: String(r.offer_id),
      bidId: String(r.bid_id),
      settlementDigest: String(r.settlement_digest),
      authorisationSerial: String(r.authorisation_serial),
      rationaleDigest: String(r.rationale_digest),
      counterparty: String(r.counterparty) as ParticipantId,
    },
    previousDigest: String(r.previous_digest),
    digest: String(r.digest),
  });

  private toMandate = (r: Row): Mandate => ({
    id: String(r.id),
    participant: String(r.participant) as ParticipantId,
    agentId: String(r.agent_id),
    grantedBy: { id: String(r.granted_by_id), name: String(r.granted_by_name) },
    maxPerTrade: toMinor(r.max_per_trade, 'market_mandates.max_per_trade'),
    maxPerDay: toMinor(r.max_per_day, 'market_mandates.max_per_day'),
    skus: JSON.parse(String(r.skus)) as string[],
    counterparties: JSON.parse(String(r.counterparties)) as ParticipantId[],
    sides: JSON.parse(String(r.sides)) as ('buy' | 'sell')[],
    grantedAt: num(r.granted_at),
    expiresAt: num(r.expires_at),
    revokedAt: r.revoked_at === null || r.revoked_at === undefined ? null : num(r.revoked_at),
    signature: String(r.signature),
  });

  private toPrincipalKey = (r: Row): PrincipalKey => ({
    keyId: String(r.key_id),
    participant: String(r.participant) as ParticipantId,
    publicKey: String(r.public_key),
    status: String(r.status) as PrincipalKeyStatus,
    registeredAt: num(r.registered_at),
    registeredBy: String(r.registered_by),
    rotatedTo: r.rotated_to === null || r.rotated_to === undefined ? null : String(r.rotated_to),
    revokedAt: r.revoked_at === null || r.revoked_at === undefined ? null : num(r.revoked_at),
    revocationReason:
      r.revocation_reason === null || r.revocation_reason === undefined ? null : String(r.revocation_reason),
  });

  private toParticipantLimits = (r: Row): ParticipantLimitRecord => ({
    participant: String(r.participant) as ParticipantId,
    maxOrderNotional: toMinor(r.max_order_notional, 'market_participant_limits.max_order_notional'),
    maxDailyNotional: toMinor(r.max_daily_notional, 'market_participant_limits.max_daily_notional'),
    marginFloorBasisPoints: num(r.margin_floor_basis_points),
    updatedAt: num(r.updated_at),
  });

  /**
   * Insert a principal key row WITHOUT taking a transaction.
   *
   * Private for the same reason `insertPostingsLocked` is: both callers are
   * already inside `transaction()`, and a key write that happens outside one
   * is a write that can land without the audit entry that explains it.
   */
  private async insertPrincipalKeyLocked(tenantId: TenantId, key: PrincipalKey): Promise<void> {
    await this.exec(
      `INSERT INTO market_principal_keys
         (tenant_id, key_id, participant, public_key, status,
          registered_at, registered_by, rotated_to, revoked_at, revocation_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenantId, key.keyId, key.participant, key.publicKey, key.status,
        key.registeredAt, key.registeredBy, key.rotatedTo, key.revokedAt, key.revocationReason,
      ],
    );
  }

  /** The active key row, read with whatever lock the surrounding scope holds. */
  private async activePrincipalKey(
    tenantId: TenantId,
    participant: ParticipantId,
  ): Promise<PrincipalKey | null> {
    const row = await this.one(
      `SELECT ${SqlStore.PRINCIPAL_KEY_COLUMNS} FROM market_principal_keys
        WHERE tenant_id = ? AND participant = ? AND status = 'active'`,
      [tenantId, participant],
    );
    return row ? this.toPrincipalKey(row) : null;
  }

  /** A participant's latest posting digest, or GENESIS if they have never posted. */
  private async postingHead(tenantId: TenantId, participant: ParticipantId): Promise<string> {
    const row = await this.one<{ digest: string }>(
      'SELECT digest FROM market_postings WHERE tenant_id = ? AND participant = ? ORDER BY seq DESC LIMIT 1',
      [tenantId, participant],
    );
    return row ? String(row.digest) : GENESIS;
  }

  /**
   * Insert postings WITHOUT taking a transaction, numbering them from the
   * tenant's current high-water mark.
   *
   * Private and it stays private, for the same reason `appendAuditLocked` is:
   * two callers reading `MAX(seq)` outside a lock would both compute the same
   * next value, and the loser of the primary key collision takes a settlement
   * down with it. Every caller here is already inside `transaction()`.
   */
  private async insertPostingsLocked(tenantId: TenantId, postings: Posting[]): Promise<void> {
    if (postings.length === 0) return;

    const high = await this.one<{ seq: number | string | null }>(
      'SELECT MAX(seq) AS seq FROM market_postings WHERE tenant_id = ?',
      [tenantId],
    );
    let seq = num(high?.seq);

    for (const p of postings) {
      seq += 1;
      await this.exec(
        `INSERT INTO market_postings
           (tenant_id, seq, id, kind, participant, account, amount, memo, occurred_at,
            trade_id, offer_id, bid_id, settlement_digest, authorisation_serial,
            rationale_digest, counterparty, previous_digest, digest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          tenantId, seq, p.id, p.kind, p.participant, p.account,
          minorParam(p.amount, `posting ${p.id}.amount`), p.memo, p.at,
          p.provenance.tradeId, p.provenance.offerId, p.provenance.bidId,
          p.provenance.settlementDigest, p.provenance.authorisationSerial,
          p.provenance.rationaleDigest, p.provenance.counterparty,
          p.previousDigest, p.digest,
        ],
      );
    }
  }

  market = {
    inventory: {
      get: async (tenantId: TenantId, participant: ParticipantId, sku: string): Promise<InventoryPosition | null> => {
        const row = await this.one(
          'SELECT * FROM market_inventory WHERE tenant_id = ? AND participant = ? AND sku = ?',
          [tenantId, participant, sku],
        );
        return row ? this.toPosition(row) : null;
      },

      listFor: async (tenantId: TenantId, participant: ParticipantId): Promise<InventoryPosition[]> =>
        (
          await this.query('SELECT * FROM market_inventory WHERE tenant_id = ? AND participant = ? ORDER BY sku', [
            tenantId,
            participant,
          ])
        ).map(this.toPosition),

      /** Declare or replace a position outright. Used at admission, not on the trade path. */
      put: async (tenantId: TenantId, position: InventoryPosition): Promise<void> => {
        await this.exec(
          `INSERT INTO market_inventory
             (tenant_id, participant, sku, kind, on_hand, committed, delivered,
              period_start, period_end, issuance_cap, issued, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, participant, sku) DO UPDATE SET
             kind = excluded.kind, on_hand = excluded.on_hand, committed = excluded.committed,
             delivered = excluded.delivered, period_start = excluded.period_start,
             period_end = excluded.period_end, issuance_cap = excluded.issuance_cap,
             issued = excluded.issued, updated_at = excluded.updated_at`,
          [
            tenantId, position.participant, position.sku, position.kind,
            position.onHand, position.committed, position.delivered,
            position.periodStart, position.periodEnd, position.issuanceCap,
            position.issued, position.updatedAt,
          ],
        );
      },

      /**
       * Compare-and-swap on `updated_at`.
       *
       * THIS IS THE CONTROL. `commit()` in inventory.ts decides that 30 of 100
       * units may be reserved; between that decision and this write, the
       * seller's other agent may have reserved 80. Writing unconditionally would
       * overwrite their reservation and oversell the seller — the exact failure
       * the whole module exists to prevent, reintroduced at the last step.
       *
       * Returns rows changed: 1 won, 0 means re-read and decide again.
       */
      save: async (tenantId: TenantId, position: InventoryPosition, expectedUpdatedAt: number): Promise<number> =>
        this.execCount(
          `UPDATE market_inventory
              SET kind = ?, on_hand = ?, committed = ?, delivered = ?,
                  period_start = ?, period_end = ?, issuance_cap = ?, issued = ?, updated_at = ?
            WHERE tenant_id = ? AND participant = ? AND sku = ? AND updated_at = ?`,
          [
            position.kind, position.onHand, position.committed, position.delivered,
            position.periodStart, position.periodEnd, position.issuanceCap, position.issued,
            position.updatedAt,
            tenantId, position.participant, position.sku, expectedUpdatedAt,
          ],
        ),
    },

    listings: {
      /** How many times this participant has listed this SKU. Feeds `requireAccounting`. */
      count: async (tenantId: TenantId, participant: ParticipantId, sku: string): Promise<number> =>
        num(
          (
            await this.one<{ listings: number }>(
              'SELECT listings FROM market_listings WHERE tenant_id = ? AND participant = ? AND sku = ?',
              [tenantId, participant, sku],
            )
          )?.listings,
        ),

      /** Additive upsert, never a read-modify-write: two concurrent listings both count. */
      record: async (tenantId: TenantId, participant: ParticipantId, sku: string, at: number): Promise<void> => {
        await this.exec(
          `INSERT INTO market_listings (tenant_id, participant, sku, listings, first_at, last_at)
           VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT (tenant_id, participant, sku) DO UPDATE SET
             listings = market_listings.listings + 1,
             last_at  = excluded.last_at`,
          [tenantId, participant, sku, at, at],
        );
      },
    },

    corrections: {
      /**
       * Write a refund or an escrow release AND its audit entries in one
       * transaction, exactly once.
       *
       * `disputes.ts` produces the postings; nothing committed them, which meant
       * a refund existed as a correct calculation and never as money. This is
       * that gap closed.
       *
       * Idempotency is structural twice over: the select inside the transaction
       * catches the ordinary retry, and UNIQUE (tenant_id, trade_id, kind)
       * catches anything that reaches the insert by another route. Paying a
       * buyer their refund twice is not a rounding error.
       */
      commit: async (
        tenantId: TenantId,
        correction: CorrectionRecord,
        entries: NewAuditEntry[],
      ): Promise<'committed' | 'already_committed'> =>
        this.transaction(async () => {
          const existing = await this.one(
            'SELECT id FROM market_corrections WHERE tenant_id = ? AND trade_id = ? AND kind = ?',
            [tenantId, correction.tradeId, correction.kind],
          );
          if (existing) return 'already_committed' as const;

          await this.exec(
            `INSERT INTO market_corrections
               (tenant_id, id, trade_id, kind, legs, digest, reason, decided_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              tenantId, correction.id, correction.tradeId, correction.kind,
              SqlStore.legsToJson(correction.legs), correction.digest,
              correction.reason, correction.decidedBy, correction.createdAt,
            ],
          );

          // Inside the same transaction, so a correction cannot exist without
          // its audit trail and an audit entry cannot claim a correction that
          // rolled back.
          for (const entry of entries) await this.appendAuditLocked(tenantId, entry);

          return 'committed' as const;
        }),

      forTrade: async (tenantId: TenantId, tradeId: string): Promise<CorrectionRecord[]> =>
        (
          await this.query(
            'SELECT * FROM market_corrections WHERE tenant_id = ? AND trade_id = ? ORDER BY created_at ASC',
            [tenantId, tradeId],
          )
        ).map((r) => ({
          id: String(r.id),
          tradeId: String(r.trade_id),
          kind: String(r.kind) as CorrectionRecord['kind'],
          legs: SqlStore.legsFromJson(String(r.legs)),
          digest: String(r.digest),
          reason: String(r.reason),
          decidedBy: String(r.decided_by),
          createdAt: num(r.created_at),
        })),
    },

    // ------------------------------------------------------------- offers
    offers: {
      get: async (tenantId: TenantId, id: string): Promise<Offer | null> => {
        const row = await this.one(
          `SELECT ${SqlStore.OFFER_COLUMNS} FROM market_offers WHERE tenant_id = ? AND id = ?`,
          [tenantId, id],
        );
        return row ? this.toOffer(row) : null;
      },

      put: async (tenantId: TenantId, offer: Offer): Promise<void> => {
        await this.exec(
          `INSERT INTO market_offers
             (tenant_id, id, seller, sku, title, category, unit, unit_price,
              quantity_available, minimum_quantity, status, posted_at, expires_at, rationale)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             seller = excluded.seller, sku = excluded.sku, title = excluded.title,
             category = excluded.category, unit = excluded.unit,
             unit_price = excluded.unit_price,
             quantity_available = excluded.quantity_available,
             minimum_quantity = excluded.minimum_quantity,
             status = excluded.status, posted_at = excluded.posted_at,
             expires_at = excluded.expires_at, rationale = excluded.rationale`,
          [
            tenantId, offer.id, offer.seller, offer.listing.sku, offer.listing.title,
            offer.listing.category, offer.listing.unit,
            minorParam(offer.unitPrice, `offer ${offer.id}.unitPrice`),
            SqlStore.requireCount(offer.quantityAvailable, `offer ${offer.id}.quantityAvailable`),
            SqlStore.requireCount(offer.minimumQuantity, `offer ${offer.id}.minimumQuantity`),
            offer.status, offer.postedAt, offer.expiresAt,
            JSON.stringify(offer.rationale),
          ],
        );
      },

      listFor: async (tenantId: TenantId, seller: ParticipantId, limit = 200): Promise<Offer[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.OFFER_COLUMNS} FROM market_offers
              WHERE tenant_id = ? AND seller = ?
              ORDER BY posted_at DESC, id DESC LIMIT ?`,
            [tenantId, seller, limit],
          )
        ).map(this.toOffer),

      listOpen: async (tenantId: TenantId, sku?: string, limit = 200): Promise<Offer[]> =>
        (
          await this.query(
            sku === undefined
              ? `SELECT ${SqlStore.OFFER_COLUMNS} FROM market_offers
                  WHERE tenant_id = ? AND status IN ('open','partially_taken')
                  ORDER BY posted_at DESC, id DESC LIMIT ?`
              : `SELECT ${SqlStore.OFFER_COLUMNS} FROM market_offers
                  WHERE tenant_id = ? AND sku = ? AND status IN ('open','partially_taken')
                  ORDER BY posted_at DESC, id DESC LIMIT ?`,
            sku === undefined ? [tenantId, limit] : [tenantId, sku, limit],
          )
        ).map(this.toOffer),

      /**
       * THE COMPARE-AND-SWAP. One statement, and the row count is the verdict.
       *
       * `quantity_available = ?` is the whole control: it says "reduce from 40
       * to 15 only if it is STILL 40". Drop that predicate and two buyers
       * accepting the same offer in the same millisecond both succeed, and the
       * seller discovers they owe capacity they do not have. Replace the row
       * count with a boolean and the caller can no longer tell "I won" from
       * "something changed", which is the same bug wearing a nicer type.
       *
       * The second predicate — `quantity_available >= ?` — is not redundant
       * with the CHECK constraint. It turns an impossible oversell into a lost
       * race (0 rows, re-read and decide again) rather than a thrown
       * constraint violation the caller has to unpick. The CHECK stays as the
       * backstop for any path that is not this one.
       */
      reserveQuantity: async (
        tenantId: TenantId,
        offerId: string,
        expected: number,
        quantity: number,
      ): Promise<number> => {
        SqlStore.requireCount(expected, 'reserveQuantity.expected');
        if (!Number.isInteger(quantity) || quantity <= 0) {
          throw new Error(`reserveQuantity.quantity must be a positive integer, got ${quantity}.`);
        }
        return this.execCount(
          `UPDATE market_offers
              SET quantity_available = quantity_available - ?
            WHERE tenant_id = ? AND id = ?
              AND quantity_available = ?
              AND quantity_available >= ?`,
          [quantity, tenantId, offerId, expected, quantity],
        );
      },

      /** Giving units back can never oversell, so it needs no precondition. */
      releaseQuantity: async (tenantId: TenantId, offerId: string, quantity: number): Promise<number> => {
        SqlStore.requireCount(quantity, 'releaseQuantity.quantity');
        return this.execCount(
          `UPDATE market_offers SET quantity_available = quantity_available + ?
            WHERE tenant_id = ? AND id = ?`,
          [quantity, tenantId, offerId],
        );
      },

      setStatus: async (
        tenantId: TenantId,
        offerId: string,
        expected: OfferStatus,
        next: OfferStatus,
      ): Promise<number> =>
        this.execCount(
          'UPDATE market_offers SET status = ? WHERE tenant_id = ? AND id = ? AND status = ?',
          [next, tenantId, offerId, expected],
        ),
    },

    // --------------------------------------------------------------- bids
    bids: {
      get: async (tenantId: TenantId, id: string): Promise<Bid | null> => {
        const row = await this.one(
          `SELECT ${SqlStore.BID_COLUMNS} FROM market_bids WHERE tenant_id = ? AND id = ?`,
          [tenantId, id],
        );
        return row ? this.toBid(row) : null;
      },

      put: async (tenantId: TenantId, bid: Bid): Promise<void> => {
        await this.exec(
          `INSERT INTO market_bids
             (tenant_id, id, offer_id, buyer, quantity, unit_price, placed_at, expires_at, rationale)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             offer_id = excluded.offer_id, buyer = excluded.buyer,
             quantity = excluded.quantity, unit_price = excluded.unit_price,
             placed_at = excluded.placed_at, expires_at = excluded.expires_at,
             rationale = excluded.rationale`,
          [
            tenantId, bid.id, bid.offerId, bid.buyer,
            SqlStore.requireCount(bid.quantity, `bid ${bid.id}.quantity`),
            minorParam(bid.unitPrice, `bid ${bid.id}.unitPrice`),
            bid.placedAt, bid.expiresAt, JSON.stringify(bid.rationale),
          ],
        );
      },

      forOffer: async (tenantId: TenantId, offerId: string, limit = 200): Promise<Bid[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.BID_COLUMNS} FROM market_bids
              WHERE tenant_id = ? AND offer_id = ? ORDER BY placed_at ASC, id ASC LIMIT ?`,
            [tenantId, offerId, limit],
          )
        ).map(this.toBid),

      forBuyer: async (tenantId: TenantId, buyer: ParticipantId, limit = 200): Promise<Bid[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.BID_COLUMNS} FROM market_bids
              WHERE tenant_id = ? AND buyer = ? ORDER BY placed_at DESC, id DESC LIMIT ?`,
            [tenantId, buyer, limit],
          )
        ).map(this.toBid),
    },

    // ------------------------------------------------------------- trades
    trades: {
      get: async (tenantId: TenantId, id: string): Promise<Trade | null> => {
        const row = await this.one(
          `SELECT ${SqlStore.TRADE_COLUMNS} FROM market_trades WHERE tenant_id = ? AND id = ?`,
          [tenantId, id],
        );
        return row ? this.toMarketTrade(row) : null;
      },

      put: async (tenantId: TenantId, trade: Trade): Promise<void> => {
        await this.exec(
          `INSERT INTO market_trades
             (tenant_id, id, offer_id, bid_id, seller, buyer, sku, title, category, unit,
              quantity, unit_price, gross_amount, fee_amount, status,
              authorisation_serial, proposed_at, settled_at, settlement_digest)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             offer_id = excluded.offer_id, bid_id = excluded.bid_id,
             seller = excluded.seller, buyer = excluded.buyer,
             sku = excluded.sku, title = excluded.title, category = excluded.category,
             unit = excluded.unit, quantity = excluded.quantity,
             unit_price = excluded.unit_price, gross_amount = excluded.gross_amount,
             fee_amount = excluded.fee_amount, status = excluded.status,
             authorisation_serial = excluded.authorisation_serial,
             proposed_at = excluded.proposed_at, settled_at = excluded.settled_at`,
          [
            tenantId, trade.id, trade.offerId, trade.bidId, trade.seller, trade.buyer,
            trade.listing.sku, trade.listing.title, trade.listing.category, trade.listing.unit,
            SqlStore.requireCount(trade.quantity, `trade ${trade.id}.quantity`),
            minorParam(trade.unitPrice, `trade ${trade.id}.unitPrice`),
            minorParam(trade.grossAmount, `trade ${trade.id}.grossAmount`),
            minorParam(trade.feeAmount, `trade ${trade.id}.feeAmount`),
            trade.status, trade.authorisationSerial, trade.proposedAt, trade.settledAt,
          ],
        );
      },

      forParticipant: async (
        tenantId: TenantId,
        participant: ParticipantId,
        limit = 200,
      ): Promise<Trade[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.TRADE_COLUMNS} FROM market_trades
              WHERE tenant_id = ? AND (seller = ? OR buyer = ?)
              ORDER BY proposed_at DESC, id DESC LIMIT ?`,
            [tenantId, participant, participant, limit],
          )
        ).map(this.toMarketTrade),

      /**
       * Compare-and-swap on status. A trade settles EXACTLY once.
       *
       * Two callers reaching `settleTrade` at the same moment both compute a
       * valid settlement record — the arithmetic is pure and deterministic, so
       * of course they do. Only one of them may write it, and this row count
       * is how each learns which one it is. A boolean return, or a SELECT that
       * checks the status before an unconditional UPDATE, puts two sets of
       * legs in the ledger for one trade.
       */
      markSettled: async (
        tenantId: TenantId,
        id: string,
        expected: Trade['status'],
        at: number,
      ): Promise<number> =>
        this.execCount(
          `UPDATE market_trades SET status = 'settled', settled_at = ?
            WHERE tenant_id = ? AND id = ? AND status = ?`,
          [at, tenantId, id, expected],
        ),

      /**
       * Both parties' legs and both parties' audit entries, atomically.
       *
       * The chain heads are read INSIDE the transaction and handed to
       * `makePostings`, so the per-participant provenance chain cannot be
       * built on a head that another settlement has already moved.
       *
       * Everything after that is one unit: the trade's settlement digest, one
       * posting per leg, and the audit entries. A settlement that landed its
       * seller's legs and not its buyer's is not a partial settlement, it is a
       * ledger that does not balance — and an audit entry for a settlement
       * that rolled back is a record of something that never happened.
       */
      commitSettlement: async (
        tenantId: TenantId,
        record: SettlementRecord,
        trade: Trade,
        makePostings: (heads: ChainHeads) => Posting[],
        entries: NewAuditEntry[],
      ): Promise<void> =>
        this.transaction(async () => {
          const cached = new Map<string, string>();
          for (const participant of [trade.seller, trade.buyer]) {
            cached.set(participant, await this.postingHead(tenantId, participant));
          }
          const heads: ChainHeads = { get: (p) => cached.get(p) ?? GENESIS };

          const postings = makePostings(heads);

          const marked = await this.execCount(
            `UPDATE market_trades SET settlement_digest = ?, settled_at = ?
              WHERE tenant_id = ? AND id = ?`,
            [record.digest, record.at, tenantId, trade.id],
          );
          if (marked !== 1) {
            throw new Error(
              `No market_trades row for ${trade.id}. A settlement cannot be committed against a ` +
                'trade that was never persisted.',
            );
          }

          await this.insertPostingsLocked(tenantId, postings);
          for (const entry of entries) await this.appendAuditLocked(tenantId, entry);
        }),
    },

    // ----------------------------------------------------------- postings
    postings: {
      /** Append-only, and numbered under the same lock the settlement path uses. */
      append: async (tenantId: TenantId, postings: Posting[]): Promise<void> => {
        if (postings.length === 0) return;
        await this.transaction(() => this.insertPostingsLocked(tenantId, postings));
      },

      /**
       * Ordered by `seq`, which is the order they were written.
       *
       * `reconcile` walks a participant's postings comparing each
       * `previousDigest` against the one before it. Returned in any other
       * order, an intact chain reports as broken — so the ordering is part of
       * the contract, not a convenience.
       */
      forTrade: async (tenantId: TenantId, tradeId: string): Promise<Posting[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.POSTING_COLUMNS} FROM market_postings
              WHERE tenant_id = ? AND trade_id = ? ORDER BY seq ASC`,
            [tenantId, tradeId],
          )
        ).map(this.toPosting),

      forParticipant: async (
        tenantId: TenantId,
        participant: ParticipantId,
        limit = 500,
      ): Promise<Posting[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.POSTING_COLUMNS} FROM market_postings
              WHERE tenant_id = ? AND participant = ? ORDER BY seq ASC LIMIT ?`,
            [tenantId, participant, limit],
          )
        ).map(this.toPosting),

      headFor: async (tenantId: TenantId, participant: ParticipantId): Promise<string> =>
        this.postingHead(tenantId, participant),
    },

    // ----------------------------------------------------------- mandates
    mandates: {
      get: async (tenantId: TenantId, id: string): Promise<Mandate | null> => {
        const row = await this.one(
          `SELECT ${SqlStore.MANDATE_COLUMNS} FROM market_mandates WHERE tenant_id = ? AND id = ?`,
          [tenantId, id],
        );
        return row ? this.toMandate(row) : null;
      },

      put: async (tenantId: TenantId, mandate: Mandate): Promise<void> => {
        await this.exec(
          `INSERT INTO market_mandates
             (tenant_id, id, participant, agent_id, granted_by_id, granted_by_name,
              max_per_trade, max_per_day, skus, counterparties, sides,
              granted_at, expires_at, revoked_at, signature)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             participant = excluded.participant, agent_id = excluded.agent_id,
             granted_by_id = excluded.granted_by_id, granted_by_name = excluded.granted_by_name,
             max_per_trade = excluded.max_per_trade, max_per_day = excluded.max_per_day,
             skus = excluded.skus, counterparties = excluded.counterparties,
             sides = excluded.sides, granted_at = excluded.granted_at,
             expires_at = excluded.expires_at, revoked_at = excluded.revoked_at,
             signature = excluded.signature`,
          [
            tenantId, mandate.id, mandate.participant, mandate.agentId,
            mandate.grantedBy.id, mandate.grantedBy.name,
            minorParam(mandate.maxPerTrade, `mandate ${mandate.id}.maxPerTrade`),
            minorParam(mandate.maxPerDay, `mandate ${mandate.id}.maxPerDay`),
            JSON.stringify(mandate.skus), JSON.stringify(mandate.counterparties),
            JSON.stringify(mandate.sides),
            mandate.grantedAt, mandate.expiresAt, mandate.revokedAt, mandate.signature,
          ],
        );
      },

      /** The newest unrevoked mandate. Expiry is `checkMandate`'s call, not the query's. */
      forAgent: async (
        tenantId: TenantId,
        participant: ParticipantId,
        agentId: string,
      ): Promise<Mandate | null> => {
        const row = await this.one(
          `SELECT ${SqlStore.MANDATE_COLUMNS} FROM market_mandates
            WHERE tenant_id = ? AND participant = ? AND agent_id = ? AND revoked_at IS NULL
            ORDER BY granted_at DESC, id DESC LIMIT 1`,
          [tenantId, participant, agentId],
        );
        return row ? this.toMandate(row) : null;
      },

      listFor: async (tenantId: TenantId, participant: ParticipantId): Promise<Mandate[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.MANDATE_COLUMNS} FROM market_mandates
              WHERE tenant_id = ? AND participant = ? ORDER BY granted_at DESC, id DESC`,
            [tenantId, participant],
          )
        ).map(this.toMandate),

      /** Immediate and one-way, exactly like an external key. */
      revoke: async (tenantId: TenantId, id: string, at: number): Promise<number> =>
        this.execCount(
          'UPDATE market_mandates SET revoked_at = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL',
          [at, tenantId, id],
        ),
    },

    // ---------------------------------------------------- principal keys
    /*
     * WHAT THE DATABASE ENFORCES AND WHAT THIS CODE ENFORCES
     * -----------------------------------------------------
     * The one invariant that must never break — AT MOST ONE ACTIVE KEY PER
     * PARTICIPANT — is held by `idx_market_principal_keys_one_active`, a
     * partial unique index. Nothing below is load-bearing for it. The SELECTs
     * here exist to turn the constraint violation into a refusal a caller can
     * read, not to prevent it: two registrations racing both pass their
     * SELECT, and the index is what makes exactly one of them land.
     */
    principalKeys: {
      activeKeyFor: async (tenantId: TenantId, participant: ParticipantId): Promise<PrincipalKey | null> =>
        this.activePrincipalKey(tenantId, participant),

      get: async (tenantId: TenantId, keyId: string): Promise<PrincipalKey | null> => {
        const row = await this.one(
          `SELECT ${SqlStore.PRINCIPAL_KEY_COLUMNS} FROM market_principal_keys
            WHERE tenant_id = ? AND key_id = ?`,
          [tenantId, keyId],
        );
        return row ? this.toPrincipalKey(row) : null;
      },

      listFor: async (tenantId: TenantId, participant: ParticipantId): Promise<PrincipalKey[]> =>
        (
          await this.query(
            `SELECT ${SqlStore.PRINCIPAL_KEY_COLUMNS} FROM market_principal_keys
              WHERE tenant_id = ? AND participant = ?
              ORDER BY registered_at DESC, key_id DESC`,
            [tenantId, participant],
          )
        ).map(this.toPrincipalKey),

      /**
       * The first key, and the only write here that no signature backs.
       *
       * Trust-on-first-registration is unavoidable — there is no predecessor
       * to counter-sign — so the controls are procedural: an admin-authenticated
       * caller, a named human in the row, and an audit entry committed in the
       * SAME transaction as the key. A registration whose audit entry rolled
       * back is a principal nobody can account for.
       */
      register: async (
        tenantId: TenantId,
        key: PrincipalKey,
        entry: NewAuditEntry,
      ): Promise<RegistrationOutcome> =>
        this.transaction(async () => {
          const existing = await this.activePrincipalKey(tenantId, key.participant);
          const decision = checkRegistration({
            participant: key.participant,
            publicKey: key.publicKey,
            registeredBy: key.registeredBy,
            existingActive: existing,
          });
          if (!decision.permitted) {
            return { ok: false as const, reason: decision.reason, detail: decision.detail, escalation: decision.escalation };
          }
          if (key.status !== 'active') {
            // A "registration" that writes a non-active row is not a
            // registration. Refused rather than coerced: silently fixing the
            // caller's argument hides whichever bug produced it.
            return {
              ok: false as const,
              reason: 'not_active',
              detail: `A registration writes an active key; this one is ${key.status}.`,
              escalation: 'Register the key as active, or use rotate/revoke for the state you meant.',
            };
          }

          await this.insertPrincipalKeyLocked(tenantId, key);
          await this.appendAuditLocked(tenantId, entry);
          return { ok: true as const };
        }),

      /**
       * Rotation — the operation that proves continuity of control.
       *
       * EVERY CHECK HAPPENS INSIDE THE TRANSACTION, against the row as it is
       * at write time. Verifying the counter-signature in the caller would
       * leave two gaps: a caller that forgets, and a key that was revoked in
       * the window between the caller's read and this write. Here the key the
       * signature is checked against and the key the UPDATE retires are the
       * same row.
       *
       * The UPDATE comes before the INSERT deliberately. Its `status =
       * 'active'` predicate is a compare-and-swap: if a concurrent rotation
       * already retired this key, the row count is 0 and we stop before
       * writing a second active row. Were the INSERT first, the partial unique
       * index would reject it — correct, but as an exception rather than as a
       * refusal anybody can read.
       */
      rotate: async (
        tenantId: TenantId,
        args: {
          participant: ParticipantId;
          incoming: PrincipalKey;
          statement: RotationStatement;
          counterSignature: string;
        },
        entry: NewAuditEntry,
      ): Promise<RotationOutcome> =>
        this.transaction(async () => {
          const active = await this.activePrincipalKey(tenantId, args.participant);
          const decision = checkRotation({
            participant: args.participant,
            active,
            incomingPublicKey: args.incoming.publicKey,
            statement: args.statement,
            counterSignature: args.counterSignature,
          });
          if (!decision.permitted) {
            return { ok: false as const, reason: decision.reason, detail: decision.detail, escalation: decision.escalation };
          }
          // `checkRotation` refuses a null active key, so this is narrowing
          // for the compiler rather than a second check.
          if (!active) {
            return {
              ok: false as const,
              reason: 'no_active_key',
              detail: 'No active key to rotate.',
              escalation: 'Register a first key.',
            };
          }

          const retired = await this.execCount(
            `UPDATE market_principal_keys SET status = 'rotated', rotated_to = ?
              WHERE tenant_id = ? AND key_id = ? AND status = 'active'`,
            [args.incoming.keyId, tenantId, active.keyId],
          );
          if (retired !== 1) {
            return {
              ok: false as const,
              reason: 'lost_race',
              detail: `The outgoing key ${active.keyId} was no longer active when the rotation went to write.`,
              escalation: 'Re-read the participant\'s active key and counter-sign a fresh statement.',
            };
          }

          await this.insertPrincipalKeyLocked(tenantId, { ...args.incoming, status: 'active', rotatedTo: null, revokedAt: null, revocationReason: null });
          await this.appendAuditLocked(tenantId, entry);
          return { ok: true as const, outgoingKeyId: active.keyId };
        }),

      /**
       * Immediate, one-way, idempotent.
       *
       * `status <> 'revoked'` rather than `status = 'active'`: a key that was
       * rotated out can still be revoked, and should be — "that old key leaked"
       * is a thing that happens, and the row should say so. There is no
       * predicate anywhere in this file that moves a row back to `active`.
       */
      revoke: async (
        tenantId: TenantId,
        keyId: string,
        at: number,
        reason: string,
        entry?: NewAuditEntry,
      ): Promise<number> =>
        this.transaction(async () => {
          const changed = await this.execCount(
            `UPDATE market_principal_keys
                SET status = 'revoked', revoked_at = ?, revocation_reason = ?
              WHERE tenant_id = ? AND key_id = ? AND status <> 'revoked'`,
            [at, reason, tenantId, keyId],
          );
          // Only when something actually changed: an audit entry for a
          // no-op revocation is a log that reports an event twice.
          if (changed > 0 && entry) await this.appendAuditLocked(tenantId, entry);
          return changed;
        }),
    },

    // ------------------------------------------------ participant limits
    participantLimits: {
      get: async (tenantId: TenantId, participant: ParticipantId): Promise<ParticipantLimitRecord | null> => {
        const row = await this.one(
          `SELECT ${SqlStore.PARTICIPANT_LIMIT_COLUMNS} FROM market_participant_limits
            WHERE tenant_id = ? AND participant = ?`,
          [tenantId, participant],
        );
        return row ? this.toParticipantLimits(row) : null;
      },

      put: async (tenantId: TenantId, limits: ParticipantLimitRecord): Promise<void> => {
        await this.exec(
          `INSERT INTO market_participant_limits
             (tenant_id, participant, max_order_notional, max_daily_notional,
              margin_floor_basis_points, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, participant) DO UPDATE SET
             max_order_notional = excluded.max_order_notional,
             max_daily_notional = excluded.max_daily_notional,
             margin_floor_basis_points = excluded.margin_floor_basis_points,
             updated_at = excluded.updated_at`,
          [
            tenantId, limits.participant,
            minorParam(limits.maxOrderNotional, `limits ${limits.participant}.maxOrderNotional`),
            minorParam(limits.maxDailyNotional, `limits ${limits.participant}.maxDailyNotional`),
            SqlStore.requireCount(limits.marginFloorBasisPoints, `limits ${limits.participant}.marginFloorBasisPoints`),
            limits.updatedAt,
          ],
        );
      },
    },
  };

  /**
   * Quantities are COUNTS, not money — but they are still integers, and a
   * float arriving here would be rounded by the driver's affinity rules
   * rather than refused. Article III §3.1's reasoning applies: a value that
   * has already been through a float is not made correct by storing it.
   */
  private static requireCount(value: number, field: string): number {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`${field} must be a non-negative integer, got ${value}.`);
    }
    return value;
  }

  // -------------------------------------------------------- external keys
  private toExternalKey = (r: Row): ExternalKeyRecord => ({
    keyId: String(r.key_id),
    secretHash: String(r.secret_hash),
    tenantId: String(r.tenant_id),
    label: String(r.label),
    scopes: JSON.parse(String(r.scopes)) as Scope[],
    createdAt: num(r.created_at),
    expiresAt: r.expires_at === null || r.expires_at === undefined ? null : num(r.expires_at),
    revokedAt: r.revoked_at === null || r.revoked_at === undefined ? null : num(r.revoked_at),
    ratePerMinute: num(r.rate_per_minute),
  });

  externalKeys = {
    save: async (record: ExternalKeyRecord): Promise<void> => {
      await this.exec(
        `INSERT INTO external_keys
           (key_id, tenant_id, secret_hash, label, scopes, created_at, expires_at, revoked_at, rate_per_minute)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.keyId, record.tenantId, record.secretHash, record.label,
          JSON.stringify(record.scopes), record.createdAt, record.expiresAt,
          record.revokedAt, record.ratePerMinute,
        ],
      );
    },

    get: async (keyId: string): Promise<ExternalKeyRecord | null> => {
      const row = await this.one('SELECT * FROM external_keys WHERE key_id = ?', [keyId]);
      return row ? this.toExternalKey(row) : null;
    },

    listFor: async (tenantId: TenantId): Promise<ExternalKeyRecord[]> =>
      (await this.query('SELECT * FROM external_keys WHERE tenant_id = ? ORDER BY created_at DESC', [tenantId]))
        .map(this.toExternalKey),

    /** Revocation is immediate and one-way. Returns rows changed. */
    revoke: async (keyId: string, at: number): Promise<number> =>
      this.execCount('UPDATE external_keys SET revoked_at = ? WHERE key_id = ? AND revoked_at IS NULL', [at, keyId]),
  };

  // -------------------------------------------------------------- waitlist
  /**
   * Marketing leads. No tenant, by construction — see `Store.waitlist`.
   *
   * This is the one write a stranger can cause, so it is the one write with
   * the least room for cleverness: a single statement, one unique index doing
   * the deduplication, and the driver's row count as the only source of truth
   * for whether anything happened.
   */
  waitlist = {
    add: async (entry: WaitlistEntry): Promise<{ created: boolean }> => {
      /*
       * WHY THE ROW COUNT AND NOT A PRIOR SELECT
       * ----------------------------------------
       * `SELECT ... then INSERT` is a race. Two submissions of the same
       * address in the same instant both see no row, both insert, and the
       * second either duplicates the lead or blows up on the UNIQUE index at
       * a point where the route has already decided to return success. Here
       * the database resolves it: at most one INSERT wins, the loser is
       * silently ignored, and `changes`/`rowCount` says which one this was.
       *
       * DO NOTHING rather than DO UPDATE, deliberately. A repeat submission
       * must not rewrite `source` or `created_at`: the row records where and
       * when the lead FIRST arrived, which is the only thing attribution can
       * honestly claim. Letting a later visit overwrite it would quietly
       * re-credit the lead to whichever campaign the person happened to click
       * last.
       *
       * Identical SQL on both backends: SQLite has supported upsert syntax
       * since 3.24 and reports 0 changes for the ignored insert, and Postgres
       * reports rowCount 0 for the same case.
       */
      const changed = await this.execCount(
        `INSERT INTO waitlist (id, email, email_hash, source, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (email_hash) DO NOTHING`,
        [entry.id, entry.email, entry.emailHash, entry.source, entry.createdAt],
      );
      return { created: changed > 0 };
    },
  };
}
