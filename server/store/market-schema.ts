/**
 * Schema for the market layer: offers, bids, trades, postings, mandates,
 * inventory, corrections and external keys.
 *
 * WHY THIS IS ITS OWN FILE
 * ------------------------
 * The two backends each carry their own `ddl()`, which is right for tables that
 * predate this work and would be churn to move. New tables should not repeat
 * that: one definition, two dialects, and a type map that is the ONLY thing
 * allowed to differ. A schema written twice drifts, and a schema that drifts
 * between SQLite and Postgres is discovered in production by the deployment that
 * uses the other one.
 *
 * THREE CONSTRAINTS DOING REAL WORK
 * ---------------------------------
 *   market_inventory PRIMARY KEY (tenant_id, participant, sku)
 *     One row per company per SKU. Two rows would mean two answers to "how many
 *     do you have", which is the oversell this whole layer exists to prevent —
 *     so the database refuses to hold a second one.
 *
 *   market_corrections UNIQUE (tenant_id, trade_id, kind)
 *     A refund commits exactly once. Not "the code checks first" — the database
 *     rejects the second insert, so a retried request, a duplicated queue
 *     message and a double-clicked button all land on the same row rather than
 *     paying a buyer twice.
 *
 *   market_inventory CHECK (committed >= 0 AND on_hand >= 0)
 *     The application already refuses these, and the check is here anyway. A
 *     negative committed count means a release ran twice; catching it at the
 *     write makes it a failed transaction instead of a silent hole in the book.
 */

export type Dialect = 'sqlite' | 'postgres';

const types = (dialect: Dialect) => ({
  /** SQLite has one integer type and it is already 64-bit. */
  big: dialect === 'postgres' ? 'BIGINT' : 'INTEGER',
  int: 'INTEGER',
  text: 'TEXT',
});

export const MARKET_TABLES = [
  'market_inventory',
  'market_listings',
  'market_offers',
  'market_bids',
  'market_trades',
  'market_postings',
  'market_mandates',
  'market_principal_keys',
  'market_participant_limits',
  'market_corrections',
  'external_keys',
  'waitlist',
] as const;

export function marketDdl(dialect: Dialect): string[] {
  const t = types(dialect);

  return [
    `CREATE TABLE IF NOT EXISTS market_inventory (
       tenant_id    ${t.text} NOT NULL,
       participant  ${t.text} NOT NULL,
       sku          ${t.text} NOT NULL,
       kind         ${t.text} NOT NULL,
       on_hand      ${t.int}  NOT NULL DEFAULT 0,
       committed    ${t.int}  NOT NULL DEFAULT 0,
       delivered    ${t.int}  NOT NULL DEFAULT 0,
       period_start ${t.big},
       period_end   ${t.big},
       issuance_cap ${t.int},
       issued       ${t.int}  NOT NULL DEFAULT 0,
       updated_at   ${t.big}  NOT NULL,
       PRIMARY KEY (tenant_id, participant, sku),
       CHECK (on_hand >= 0 AND committed >= 0 AND delivered >= 0 AND issued >= 0)
     )`,

    /*
     * How many times a participant has listed a SKU.
     *
     * This is what makes "more than once" answerable at the moment a listing is
     * posted. Without it `requireAccounting` has to be told the prior count by
     * its caller, and a rule whose input the caller supplies is a rule the
     * caller can switch off.
     */
    `CREATE TABLE IF NOT EXISTS market_listings (
       tenant_id   ${t.text} NOT NULL,
       participant ${t.text} NOT NULL,
       sku         ${t.text} NOT NULL,
       listings    ${t.int}  NOT NULL DEFAULT 0,
       first_at    ${t.big}  NOT NULL,
       last_at     ${t.big}  NOT NULL,
       PRIMARY KEY (tenant_id, participant, sku)
     )`,

    /*
     * THE TRADE LAYER'S OWN TABLES.
     *
     * `server/market` was a complete library with nowhere to land: the engine
     * took a `MarketPort` that nothing implemented. These five tables are that
     * port's backing store.
     *
     * MONEY IS AN EXACT INTEGER COLUMN, EVERY TIME
     * --------------------------------------------
     * `unit_price`, `gross_amount`, `fee_amount`, `amount`, `max_per_trade`
     * and `max_per_day` are BIGINT (INTEGER on SQLite, which is already
     * 64-bit). Never DOUBLE PRECISION, never REAL, never NUMERIC-with-a-scale.
     * The whole system models money as `Minor` — integer minor units — and the
     * legacy `trades` table a few lines up the stack in postgres.ts is the
     * counter-example: DOUBLE PRECISION money, unrelated to this layer, and
     * deliberately not reused.
     *
     * A BIGINT comes back from node-postgres as a STRING, and from
     * better-sqlite3 as a number that THROWS above 2^53. Both are handled the
     * same way on the read path: the column is cast to text in the SELECT and
     * parsed with `BigInt(...)`. No monetary value ever passes through a JS
     * number.
     *
     * CONSTRAINTS DOING REAL WORK
     * ---------------------------
     *   market_offers CHECK (quantity_available >= 0)
     *     The reservation is a compare-and-swap in the WHERE clause, which is
     *     the control. This is the second line: if any future path subtracts
     *     more than is there, it fails the write instead of overselling.
     *
     *   market_postings PRIMARY KEY (tenant_id, seq) + UNIQUE (tenant_id, id)
     *     `seq` orders a participant's postings so the per-participant hash
     *     chain in provenance.ts can be walked back in the order it was
     *     written. Reading postings in an arbitrary order would report an
     *     intact chain as broken.
     */
    `CREATE TABLE IF NOT EXISTS market_offers (
       tenant_id          ${t.text} NOT NULL,
       id                 ${t.text} NOT NULL,
       seller             ${t.text} NOT NULL,
       sku                ${t.text} NOT NULL,
       title              ${t.text} NOT NULL,
       category           ${t.text} NOT NULL,
       unit               ${t.text} NOT NULL,
       unit_price         ${t.big}  NOT NULL,
       quantity_available ${t.int}  NOT NULL,
       minimum_quantity   ${t.int}  NOT NULL,
       status             ${t.text} NOT NULL,
       posted_at          ${t.big}  NOT NULL,
       expires_at         ${t.big},
       rationale          ${t.text} NOT NULL,
       PRIMARY KEY (tenant_id, id),
       CHECK (quantity_available >= 0 AND minimum_quantity >= 0 AND unit_price > 0)
     )`,

    `CREATE TABLE IF NOT EXISTS market_bids (
       tenant_id  ${t.text} NOT NULL,
       id         ${t.text} NOT NULL,
       offer_id   ${t.text} NOT NULL,
       buyer      ${t.text} NOT NULL,
       quantity   ${t.int}  NOT NULL,
       unit_price ${t.big}  NOT NULL,
       placed_at  ${t.big}  NOT NULL,
       expires_at ${t.big}  NOT NULL,
       rationale  ${t.text} NOT NULL,
       PRIMARY KEY (tenant_id, id),
       CHECK (quantity > 0 AND unit_price > 0)
     )`,

    `CREATE TABLE IF NOT EXISTS market_trades (
       tenant_id            ${t.text} NOT NULL,
       id                   ${t.text} NOT NULL,
       offer_id             ${t.text} NOT NULL,
       bid_id               ${t.text} NOT NULL,
       seller               ${t.text} NOT NULL,
       buyer                ${t.text} NOT NULL,
       sku                  ${t.text} NOT NULL,
       title                ${t.text} NOT NULL,
       category             ${t.text} NOT NULL,
       unit                 ${t.text} NOT NULL,
       quantity             ${t.int}  NOT NULL,
       unit_price           ${t.big}  NOT NULL,
       gross_amount         ${t.big}  NOT NULL,
       fee_amount           ${t.big}  NOT NULL,
       status               ${t.text} NOT NULL,
       authorisation_serial ${t.text},
       proposed_at          ${t.big}  NOT NULL,
       settled_at           ${t.big},
       settlement_digest    ${t.text},
       PRIMARY KEY (tenant_id, id),
       CHECK (quantity > 0 AND fee_amount >= 0)
     )`,

    `CREATE TABLE IF NOT EXISTS market_postings (
       tenant_id            ${t.text} NOT NULL,
       seq                  ${t.big}  NOT NULL,
       id                   ${t.text} NOT NULL,
       kind                 ${t.text} NOT NULL,
       participant          ${t.text} NOT NULL,
       account              ${t.text} NOT NULL,
       amount               ${t.big}  NOT NULL,
       memo                 ${t.text} NOT NULL,
       -- Not "at": AT is a keyword in Postgres (AT TIME ZONE) and a column
       -- name that needs quoting in one dialect and not the other is how a
       -- dialect-neutral query string stops being one.
       occurred_at          ${t.big}  NOT NULL,
       trade_id             ${t.text} NOT NULL,
       offer_id             ${t.text} NOT NULL,
       bid_id               ${t.text} NOT NULL,
       settlement_digest    ${t.text} NOT NULL,
       authorisation_serial ${t.text} NOT NULL,
       rationale_digest     ${t.text} NOT NULL,
       counterparty         ${t.text} NOT NULL,
       previous_digest      ${t.text} NOT NULL,
       digest               ${t.text} NOT NULL,
       PRIMARY KEY (tenant_id, seq),
       UNIQUE (tenant_id, id)
     )`,

    /*
     * A mandate is the principal's signed, bounded delegation. The signature is
     * stored verbatim because `verifyMandate` re-derives the canonical bytes
     * from the columns: if any of them is altered in the database, the mandate
     * stops verifying rather than quietly authorising more than it was granted.
     *
     * No UNIQUE on (participant, agent_id): "one agent, one mandate" is true of
     * LIVE mandates, and a revoked mandate must stay on the record next to the
     * one that replaced it. `forAgent` picks the newest unrevoked one.
     */
    `CREATE TABLE IF NOT EXISTS market_mandates (
       tenant_id       ${t.text} NOT NULL,
       id              ${t.text} NOT NULL,
       participant     ${t.text} NOT NULL,
       agent_id        ${t.text} NOT NULL,
       granted_by_id   ${t.text} NOT NULL,
       granted_by_name ${t.text} NOT NULL,
       max_per_trade   ${t.big}  NOT NULL,
       max_per_day     ${t.big}  NOT NULL,
       skus            ${t.text} NOT NULL,
       counterparties  ${t.text} NOT NULL,
       sides           ${t.text} NOT NULL,
       granted_at      ${t.big}  NOT NULL,
       expires_at      ${t.big}  NOT NULL,
       revoked_at      ${t.big},
       signature       ${t.text} NOT NULL,
       PRIMARY KEY (tenant_id, id),
       CHECK (max_per_trade >= 0 AND max_per_day >= 0)
     )`,

    /*
     * THE KEYS A MANDATE'S SIGNATURE IS CHECKED AGAINST.
     *
     * `checkMandate` verifies Ed25519 against "the granting principal's public
     * key". Nothing persisted one, so the MCP mount passed null and every
     * mandate refused. This table is that gap closed.
     *
     * AT MOST ONE ACTIVE KEY PER (tenant_id, participant), AND THE DATABASE
     * SAYS SO
     * ------------------------------------------------------------------
     * Two active keys mean two things can sign as the same principal and
     * nobody can say which one IS the principal. A code-only check loses that
     * race: two registrations in the same millisecond both read "no active
     * key" and both insert. The partial unique index below is what makes the
     * second one fail instead.
     *
     * It is the same statement in both dialects — Postgres has had partial
     * indexes forever and SQLite since 3.8.0 — so this is one of the few
     * places where "the equivalent on SQLite" is literally the same SQL. It is
     * written once, here, rather than twice.
     *
     * `rotated` and `revoked` rows stay. They are deliberately NOT deleted:
     * "which key was the principal's on the day that mandate was granted" is
     * an audit question, and a table that drops superseded rows cannot answer
     * it. The partial index is what lets the history accumulate without ever
     * admitting a second live key.
     *
     * The CHECKs encode the states that cannot coexist: a revoked key has a
     * revocation time, and an ACTIVE key has neither a successor nor a
     * revocation. Nothing here constrains `rotated_to` on a revoked row,
     * because a key that was rotated out and later revoked legitimately
     * carries both.
     */
    `CREATE TABLE IF NOT EXISTS market_principal_keys (
       tenant_id         ${t.text} NOT NULL,
       key_id            ${t.text} NOT NULL,
       participant       ${t.text} NOT NULL,
       public_key        ${t.text} NOT NULL,
       status            ${t.text} NOT NULL,
       registered_at     ${t.big}  NOT NULL,
       registered_by     ${t.text} NOT NULL,
       rotated_to        ${t.text},
       revoked_at        ${t.big},
       revocation_reason ${t.text},
       PRIMARY KEY (tenant_id, key_id),
       CHECK (status IN ('active', 'rotated', 'revoked')),
       CHECK (status <> 'revoked' OR revoked_at IS NOT NULL),
       CHECK (status <> 'rotated' OR rotated_to IS NOT NULL),
       CHECK (status <> 'active' OR (rotated_to IS NULL AND revoked_at IS NULL))
     )`,

    /*
     * A participant's OWN ceilings — the authority a mandate is a delegation
     * of.
     *
     * Without this, `maxOrderNotional` has no honest source and the MCP mount
     * has to invent one. Inventing it upwards makes every mandate pass;
     * inventing it downwards makes every mandate fail with
     * `exceeds_principal_limits` and the key work unobservable. So the number
     * is stored, per participant, as an exact integer in minor units like
     * every other monetary column in this file.
     *
     * No defaults. A participant with no row has no limits ON RECORD, which is
     * not the same as having generous ones, and the read path treats it as a
     * refusal rather than a permission.
     */
    `CREATE TABLE IF NOT EXISTS market_participant_limits (
       tenant_id                 ${t.text} NOT NULL,
       participant               ${t.text} NOT NULL,
       max_order_notional        ${t.big}  NOT NULL,
       max_daily_notional        ${t.big}  NOT NULL,
       margin_floor_basis_points ${t.int}  NOT NULL,
       updated_at                ${t.big}  NOT NULL,
       PRIMARY KEY (tenant_id, participant),
       CHECK (max_order_notional >= 0 AND max_daily_notional >= 0 AND margin_floor_basis_points >= 0)
     )`,

    `CREATE TABLE IF NOT EXISTS market_corrections (
       tenant_id  ${t.text} NOT NULL,
       id         ${t.text} NOT NULL,
       trade_id   ${t.text} NOT NULL,
       kind       ${t.text} NOT NULL,
       legs       ${t.text} NOT NULL,
       digest     ${t.text} NOT NULL,
       reason     ${t.text} NOT NULL,
       decided_by ${t.text} NOT NULL,
       created_at ${t.big}  NOT NULL,
       PRIMARY KEY (tenant_id, id),
       UNIQUE (tenant_id, trade_id, kind)
     )`,

    `CREATE TABLE IF NOT EXISTS external_keys (
       key_id          ${t.text} PRIMARY KEY,
       tenant_id       ${t.text} NOT NULL,
       secret_hash     ${t.text} NOT NULL,
       label           ${t.text} NOT NULL,
       scopes          ${t.text} NOT NULL,
       created_at      ${t.big}  NOT NULL,
       expires_at      ${t.big},
       revoked_at      ${t.big},
       rate_per_minute ${t.int}  NOT NULL DEFAULT 60
     )`,

    /*
     * Marketing leads. DELIBERATELY NOT TENANT DATA, and the distinction is
     * the reason this table looks different from every other one here.
     *
     * A waitlist signup arrives from an unauthenticated stranger on a public
     * marketing page. It belongs to nobody's tenancy — there is no tenant yet,
     * that is the entire point of a waitlist — so a tenant_id column would be
     * a lie and a tenant policy would have nothing to enforce.
     *
     * What follows from that, and is enforced rather than hoped:
     *   - No tenant_id, so no path from marketing traffic into tenant rows.
     *   - Absent from RLS_TABLES, for the same reason external_keys is: a
     *     policy cannot scope rows that belong to no tenant.
     *   - `email_hash` is UNIQUE, not `email`. Re-submitting is idempotent
     *     without the index itself becoming a membership oracle.
     *   - `source` is a short opaque label, never a free-text URL. A full
     *     referrer is a tracking surface and this table is not one.
     */
    `CREATE TABLE IF NOT EXISTS waitlist (
       id         ${t.text} PRIMARY KEY,
       email      ${t.text} NOT NULL,
       email_hash ${t.text} NOT NULL UNIQUE,
       source     ${t.text} NOT NULL,
       created_at ${t.big}  NOT NULL
     )`,

    `CREATE INDEX IF NOT EXISTS idx_market_corrections_trade ON market_corrections (tenant_id, trade_id)`,
    // The read paths the trade layer actually has, and no speculative others.
    // Browsing the book is by seller or by SKU, always filtered to what is
    // still takeable.
    `CREATE INDEX IF NOT EXISTS idx_market_offers_seller ON market_offers (tenant_id, seller, status)`,
    `CREATE INDEX IF NOT EXISTS idx_market_offers_sku ON market_offers (tenant_id, sku, status)`,
    `CREATE INDEX IF NOT EXISTS idx_market_bids_offer ON market_bids (tenant_id, offer_id, placed_at)`,
    `CREATE INDEX IF NOT EXISTS idx_market_bids_buyer ON market_bids (tenant_id, buyer, placed_at)`,
    `CREATE INDEX IF NOT EXISTS idx_market_trades_offer ON market_trades (tenant_id, offer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_market_trades_seller ON market_trades (tenant_id, seller, proposed_at)`,
    `CREATE INDEX IF NOT EXISTS idx_market_trades_buyer ON market_trades (tenant_id, buyer, proposed_at)`,
    // `reconcile` reads every posting of one trade; the chain head read is the
    // newest posting of one participant. Those are the two shapes.
    `CREATE INDEX IF NOT EXISTS idx_market_postings_trade ON market_postings (tenant_id, trade_id, seq)`,
    `CREATE INDEX IF NOT EXISTS idx_market_postings_participant ON market_postings (tenant_id, participant, seq)`,
    `CREATE INDEX IF NOT EXISTS idx_market_mandates_agent ON market_mandates (tenant_id, participant, agent_id)`,
    /*
     * THE CONSTRAINT THIS WHOLE FEATURE RESTS ON.
     *
     * One active key per participant, enforced by the database rather than by
     * a SELECT the application performs first. The WHERE clause is what makes
     * it a PARTIAL index: any number of `rotated` and `revoked` rows may pile
     * up as history, and the moment a second row claims `active` for a
     * participant the write fails.
     *
     * Identical SQL on both backends, deliberately. If this ever has to differ
     * per dialect it belongs in `types()` above, not in two copies of the
     * index.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_market_principal_keys_one_active
       ON market_principal_keys (tenant_id, participant) WHERE status = 'active'`,
    // The history read: every key a participant has ever had, newest first.
    `CREATE INDEX IF NOT EXISTS idx_market_principal_keys_participant
       ON market_principal_keys (tenant_id, participant, registered_at)`,
    `CREATE INDEX IF NOT EXISTS idx_waitlist_created ON waitlist (created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_external_keys_tenant ON external_keys (tenant_id)`,
  ];
}

export function marketDropSql(): string[] {
  return [...MARKET_TABLES].reverse().map((table) => `DROP TABLE IF EXISTS ${table}`);
}

/**
 * Postgres row-level security.
 *
 * WHY THIS EXISTS WHEN EVERY QUERY IS ALREADY SCOPED
 * --------------------------------------------------
 * `SqlStore` cannot read a scoped table without a tenant, because no method
 * signature permits it. That is a good control and it protects exactly one
 * thing: code that goes through `SqlStore`. It does nothing for a migration
 * script, an analytics job, a psql session, a future ORM, or an SQL injection
 * that gets as far as the driver.
 *
 * RLS moves the boundary from "the code is careful" to "the database refuses".
 * The two are worth having together: defence in depth means the second control
 * assumes the first has already failed.
 *
 * HOW IT IS ENFORCED
 * ------------------
 * Each policy compares `tenant_id` against `current_setting('apex.tenant_id')`.
 * The application sets that per transaction. FORCE ROW LEVEL SECURITY is
 * included deliberately: without it, the table OWNER bypasses every policy, and
 * the application usually connects as the owner — which is how RLS gets
 * switched on, tested, and quietly does nothing.
 *
 * A missing setting yields '' and matches no tenant, so the failure mode is an
 * empty result rather than an unscoped one.
 */
export const RLS_SETTING = 'apex.tenant_id';
/**
 * The escape hatch, and it is deliberately a separate setting rather than a
 * magic tenant value. Boot-time and operator paths that legitimately have no
 * tenant set it; anything reachable from a request does not. Keeping it
 * separate means "is this query bypassing isolation" is one grep, not a
 * comparison against a sentinel string somebody could also pass as a tenant id.
 */
export const RLS_SYSTEM_SETTING = 'apex.system';

/** Tables carrying a tenant_id that RLS should cover. */
export const RLS_TABLES = [
  'users',
  'twin_nodes',
  'assets',
  'trades',
  'audit_log',
  'orders',
  'fills',
  'meta',
  'ai_usage',
  'market_inventory',
  'market_listings',
  'market_corrections',
  // The trade layer. Every one of these carries a tenant_id, and every one of
  // them holds something a competitor would like to read: who is selling what,
  // at what price, to whom, and what their books say about it.
  'market_offers',
  'market_bids',
  'market_trades',
  'market_postings',
  'market_mandates',
  /*
   * market_principal_keys carries the public half of a principal's identity.
   * Nothing in it is secret — that is what "public key" means — and it is
   * covered anyway, for two reasons. Reading another tenant's key history
   * tells you who their principals are and when their keys changed, which is
   * intelligence they did not publish. And the WITH CHECK half matters more
   * than the USING half here: without a policy, a write that got past the
   * application could stamp a key row with somebody else's tenant_id, which
   * is how an attacker becomes a principal in a tenancy they do not hold.
   */
  'market_principal_keys',
  'market_participant_limits',
  /*
   * waitlist is DELIBERATELY ABSENT, and for a different reason than
   * external_keys: its rows belong to no tenant at all. A waitlist signup
   * happens before there is a tenancy to belong to. See its DDL above.
   *
   * external_keys is DELIBERATELY ABSENT.
   *
   * A presented API key is looked up by its public handle before any tenant is
   * known — that lookup IS what establishes the tenant. A tenant policy on this
   * table would require knowing the answer in order to ask the question, and
   * the only ways out are worse: look it up under a system scope on every
   * request (a bypass on the hottest authentication path) or cache it (a
   * revocation that takes effect "shortly").
   *
   * The row itself carries no customer data — a key id, a hash, a label and a
   * scope list — and every query against it is by primary key. Isolation for
   * this table is the hash: possession of the secret is the only thing that
   * makes a row useful.
   */
] as const;

export function marketRlsSql(tables: readonly string[] = RLS_TABLES): string[] {
  const statements: string[] = [];
  for (const table of tables) {
    statements.push(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    // Without FORCE, the owner — which is who the app connects as — bypasses
    // every policy below and RLS becomes decoration.
    statements.push(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    statements.push(`DROP POLICY IF EXISTS ${table}_tenant_isolation ON ${table}`);
    /*
     * USING filters what a query can SEE; WITH CHECK constrains what it may
     * WRITE — a tenant scoped to their own rows must not be able to INSERT a
     * row stamped with someone else's tenant_id, which is a quieter and nastier
     * bug than reading one.
     *
     * Stated explicitly even though Postgres would reuse the USING expression
     * if WITH CHECK were omitted. The default is the behaviour we want, and a
     * policy whose write rule is implicit is one that silently changes meaning
     * the day somebody adds a WITH CHECK for an unrelated reason.
     */
    const predicate =
      `(tenant_id = current_setting('${RLS_SETTING}', true) ` +
      `OR current_setting('${RLS_SYSTEM_SETTING}', true) = 'on')`;
    statements.push(
      `CREATE POLICY ${table}_tenant_isolation ON ${table}
         USING ${predicate}
         WITH CHECK ${predicate}`,
    );
  }
  return statements;
}
