# Which text of V12-CONST-001 binds Apex Atlas

**Determination: Apex runs on v1.1.0 by right, not by drift.**

*Recorded 25 September 2026. Owner: V12 Multimedia. Applies to: V12 Apex Atlas.*

---

## The observation

Apex boots `V12-CONST-001 v1.1.0`, anchor `62f0bf8a…`. V12 OS, from the same
estate, boots `v1.1.1`, anchor `fa12e1da…`. Same instrument number, two texts,
two anchors — and until this file, nothing stating which governs what.

That is the shape of a problem only ever discovered during an audit, and the
same unanswered question as two systems both claiming to be the general
ledger: both internally consistent, both verifying cleanly against their own
locks, quietly disagreeing, nobody able to say which is wrong.

## The determination

**It is not drift.** Apex Atlas is part of V12 Multimedia and is **not** part
of the v12-ecosystem. An amendment ratified *by the ecosystem* does not bind a
body the ecosystem does not govern. It is adopted, if at all, by **Apex's own
Inspectorate**, on Apex's own motion. Amendment **v1.1.1** — the agent
activity-reporting duty — has not been put to them.

This is the principle the rest of `sovereignty.ts` already enforces, applied to
the *document* rather than the *certificate*. Apex refuses a Certificate of
Release from anyone but its own seated Inspectors, and scans inbound payloads
for anything approval-shaped, because the ecosystem may send Apex **facts** but
may not send Apex **permission**. Adopting an amendment merely because the
ecosystem passed it would accept that same authority through the back door.

> §13.1 requires the Inspectorate to be independent of every application **in
> the ecosystem**. Nexion's is independent *within* it. Apex sits outside. One
> Inspectorate per sovereign — and by the same reasoning, one ratified text.

## What this costs, stated plainly

v1.1.1 is the rule that an agent which acts without reporting is not governed.
It is a good rule. Apex runs agents that trade, and is not currently bound by
it. The answer is not to inherit it by accident — it is for **Apex's
Inspectorate to consider an equivalent duty on its own motion**. An agenda
item, not a merge. **Recorded here as open.**

## How the record stays honest

| Mechanism | Where | Effect |
| --- | --- | --- |
| `RATIFICATION` | `server/constitution/sovereignty.ts` | Declares the ratified version, the amendment knowingly not adopted, the determination and its date |
| `assertRatified()` | called at boot in `constitution/index.ts` | The process **refuses to start** if the document on disk is not that text |
| Boot log line | every start | States the position, so the difference from V12 OS reads as a decision |
| 5 tests | `tests/sovereignty-external.test.ts` | Assert the YAML and the constant agree, an unratified text throws, and the refusal names what is authoritative |

The anchor check already proved the document was not **tampered** with. It
could never prove it was the **right** one: a wholesale replacement with the
ecosystem's copy, lock regenerated alongside it, passes every integrity check
in the system. `assertRatified()` is the check for that.

Bumping `constitution.yaml` alone fails the boot assertion. Bumping
`RATIFICATION` alone fails it too. Both must move together — which forces the
change through a person who has to come back here and write down why.

## To adopt a future amendment

1. Put it to Apex's seated Inspectorate. Quorum is 3; below quorum Apex
   certifies nothing and does not go looking for somebody else to ask.
2. Record the determination and its date in this file.
3. Update `constitution/constitution.yaml` **and** `RATIFICATION` in the same
   commit, and regenerate `constitution.lock`.
4. `npm test` — the ratification tests fail loudly if any of the three disagree.

Doing step 3 without steps 1 and 2 produces a service that will not boot. That
is deliberate.

---

*V12 Apex Atlas · V12 Multimedia · Urban Visions Enterprises · Internal.*
