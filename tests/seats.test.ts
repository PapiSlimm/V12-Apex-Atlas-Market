/**
 * The seat register — counting seats versus having a body.
 *
 * These defend one idea: `3/3 seated` can be true of a register that is one
 * person holding three keys, and every rule that matters (§13.2 unanimity,
 * self-certification being catastrophic) assumes it is not. Software cannot
 * prove custody. It can refuse to report a hollow register as health.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { assessSeatRegister, renderSeatFindings, hasFatal, type SeatRecord } from '../server/constitution/seats';

const seat = (over: Partial<SeatRecord> = {}): SeatRecord => ({
  id: 'ig-1',
  name: 'Inspector General I',
  kind: 'human',
  publicKey: 'KEY-1',
  seatedAt: 1_000_000,
  ...over,
});

const MIN = 60 * 1000;

test('an empty register produces no findings — nobody seated is a gate, not a fault', () => {
  assert.deepEqual(assessSeatRegister([]), []);
});

test('two seats sharing one public key is FATAL — the count no longer equals the voters', () => {
  const findings = assessSeatRegister([
    seat({ id: 'ig-1', publicKey: 'SAME' }),
    seat({ id: 'ig-2', publicKey: 'SAME', seatedAt: 1_000_000 + 40 * MIN }),
    seat({ id: 'ig-3', publicKey: 'OTHER', seatedAt: 1_000_000 + 80 * MIN }),
  ]);
  const fatal = findings.filter((f) => f.severity === 'fatal');
  assert.equal(fatal.length, 1);
  assert.equal(fatal[0].code, 'duplicate_key');
  assert.ok(hasFatal(findings));
  // It must name both seats — a fatal the operator cannot locate is a riddle.
  assert.match(fatal[0].detail, /ig-1/);
  assert.match(fatal[0].detail, /ig-2/);
});

test('the duplicate-key finding never prints the whole public key', () => {
  const findings = assessSeatRegister([
    seat({ id: 'a', publicKey: 'SUPERSECRETLOOKINGKEYMATERIAL' }),
    seat({ id: 'b', publicKey: 'SUPERSECRETLOOKINGKEYMATERIAL', seatedAt: 1_000_000 + 40 * MIN }),
  ]);
  // A public key is not a secret, but log lines get pasted into tickets and
  // the habit of echoing key material whole is the one worth not having.
  assert.equal(findings[0].detail.includes('SUPERSECRETLOOKINGKEYMATERIAL'), false);
  assert.match(findings[0].detail, /…/);
});

test('a repeated seat id is FATAL — a seat is addressed by id', () => {
  const findings = assessSeatRegister([
    seat({ id: 'ig-1', publicKey: 'K1' }),
    seat({ id: 'ig-1', publicKey: 'K2', seatedAt: 1_000_000 + 40 * MIN }),
  ]);
  assert.ok(findings.some((f) => f.code === 'duplicate_id' && f.severity === 'fatal'));
});

test('seats registered inside a minute are SERIOUS — one process held every private key', () => {
  const findings = assessSeatRegister([
    seat({ id: 'ig-1', publicKey: 'K1', seatedAt: 1_000_000 }),
    seat({ id: 'ig-2', publicKey: 'K2', seatedAt: 1_000_543 }),
    seat({ id: 'ig-3', publicKey: 'K3', seatedAt: 1_001_062 }),
  ]);
  const risk = findings.find((f) => f.code === 'single_custodian_risk');
  assert.ok(risk, 'a sub-minute spread must be reported');
  assert.equal(risk!.severity, 'serious');
  // Serious, NOT fatal: it is evidence, not proof, and a market that will not
  // boot on evidence cannot be operated.
  assert.equal(hasFatal(findings), false);
  assert.match(risk!.detail, /1\.062 seconds/);
  assert.match(risk!.remedy, /own device/);
});

test('this repo\'s own seat register trips the check — it is the live example', () => {
  // Guards against someone "fixing" the thresholds until the real register
  // passes. If the committed register ever becomes genuinely multi-custodian
  // this test should be changed deliberately, with the ceremony recorded.
  const file = path.resolve(process.cwd(), 'constitution', 'inspectorate.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { inspectors: SeatRecord[] };
  const findings = assessSeatRegister(raw.inspectors);
  assert.equal(hasFatal(findings), false, 'the shipped register must at least be arithmetically sound');
  assert.ok(
    findings.some((f) => f.code === 'single_custodian_risk'),
    'the shipped register was seated in 1.062s and must still report single-custodian risk',
  );
});

test('a spread of minutes is INFO — a joint ceremony looks like this too', () => {
  const findings = assessSeatRegister([
    seat({ id: 'ig-1', publicKey: 'K1', seatedAt: 1_000_000 }),
    seat({ id: 'ig-2', publicKey: 'K2', seatedAt: 1_000_000 + 4 * MIN }),
    seat({ id: 'ig-3', publicKey: 'K3', seatedAt: 1_000_000 + 9 * MIN }),
  ]);
  const co = findings.find((f) => f.code === 'co_generated');
  assert.ok(co);
  assert.equal(co!.severity, 'info');
  // It must NOT claim to know which it was.
  assert.match(co!.detail, /recorded, not judged/);
});

test('seats registered over hours produce no custody finding at all', () => {
  const findings = assessSeatRegister([
    seat({ id: 'ig-1', publicKey: 'K1', seatedAt: 1_000_000 }),
    seat({ id: 'ig-2', publicKey: 'K2', seatedAt: 1_000_000 + 3 * 60 * MIN }),
    seat({ id: 'ig-3', publicKey: 'K3', seatedAt: 1_000_000 + 30 * 60 * MIN }),
  ]);
  assert.deepEqual(findings, []);
});

test('a single seat is never reported as co-generated — there is nothing to compare', () => {
  assert.deepEqual(assessSeatRegister([seat()]), []);
});

test('fatal findings sort ahead of everything else in the boot log', () => {
  const lines = renderSeatFindings(
    assessSeatRegister([
      seat({ id: 'ig-1', publicKey: 'SAME', seatedAt: 1_000_000 }),
      seat({ id: 'ig-2', publicKey: 'SAME', seatedAt: 1_000_100 }),
    ]),
  );
  assert.match(lines[0], /^\[constitution\] FATAL/);
});

test('a malformed seatedAt disables the timing check rather than guessing', () => {
  const findings = assessSeatRegister([
    seat({ id: 'ig-1', publicKey: 'K1', seatedAt: Number.NaN }),
    seat({ id: 'ig-2', publicKey: 'K2', seatedAt: 1_000_100 }),
  ]);
  // No timing finding — but the arithmetic checks still ran.
  assert.equal(findings.some((f) => f.code === 'single_custodian_risk' || f.code === 'co_generated'), false);
  assert.equal(hasFatal(findings), false);
});
