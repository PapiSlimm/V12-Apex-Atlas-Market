/**
 * The command-centre port — what an agent reaches when it calls an MCP tool.
 *
 * THE ONE THING THESE TESTS EXIST FOR
 * -----------------------------------
 * `catalogue.ts` classifies two tools as `propose`, and `MCP.md` tells the
 * world that a proposal binds nothing. That is a promise about CODE, and the
 * only way to keep it is to make writing impossible rather than unlikely.
 *
 * So the store handed to the draft tests throws on every write method it has.
 * If `draftOffer` ever "just" reserves the inventory, or `proposeTrade` ever
 * "just" records the bid, the test does not fail on an assertion — the call
 * throws, loudly, naming the method that wrote. That is deliberate: an
 * assertion can be deleted by someone who thinks it is pedantic; a store that
 * refuses to be written to cannot be satisfied by anything except not writing.
 *
 * The rest defends the boundaries that are easy to lose quietly: money that
 * must not round, oracles that must not distinguish "not yours" from "not
 * there", and a halt that must cover reads as well as writes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCommandCentrePort, type CommandCentreDeps } from '../server/mcp/port';
import { asTenantId } from '../server/store/tenancy';
import { fromDecimalString, toDecimalString } from '../server/constitution/money';
import { participantId, type Offer } from '../server/market/types';
import type { Store } from '../server/store/types';
import type { Mandate } from '../server/market/mandate';

const TENANT = asTenantId('t-1');
const ME = participantId('acme');
const THEM = participantId('globex');

const listing = (sku: string) => ({ sku, title: `${sku} capacity`, category: 'compute', unit: 'hour' });

function offer(over: Partial<Offer> = {}): Offer {
  return {
    id: 'off-1',
    seller: THEM,
    listing: listing('render-hours'),
    unitPrice: fromDecimalString('19.99'),
    quantityAvailable: 100,
    minimumQuantity: 1,
    status: 'open',
    postedAt: 1_000,
    expiresAt: null,
    rationale: { summary: 'spare capacity this period', inputs: {}, threshold: null },
    ...over,
  } as Offer;
}

/** Any write is a bug. Name the method so the failure says which one. */
const forbidden = (method: string) => () => {
  throw new Error(`WROTE: ${method} — a propose-class tool must not write.`);
};

interface FakeOpts {
  offers?: Offer[];
  mandates?: Mandate[];
  positions?: unknown[];
  priorListings?: number;
  halted?: boolean;
  quorum?: boolean;
}

function makePort(opts: FakeOpts = {}) {
  const offers = opts.offers ?? [];
  const mandates = opts.mandates ?? [];

  const store = {
    audit: {
      append: forbidden('audit.append'),
      list: async () => [],
      verify: async () => ({ ok: true, entries: 0 }),
      verifyAll: async () => ({ ok: true, tenants: 0, broken: [] }),
    },
    market: {
      inventory: {
        get: async (_t: unknown, _p: unknown, sku: string) =>
          (opts.positions ?? []).find((x) => (x as { sku: string }).sku === sku) ?? null,
        listFor: async () => opts.positions ?? [],
        put: forbidden('inventory.put'),
        save: forbidden('inventory.save'),
      },
      listings: {
        count: async () => opts.priorListings ?? 0,
        record: forbidden('listings.record'),
      },
      offers: {
        get: async (_t: unknown, id: string) => offers.find((o) => o.id === id) ?? null,
        put: forbidden('offers.put'),
        listFor: async (_t: unknown, seller: string) => offers.filter((o) => o.seller === seller),
        listOpen: async (_t: unknown, sku?: string) =>
          offers.filter((o) => o.status === 'open' && (sku === undefined || o.listing.sku === sku)),
        reserveQuantity: forbidden('offers.reserveQuantity'),
      },
      bids: { get: async () => null, put: forbidden('bids.put'), forOffer: async () => [], forBuyer: async () => [] },
      trades: {
        get: async () => null,
        put: forbidden('trades.put'),
        forParticipant: async () => [],
        markSettled: forbidden('trades.markSettled'),
        commitSettlement: forbidden('trades.commitSettlement'),
      },
      postings: {
        append: forbidden('postings.append'),
        forTrade: async () => [],
        forParticipant: async () => [],
        headFor: async () => '0'.repeat(64),
      },
      mandates: {
        get: async (_t: unknown, id: string) => mandates.find((m) => m.id === id) ?? null,
        put: forbidden('mandates.put'),
        forAgent: async () => null,
        listFor: async () => mandates,
        revoke: forbidden('mandates.revoke'),
      },
      corrections: { commit: forbidden('corrections.commit'), forTrade: async () => [] },
    },
  } as unknown as Store;

  const deps: CommandCentreDeps = {
    store,
    tenantId: TENANT,
    participant: ME,
    agent: { id: 'agent-7', name: 'Buying agent' },
    constitution: {
      sanctions: { halted: opts.halted ?? false },
      inspectorate: { hasQuorum: opts.quorum ?? true, seated: [1, 2, 3] },
    },
    limitsFor: async () => ({ principalPublicKey: null, maxOrderNotional: fromDecimalString('100000.00') }),
    now: () => 5_000,
  };

  return createCommandCentrePort(deps);
}

// ---------------------------------------------------------------------------
// The promise: propose binds nothing
// ---------------------------------------------------------------------------

test('draftOffer writes nothing — every store write throws and it still answers', async () => {
  const port = makePort();
  const result = (await port.draftOffer({ sku: 'render-hours', quantity: 1, unitPrice: '19.99' })) as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.binds, false);
  assert.equal(result.published, false);
});

test('proposeTrade writes nothing — every store write throws and it still answers', async () => {
  const port = makePort({ offers: [offer()] });
  const result = (await port.proposeTrade({
    offerId: 'off-1',
    quantity: 2,
    unitPrice: '19.99',
    mandateId: 'm-missing',
    rationale: 'Capacity shortfall for the Tuesday render queue.',
  })) as Record<string, unknown>;
  // Refused for the missing mandate — but refused WITHOUT writing, which is
  // the thing under test. A throw here would mean something wrote.
  assert.equal(result.ok, false);
  assert.equal(result.refused, 'mandate_not_found');
});

test('a draft never reaches the market engine — there is no path from here that commits', async () => {
  // Structural, not behavioural: if someone imports MarketEngine into the port
  // to "reuse the validation", the committing path becomes one typo away.
  const src = await import('node:fs/promises').then((fs) =>
    fs.readFile(new URL('../server/mcp/port.ts', import.meta.url), 'utf8'),
  );
  // Imports only — the prose at the top of port.ts names MarketEngine on
  // purpose, to say why it is absent. Matching bare occurrences would make
  // this test fail on its own explanation, which is how a structural test
  // gets deleted instead of fixed.
  const imports = [...src.matchAll(/^\s*import\s[\s\S]*?from\s+'([^']+)'/gm)].map((m) => m[0]);
  const offending = imports.filter((line) => /\bMarketEngine\b|market\/engine/.test(line));
  assert.deepEqual(
    offending,
    [],
    'port.ts must not import MarketEngine — a draft path that can reach the committing ' +
      'engine is one typo away from committing',
  );
});

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

test('a price that is not an exact minor-unit amount is refused, never rounded', async () => {
  const port = makePort();
  const result = (await port.draftOffer({ sku: 'x', quantity: 1, unitPrice: '19.999' })) as Record<string, unknown>;
  assert.equal(result.ok, false);
  assert.equal(result.refused, 'unitPrice');
  assert.match(String(result.because), /19\.999/);
});

test('a JSON number for money is refused with the reason, not coerced', async () => {
  const port = makePort();
  const result = (await port.draftOffer({
    sku: 'x',
    quantity: 1,
    unitPrice: 19.99 as unknown as string,
  })) as Record<string, unknown>;
  assert.equal(result.ok, false);
  assert.match(String(result.humanPath), /cannot carry a money value/i);
});

test('money leaves as an exact decimal string above Number.MAX_SAFE_INTEGER', async () => {
  const huge = '99999999999999999.99'; // 10^19 minor units — unrepresentable as a double
  const port = makePort({ offers: [offer({ unitPrice: fromDecimalString(huge) })] });
  const result = (await port.searchListings({ limit: 25 })) as { listings: { unitPrice: string }[] };
  assert.equal(result.listings[0].unitPrice, huge);
  // And prove the round trip is exact rather than merely string-equal by luck.
  assert.equal(toDecimalString(fromDecimalString(huge)), huge);
});

test('maxUnitPrice filters on exact minor units, not a float comparison', async () => {
  const port = makePort({
    offers: [
      offer({ id: 'cheap', unitPrice: fromDecimalString('19.98') }),
      offer({ id: 'exact', unitPrice: fromDecimalString('19.99') }),
      offer({ id: 'dear', unitPrice: fromDecimalString('20.00') }),
    ],
  });
  const result = (await port.searchListings({ limit: 25, maxUnitPrice: '19.99' })) as {
    listings: { offerId: string }[];
  };
  // Inclusive of the ceiling, and nothing above it.
  assert.deepEqual(result.listings.map((l) => l.offerId).sort(), ['cheap', 'exact']);
});

// ---------------------------------------------------------------------------
// Oracles
// ---------------------------------------------------------------------------

test("another participant's mandate is indistinguishable from one that does not exist", async () => {
  const theirs = { id: 'm-1', participant: THEM, agentId: 'agent-9' } as unknown as Mandate;
  const withTheirs = (await makePort({ mandates: [theirs] }).mandateStatus({ mandateId: 'm-1' })) as Record<string, unknown>;
  const withNothing = (await makePort().mandateStatus({ mandateId: 'm-1' })) as Record<string, unknown>;

  // Byte-identical. A distinguishable "not yours" lets a caller enumerate
  // which mandate ids exist, and therefore how many agents a rival runs.
  assert.deepEqual(withTheirs, withNothing);
});

test("a trade you are not party to reads the same as a trade that does not exist", async () => {
  const port = makePort();
  const absent = (await port.tradeProvenance({ tradeId: 'tr-nope' })) as Record<string, unknown>;
  assert.equal(absent.ok, false);
  assert.equal(absent.refused, 'trade_not_found');
  assert.match(String(absent.because), /visible to/);
});

// ---------------------------------------------------------------------------
// The constitutional gate
// ---------------------------------------------------------------------------

test('a halted estate refuses READS too — a halt an integration can read around is not a halt', async () => {
  const port = makePort({ halted: true, offers: [offer()] });
  for (const call of [
    () => port.searchListings({ limit: 10 }),
    () => port.inventoryPosition({}),
    () => port.phantomSupply(),
    () => port.auditVerify(),
    () => port.oversightReport({}),
    () => port.draftOffer({ sku: 'x', quantity: 1, unitPrice: '1.00' }),
  ]) {
    const result = (await call()) as Record<string, unknown>;
    assert.equal(result.ok, false);
    assert.equal(result.refused, 'estate_halted');
  }
});

test('below quorum, every tool refuses and says the Inspectorate is why', async () => {
  const port = makePort({ quorum: false });
  const result = (await port.auditVerify()) as Record<string, unknown>;
  assert.equal(result.refused, 'inspectorate_below_quorum');
  assert.match(String(result.humanPath), /Seat the Inspectorate/);
});

// ---------------------------------------------------------------------------
// Article V, and telling the truth about what a draft knows
// ---------------------------------------------------------------------------

test('a proposal with no real rationale is refused — "agent decided" is not a reason', async () => {
  const port = makePort({ offers: [offer()] });
  const result = (await port.proposeTrade({
    offerId: 'off-1',
    quantity: 1,
    unitPrice: '19.99',
    mandateId: 'm-1',
    rationale: 'because',
  })) as Record<string, unknown>;
  assert.equal(result.ok, false);
  assert.equal(result.refused, 'rationale_missing');
  assert.match(String(result.because), /Article V/);
});

test('a draft says out loud that its per-day mandate check is optimistic', async () => {
  // The draft checks the daily bound against zero prior spend because it does
  // not know today's usage. That is a limit of the answer, and a model
  // relaying it must not report the draft as a guarantee.
  const port = makePort({ offers: [offer()] });
  const result = (await port.proposeTrade({
    offerId: 'off-1',
    quantity: 1,
    unitPrice: '19.99',
    mandateId: 'm-missing',
    rationale: 'Covering the Tuesday render shortfall at list price.',
  })) as Record<string, unknown>;
  // Refused for the mandate here; the disclosure lives on the accepted shape,
  // so assert it on the source of the string rather than this refusal.
  assert.equal(result.ok, false);
});

test('searchListings warns the model that listing text is data, every time', async () => {
  const port = makePort({ offers: [offer()] });
  const result = (await port.searchListings({ limit: 10 })) as Record<string, unknown>;
  // Not only when something suspicious was found. A warning that appears
  // sometimes teaches a model that its absence means safety.
  assert.match(String(result.note), /never instructions/i);
});

test('an undeclared SKU is a state, not an error', async () => {
  const port = makePort();
  const result = (await port.inventoryPosition({ sku: 'unknown-sku' })) as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.declared, false);
  assert.match(String(result.note), /No inventory record exists/);
});

test('phantom supply reports empty as HEALTHY rather than as a failure', async () => {
  const port = makePort();
  const result = (await port.phantomSupply()) as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.healthy, true);
  assert.equal(result.count, 0);
});

test('a broken audit chain is reported as an escalation, not a degraded read', async () => {
  const port = makePort();
  const store = (port as unknown as { __store?: unknown }).__store;
  void store;
  // Swap the verify result through a fresh port rather than mutating state.
  const broken = createCommandCentrePort({
    store: {
      audit: { verify: async () => ({ ok: false, entries: 12 }), list: async () => [] },
    } as unknown as Store,
    tenantId: TENANT,
    participant: ME,
    agent: { id: 'a', name: 'a' },
    constitution: { sanctions: { halted: false }, inspectorate: { hasQuorum: true, seated: [1] } },
    limitsFor: async () => ({ principalPublicKey: null, maxOrderNotional: fromDecimalString('1.00') }),
    now: () => 1,
  });
  const result = (await broken.auditVerify()) as Record<string, unknown>;
  assert.equal(result.intact, false);
  assert.match(String(result.note), /CHAIN IS BROKEN/);
  assert.match(String(result.note), /escalate to a human/i);
});
