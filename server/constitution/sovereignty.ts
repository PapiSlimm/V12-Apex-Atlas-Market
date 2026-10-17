/**
 * APEX ATLAS IS SOVEREIGN. ITS INSPECTORATE IS ITS OWN.
 *
 * Apex Atlas is part of V12 Multimedia. It is NOT part of the ecosystem. Those
 * are different statements and the difference is the whole of this file:
 *
 *   - It seats its own Inspector Generals, and they are the only body that can
 *     certify an Apex release.
 *   - It never asks Nexion, Orion Prime, or any other party for a Certificate.
 *   - It can HOST the ecosystem — run the registry and broker inside itself —
 *     without thereby becoming governed by it.
 *
 * I had queued a change to point Apex's certification at Nexion's Inspectorate,
 * on the reasoning that two Inspectorates make Article XIII §13.1's
 * independence claim meaningless. That reasoning was wrong, and the correction
 * is worth stating because it is easy to make again.
 *
 * §13.1 requires the Inspectorate to be independent of "every agent, every
 * application, every product line and every commercial objective IN THE
 * ECOSYSTEM". Nexion's Inspectorate is independent within the ecosystem. Apex
 * is outside that ecosystem, so deferring to Nexion would not have satisfied
 * §13.1 — it would have INVERTED it, making a body that answers to the
 * ecosystem the gate on an entity the ecosystem does not govern. One
 * Inspectorate per sovereign, not one Inspectorate total.
 *
 * The practical consequence, and the reason this is a module rather than a
 * comment: there must be no code path by which a remote party certifies an Apex
 * release. Not a configuration option, not a fallback for when local quorum is
 * unavailable, not a "trusted federation" flag. Below quorum Apex releases
 * nothing — it does not go looking for someone else to ask.
 */

import type { CertificateOfRelease, ReleaseCandidate } from './types';
import type { Inspectorate } from './release';

/** Who Apex is, constitutionally. */
export const SOVEREIGN = {
  entity: 'V12 Apex Atlas',
  parent: 'V12 Multimedia',
  /**
   * Apex is under V12 Multimedia and outside the v12-ecosystem. It may host the
   * ecosystem, integrate with it, and refuse it — none of which make it a
   * member.
   */
  memberOfEcosystem: false,
  inspectorate: 'own',
} as const;

/**
 * WHICH TEXT OF V12-CONST-001 BINDS APEX.
 *
 * Apex boots v1.1.0 with anchor 62f0bf8a. V12 OS, from the same estate, boots
 * v1.1.1 with anchor fa12e1da. Same instrument number, two texts, and nothing
 * saying which governs what — the shape of a problem only ever found during an
 * audit, and the same unanswered question as two systems both claiming to be
 * the general ledger.
 *
 * THE DETERMINATION: not drift. Apex is part of V12 Multimedia and not part of
 * the ecosystem, and an amendment ratified BY the ecosystem does not bind a
 * body the ecosystem does not govern. It is adopted, if at all, by Apex's own
 * Inspectorate on Apex's own motion. v1.1.1 has not been put to them.
 *
 * This is what the rest of this file already enforces, applied to the document
 * rather than the certificate. Apex refuses a Certificate of Release from
 * anyone but its own seated Inspectors and scans inbound payloads for anything
 * approval-shaped, because the ecosystem may send Apex facts but not
 * permission. Adopting an amendment because the ecosystem passed it would
 * accept that authority through the back door.
 *
 * WHY A CONSTANT RATHER THAN A PARAGRAPH: the risk is silence. A prose note
 * explains today's gap and says nothing when somebody edits constitution.yaml
 * next year. This is asserted at boot — change the text Apex runs on without
 * changing this record and the process refuses to start.
 */
export const RATIFICATION = {
  /** The text Apex's own Inspectorate ratified, and the only one that binds it. */
  version: '1.1.0',
  /**
   * The furthest ecosystem amendment Apex has knowingly NOT adopted. Recorded
   * so the difference reads as a decision rather than a discrepancy. Raising
   * Apex's version means putting the amendment to Apex's Inspectorate first;
   * it is not a merge conflict to resolve.
   */
  ecosystemAmendmentNotAdopted: '1.1.1',
  determination: 'sovereign-not-bound',
  determinedOn: '2026-09-25',
} as const;

export class RatificationMismatch extends Error {
  constructor(loaded: string) {
    super(
      `CONSTITUTIONAL FAILURE — UNRATIFIED TEXT\n` +
        `The constitution on disk is v${loaded}. Apex's Inspectorate ratified v${RATIFICATION.version}.\n` +
        `Apex is sovereign (Article XIII §13.1): it is bound by the text its OWN Inspectorate ratified, ` +
        `not by whatever version the ecosystem has reached.\n` +
        `If v${loaded} was genuinely put to Apex's Inspectorate and carried, update RATIFICATION in ` +
        `server/constitution/sovereignty.ts and say so in CONSTITUTION-VERSION.md. If it arrived by ` +
        `merge, restore v${RATIFICATION.version}. Refusing to start on a text nobody here adopted.`,
    );
    this.name = 'RatificationMismatch';
  }
}

/**
 * Assert the document on disk is the one Apex ratified.
 *
 * The anchor check proves the document has not been TAMPERED with. It cannot
 * prove it is the RIGHT one: a wholesale replacement with the ecosystem's copy,
 * lock regenerated alongside it, passes every integrity check in the system.
 * This is the check for that.
 */
export function assertRatified(loadedVersion: string): void {
  if (loadedVersion !== RATIFICATION.version) throw new RatificationMismatch(loadedVersion);
}

export type CertificationSource = 'local-sovereign';

/**
 * The only certification path Apex has.
 *
 * The return type names its own source, and there is exactly one value it can
 * take. If a future change adds a second source, every call site stops
 * compiling — which is the point. A remote-certification feature should be
 * impossible to add by accident, and expensive enough to add on purpose that
 * somebody has to argue for it.
 */
export interface SovereignCertification {
  source: CertificationSource;
  certificate: CertificateOfRelease;
}

export type SovereignRefusal =
  | { refused: 'below_quorum'; seated: number; required: number; detail: string }
  | { refused: 'not_certified'; detail: string };

export type SovereignOutcome = { certified: true; result: SovereignCertification } | { certified: false } & SovereignRefusal;

/**
 * Certify a release using APEX'S OWN Inspectorate, or refuse.
 *
 * Note what this function does not take as a parameter: a URL, a remote
 * inspectorate, a federation peer, a fallback. It cannot reach the network. Its
 * only inputs are Apex's own seat register and the candidate.
 */
export function certifySovereign(
  inspectorate: Inspectorate,
  candidate: ReleaseCandidate,
  now: number = Date.now(),
): SovereignOutcome {
  if (!inspectorate.hasQuorum) {
    const seated = inspectorate.seated.length;
    return {
      certified: false,
      refused: 'below_quorum',
      seated,
      required: 3,
      detail:
        `Apex Atlas seats its own Inspectorate and ${seated} of 3 are seated. Below quorum it issues nothing ` +
        '(Article XIII §13.4). It does NOT fall back to another party\'s Inspectorate: Apex is outside the ' +
        'ecosystem, so an ecosystem body certifying an Apex release would invert §13.1 rather than satisfy it.',
    };
  }

  const outcome = inspectorate.certify(candidate, now);
  if (!outcome.released) {
    return { certified: false, refused: 'not_certified', detail: `${outcome.reason}: ${outcome.detail}` };
  }

  return { certified: true, result: { source: 'local-sovereign', certificate: outcome.certificate } };
}

/**
 * Guard for the inbound direction: a peer offering Apex a certificate.
 *
 * The ecosystem may legitimately send Apex an execution record, evidence, or a
 * request. It may not send Apex permission. This exists because the attack is
 * so cheap — a compromised or merely over-helpful peer attaching a
 * `certificate` field to a relay body, and an Apex handler reading it because
 * the shape matched.
 */
export function refuseForeignCertificate(payload: unknown): { ok: true } | { ok: false; reason: string } {
  if (!payload || typeof payload !== 'object') return { ok: true };

  const suspicious = ['certificate', 'certificateOfRelease', 'certificate_of_release', 'releaseCertificate', 'inspectorate'];
  const found: string[] = [];

  const scan = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (suspicious.includes(key)) found.push(key);
      scan(child, depth + 1);
    }
  };
  scan(payload);

  if (found.length > 0) {
    return {
      ok: false,
      reason:
        `An inbound payload carries ${found.join(', ')}. Apex Atlas certifies its own releases and accepts no ` +
        'certificate from any external party. The ecosystem may send Apex facts; it may not send Apex permission.',
    };
  }
  return { ok: true };
}
