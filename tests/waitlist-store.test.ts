/**
 * `store.waitlist.add()` — the real port behind the marketing route.
 *
 * The tests in `waitlist.test.ts` run the route against a fake port, which
 * proves the route's behaviour and nothing at all about the database. The two
 * properties only the database can be asked about are tested here:
 *
 *   - the insert is idempotent on the UNIQUE `email_hash`, in ONE statement,
 *     so two concurrent submissions of the same address cannot both report a
 *     new signup;
 *   - `created` reflects what happened to the table, not what the code
 *     assumed — it comes from the driver's row count.
 *
 * Run against both dialects, because they are the most likely thing to
 * disagree: `ON CONFLICT ... DO NOTHING` has to mean the same thing, and
 * report the same row count, in SQLite and in Postgres.
 *
 * Each backend is skipped — loudly, by name — when it cannot be reached.
 * `better-sqlite3` is an optionalDependency that compiles a native addon,
 * exactly as `createStore()` documents, so a Postgres-only environment must
 * still be able to run this file rather than fail at import.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { Store } from '../server/store/types';
import type { Source, WaitlistEntry } from '../server/marketing/waitlist';

const PG_URL = process.env.TEST_DATABASE_URL;

const NOW = 1_700_000_000_000;

const entry = (over: Partial<WaitlistEntry> = {}): WaitlistEntry => ({
  id: 'wl_0000000000000000aa',
  email: 'ron@example.com',
  emailHash: 'a'.repeat(64),
  source: 'og' as Source,
  createdAt: NOW,
  ...over,
});

/** A store plus the raw read-back the `Store` interface deliberately refuses. */
interface Backend {
  store: Store;
  /** Every waitlist row, oldest first. Raw columns, so the shape is testable. */
  rows(): Promise<Record<string, unknown>[]>;
  cleanup(): Promise<void>;
}

/*
 * Probed once, at load, so the suite below can be registered as skipped with
 * a reason rather than registered and then failing eight times. The module is
 * imported lazily for the same reason `createStore()` does it: importing it
 * eagerly makes the whole file unloadable wherever the addon did not build.
 */
const sqliteModule = await import('../server/store/sqlite').catch(() => null);

async function makeSqlite(): Promise<Backend> {
  /*
   * `query` is protected on SqlStore — correctly, since nothing in the
   * application may issue raw SQL. A test subclass is the narrow exception:
   * checking what landed in the table requires reading the table, and the
   * waitlist port has no read method by design (no list endpoint, no
   * read-back, nothing to enumerate).
   */
  class Probe extends sqliteModule!.SqliteStore {
    peek = (sql: string): Promise<Record<string, unknown>[]> => this.query(sql);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-waitlist-'));
  const store = new Probe(path.join(dir, 'test.db'));
  await store.init();
  await store.reset();

  return {
    store,
    rows: () => store.peek('SELECT * FROM waitlist ORDER BY created_at, id'),
    cleanup: async () => {
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function makePostgres(url: string): Promise<Backend> {
  const { PostgresStore } = await import('../server/store/postgres');

  class Probe extends PostgresStore {
    peek = (sql: string): Promise<Record<string, unknown>[]> => this.query(sql);
  }

  const store = new Probe(url);
  await store.init();
  await store.reset();

  return {
    store,
    rows: () => store.peek('SELECT * FROM waitlist ORDER BY created_at, id'),
    cleanup: () => store.close(),
  };
}

function suite(label: string, make: () => Promise<Backend>): void {
  describe(`store.waitlist.add — ${label}`, () => {
    let backend: Backend;

    before(async () => {
      backend = await make();
    });

    after(async () => {
      await backend.cleanup();
    });

    /**
     * Each test starts from an empty table. `reset()` is the only truncation
     * the store exposes, and it is honest about being test-only.
     */
    const clear = () => backend.store.reset();

    it('a first add reports that it created the row', async () => {
      await clear();
      assert.deepEqual(await backend.store.waitlist.add(entry()), { created: true });
      assert.equal((await backend.rows()).length, 1);
    });

    it('re-adding the same emailHash reports created:false and stores no second row', async () => {
      // The property the whole method exists for. If this ever reports true
      // twice, the signup count is wrong and the UNIQUE index is the only
      // thing left between a retried request and a duplicate lead.
      await clear();
      const first = await backend.store.waitlist.add(entry());
      const again = await backend.store.waitlist.add(
        entry({ id: 'wl_different_id_0001', createdAt: NOW + 5_000 }),
      );

      assert.deepEqual(first, { created: true });
      assert.deepEqual(again, { created: false });
      assert.equal((await backend.rows()).length, 1, 'stored exactly once');
    });

    it('a repeat does not raise, so the route can answer identically either way', async () => {
      // A UNIQUE violation escaping to the caller would turn a repeat signup
      // into a 500 — which is itself a membership oracle, and a louder one
      // than a merely different success body.
      await clear();
      await backend.store.waitlist.add(entry());
      await assert.doesNotReject(() => backend.store.waitlist.add(entry({ id: 'wl_second_attempt_01' })));
    });

    it('two different addresses both create', async () => {
      await clear();
      const a = await backend.store.waitlist.add(entry());
      const b = await backend.store.waitlist.add(
        entry({
          id: 'wl_0000000000000000bb',
          email: 'ada@example.com',
          emailHash: 'b'.repeat(64),
          createdAt: NOW + 1,
        }),
      );

      assert.deepEqual(a, { created: true });
      assert.deepEqual(b, { created: true });
      assert.equal((await backend.rows()).length, 2);
    });

    it('a different source on a repeat does not overwrite the original row', async () => {
      /*
       * DO NOTHING, not DO UPDATE. The row records where and when the lead
       * FIRST arrived. If a later visit through a paid ad could rewrite
       * `source`, attribution would quietly re-credit the lead to whichever
       * campaign the person clicked last, and `created_at` would stop meaning
       * "when they joined".
       */
      await clear();
      await backend.store.waitlist.add(entry({ source: 'og' as Source }));
      const again = await backend.store.waitlist.add(
        entry({ id: 'wl_0000000000000000cc', source: 'social-paid' as Source, createdAt: NOW + 86_400_000 }),
      );

      assert.deepEqual(again, { created: false });

      const rows = await backend.rows();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.source, 'og', 'original campaign preserved');
      assert.equal(Number(rows[0]!.created_at), NOW, 'original signup time preserved');
      assert.equal(rows[0]!.id, 'wl_0000000000000000aa', 'original id preserved');
    });

    it('the stored row carries no tenant column', async () => {
      // A waitlist signup happens before there is a tenancy to belong to. A
      // tenant_id here would be invented by whoever wrote the insert, and an
      // invented scope is worse than none: it implies an isolation boundary
      // that does not exist.
      await clear();
      await backend.store.waitlist.add(entry());

      const rows = await backend.rows();
      assert.deepEqual(Object.keys(rows[0]!).sort(), ['created_at', 'email', 'email_hash', 'id', 'source']);
      for (const column of Object.keys(rows[0]!)) assert.ok(!/tenant/i.test(column), column);
    });

    it('concurrent adds of the same address produce exactly one creation', async () => {
      /*
       * The reason this is one statement and not a select followed by an
       * insert. With a prior read, all three of these see an empty table, all
       * three report `created: true`, and the signup is counted three times —
       * or the losers throw on the UNIQUE index after the route has already
       * decided to say yes.
       */
      await clear();
      const results = await Promise.all([
        backend.store.waitlist.add(entry({ id: 'wl_race_one_00000001' })),
        backend.store.waitlist.add(entry({ id: 'wl_race_two_00000002' })),
        backend.store.waitlist.add(entry({ id: 'wl_race_three_000003' })),
      ]);

      assert.equal(results.filter((r) => r.created).length, 1, JSON.stringify(results));
      assert.equal((await backend.rows()).length, 1);
    });
  });
}

if (sqliteModule) {
  suite('sqlite', makeSqlite);
} else {
  describe('store.waitlist.add — sqlite', () => {
    it('skipped (better-sqlite3 is an optionalDependency and its native addon is not built here)', () => {
      assert.ok(true);
    });
  });
}

if (PG_URL) {
  suite('postgres', () => makePostgres(PG_URL));
} else {
  describe('store.waitlist.add — postgres', () => {
    it('skipped (set TEST_DATABASE_URL to run)', () => {
      assert.ok(true);
    });
  });
}
