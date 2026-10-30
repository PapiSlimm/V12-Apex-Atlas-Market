/**
 * Is the Inspectorate a body, or a number?
 *
 * `inspectorate.json` is a register of public keys, and the engine counts it.
 * Counting is the easy half. §13.4 refuses every release below quorum, §13.2
 * requires unanimity for anything entrenched or critical, and the document
 * calls self-certification catastrophic — and every one of those rules assumes
 * the thing the register CANNOT express: that the seats are held by different
 * people.
 *
 * Three seats whose private keys all live on one laptop satisfy quorum, pass
 * unanimity, and make self-certification the normal case. The boot log would
 * say `Inspectorate 3/3 seated` and mean nothing by it. That is the failure
 * this module exists to make visible: not a seat register that is wrong, but
 * one that is RIGHT and hollow.
 *
 * WHAT THIS CAN AND CANNOT DO
 * ---------------------------
 * It cannot prove custody. No file can: a public key says what can verify a
 * signature, never who is holding the other half. Attestation of custody is a
 * human process — three people, three devices, three separate enrolments —
 * and software's honest role is to say when the register plainly did not come
 * from one.
 *
 * So this reports EVIDENCE, not verdicts, with one exception. Two seats
 * sharing a public key is not evidence of anything; it is one voter counted
 * twice, and it makes the quorum arithmetic false rather than doubtful. That
 * refuses the boot.
 */

export interface SeatRecord {
  id: string;
  name: string;
  kind: string;
  publicKey: string;
  seatedAt: number;
}

export type SeatSeverity = 'fatal' | 'serious' | 'info';

export interface SeatFinding {
  severity: SeatSeverity;
  code: 'duplicate_key' | 'duplicate_id' | 'co_generated' | 'single_custodian_risk';
  citation: string;
  detail: string;
  /** What a person does about it. A finding without a path is just a complaint. */
  remedy: string;
}

/**
 * Seats registered inside this window were, as a practical matter, created by
 * one process in one sitting.
 *
 * Fifteen minutes is deliberately generous. Three people enrolling together in
 * a room — which is a perfectly good ceremony — will take longer than this
 * between them, because each has to generate a key on their own device and
 * read it across. Anything tighter than a quarter of an hour across the whole
 * register did not involve three devices.
 */
const CO_GENERATION_WINDOW_MS = 15 * 60 * 1000;

/**
 * Below this, the register was written by a script in one breath. Separated
 * from the window above because the two say different things: the window says
 * "probably one sitting", a sub-minute spread says "certainly one run".
 */
const SCRIPTED_RUN_MS = 60 * 1000;

export function assessSeatRegister(inspectors: readonly SeatRecord[]): SeatFinding[] {
  const findings: SeatFinding[] = [];
  if (inspectors.length === 0) return findings;

  // ---- Fatal: the arithmetic is false ------------------------------------
  const byKey = new Map<string, string[]>();
  const byId = new Map<string, number>();
  for (const i of inspectors) {
    byKey.set(i.publicKey, [...(byKey.get(i.publicKey) ?? []), i.id]);
    byId.set(i.id, (byId.get(i.id) ?? 0) + 1);
  }

  for (const [key, ids] of byKey) {
    if (ids.length > 1) {
      findings.push({
        severity: 'fatal',
        code: 'duplicate_key',
        citation: '§13.2 / §13.4',
        detail:
          `Seats ${ids.join(', ')} share one public key (…${key.slice(-12)}). That is one voter ` +
          'counted ' + ids.length + ' times. Quorum and unanimity are both computed from the seat ' +
          'count, so this does not weaken the Inspectorate — it makes its arithmetic false.',
        remedy: 'Give each seat its own key, or remove the duplicate seats. The count must equal the voters.',
      });
    }
  }

  for (const [id, count] of byId) {
    if (count > 1) {
      findings.push({
        severity: 'fatal',
        code: 'duplicate_id',
        citation: '§13.4',
        detail: `Seat id "${id}" appears ${count} times. A seat is addressed by id; two cannot share one.`,
        remedy: 'Give every seat a distinct id.',
      });
    }
  }

  // ---- Evidence: the register may be one person --------------------------
  const times = inspectors.map((i) => i.seatedAt).filter((t) => Number.isFinite(t));
  if (times.length === inspectors.length && inspectors.length > 1) {
    const spread = Math.max(...times) - Math.min(...times);

    if (spread < SCRIPTED_RUN_MS) {
      findings.push({
        severity: 'serious',
        code: 'single_custodian_risk',
        citation: '§13.2 — unanimity; self-certification is catastrophic',
        detail:
          `All ${inspectors.length} seats were registered within ${(spread / 1000).toFixed(3)} seconds ` +
          'of each other. Three keys cannot be generated on three devices by three people in under a ' +
          'minute, so one process made all of them — and whoever ran it held every private key at ' +
          'once. While that is true, unanimity is one signature wearing three hats and ' +
          'self-certification is not a risk but the default. Quorum reports healthy throughout.',
        remedy:
          'Re-seat: each Inspector generates a key on their own device and supplies only the public ' +
          'half. Until then, treat every certificate this Inspectorate issues as single-signed.',
      });
    } else if (spread < CO_GENERATION_WINDOW_MS) {
      findings.push({
        severity: 'info',
        code: 'co_generated',
        citation: '§13.2',
        detail:
          `All ${inspectors.length} seats were registered within ${(spread / 60000).toFixed(1)} minutes. ` +
          'That is consistent with a genuine joint enrolment ceremony, and also with one person ' +
          'working quickly. It is recorded, not judged.',
        remedy: 'If this was a joint ceremony, nothing to do. If it was not, re-seat on separate devices.',
      });
    }
  }

  return findings;
}

/** One line per finding, for the boot log. Fatal first — it decides the boot. */
export function renderSeatFindings(findings: readonly SeatFinding[]): string[] {
  const order: SeatSeverity[] = ['fatal', 'serious', 'info'];
  return [...findings]
    .sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity))
    .map((f) => `[constitution] ${f.severity.toUpperCase()} ${f.code} (${f.citation}) — ${f.detail} ${f.remedy}`);
}

export const hasFatal = (findings: readonly SeatFinding[]): boolean =>
  findings.some((f) => f.severity === 'fatal');
