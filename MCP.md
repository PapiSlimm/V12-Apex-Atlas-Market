# Apex Atlas as an agent command centre — MCP, ACP, and what was refused

*Decision record. 15 October 2026.*

---

## 1. What "support MCP and ACP" was taken to mean

**MCP — Model Context Protocol.** Apex now *is* an MCP server. An agent client
reaches in over `POST /api/v1/mcp`, authenticated with the same API key and
scoped by the same five scopes as the REST surface. Implemented in
`server/mcp/`.

**ACP — this is ambiguous, and the ambiguity matters.** Three live protocols
use the initials:

| | What it is | Status in Apex |
| --- | --- | --- |
| **Agentic Commerce Protocol** (OpenAI/Stripe) | A buyer's agent pays a chosen merchant | **Already implemented** — `server/market/interop.ts`, imported as *evidence of authorisation, never authority* |
| **Agent Client Protocol** (Zed) | Agent ↔ editor/client, JSON-RPC over stdio | Not implemented. Largely redundant here — the MCP surface is how clients drive Apex |
| **Agent Communication Protocol** (BeeAI/IBM) | Agent ↔ agent messaging | Not implemented |

Since this codebase already means *Agentic Commerce Protocol* by ACP, that
reading was taken: the MCP surface exposes the existing ACP/AP2 interop rather
than adding a second thing called ACP. If you meant Zed's Agent Client
Protocol, say so — it is a small addition over the same catalogue, because the
hard part (deciding what an agent may touch) is already done.

---

## 2. The architecture, in one rule

> **Agents find. Principals bind.**

Every module in this market already enforces that. MCP is the boundary where it
is easiest to lose, because a tool list is a menu handed to a language model
and a model calls what it is offered. Expose `atlas_execute_trade` and every
connected client — including one whose prompt a stranger has influenced — holds
authority that mandates exist to bound. The guardrails would still be in the
code, and would simply have been routed around.

So the catalogue is three classes:

| Class | Count | What it can do |
| --- | --- | --- |
| **READ** | 7 | Observe. Changes nothing. |
| **PROPOSE** | 2 | Produce a draft or a proposal a principal must still sign. |
| **REFUSED** | 7 | Nothing. No scope buys them; no handler exists. |

### The refusals are data, not absent code

An unimplemented tool is indistinguishable from an oversight. A model that
cannot find a way to settle a trade tries six phrasings, then the REST API,
then tells the user Apex is broken. A model that calls `atlas_execute_trade`
and is told *settlement follows from two signatures and there is nothing to
call* stops, and reports something true.

Each refusal carries the rule it rests on and the human path:

```
atlas_sign_as_principal    a key Apex does not hold, held by a person who can bind
atlas_execute_trade        settlement follows two signatures; there is no "execute"
atlas_resolve_dispute      Article X §10.1 — no code path supplies a non-human resolver
atlas_grant_mandate        an agent that can widen its own mandate has no mandate
atlas_approve_capability   a capability approving capabilities closes the loop
atlas_certify_release      §13.5 — an Inspector General is never an agent
atlas_adopt_amendment      §12.1 — agents have no vote and no voice
```

A refusal returns a **successful** JSON-RPC response whose content says no.
Returning `-32601 method not found` would tell a model the tool might exist
elsewhere, and it would go looking.

### The sanitising boundary

`listing-safety.ts` exists because an agent reads listings written by
counterparties and uses that text to decide what to buy. **An MCP tool result
is the same text reaching the same model through a different door — and with
more authority, because a tool result reads as the system speaking rather than
as quoted user content.**

Every capability declares `carriesForeignText`. Those results pass through the
same neutralising frame the market boundary uses. A capability that reads a
listing and forgets to declare it fails a test.

---

## 3. mcpservers.org — what it actually is

**It is not ByteDance's.** The site carries no company, GitHub organisation or
maintainer attribution — only `© 2026 mcpservers.org` and a contact address.
Some listings are marked *sponsored*. It lists **9,800+ servers** across
Development, Productivity, Database, Search, Web Scraping, File System, Version
Control, Communication, Cloud Service, Cloud Storage, Marketing, Finance,
Design, Memory and Other.

It tags some entries **"official"** — Chrome DevTools, Context7, GitHub,
Playwright, Firecrawl, Supabase, Cloudflare, Exa, Blender and others — **but
does not explain how that label is verified.**

### Why "apply any and all" is the one instruction not followed

An unattributed directory, 9,800 entries deep, with an unverified trust badge,
is a supply-chain inventory — not an allowlist. Installing from it wholesale
into a system that settles money between companies would:

- hand arbitrary third-party code the credentials Apex holds;
- add 9,800 prompt-injection surfaces to a decision-making system;
- directly contradict the standing instruction **"do not integrate all keys —
  there is a division of guardrails and governance"**.

The selection below is deliberately small. Each entry says what it buys and
what it costs.

---

## 4. Selected — adopt

These attach to **operator-side agents**, not to the trading path. None
receives an Apex signing key, and none can reach the market engine.

| Server | Why | Constraint |
| --- | --- | --- |
| **Filesystem** (reference impl.) | Artefact handling during review and release prep | Scoped to one working directory. Never the repo root, never `constitution/` |
| **Git** (reference impl.) | Read history during a release review | Read-only. No commit, no push |
| **Time** (reference impl.) | Timezone-correct reasoning over settlement windows | No I/O, no risk |
| **Memory** (reference impl.) | Carry operator context across a long review | Local store. Never tenant data |
| **Sequential Thinking** (reference impl.) | Structure a multi-step review | No I/O |
| **GitHub** (official, GitHub) | PR and issue context during review | A **separate** read-scoped token. Not the deploy token, not `repo:write` |
| **Playwright** or **Chrome DevTools** (official) | Drive the web surface for verification — this is how the film autoplay path was proved | Sandboxed browser. No Apex credentials in the profile |
| **Exa** (official) | Research during diligence | Output is untrusted web text → must pass the same neutralising frame as a listing |

**The rule that governs all eight:** anything returning text an outsider wrote
is foreign text, and foreign text goes through `renderForAgent()` before a
model sees it. That is not optional and is not a per-server decision.

---

## 5. Refused — and why

| Refused | Reason |
| --- | --- |
| **Database servers pointed at Apex's own DB** (Supabase, Postgres MCP, …) | Would route around row-level security, the constitutional engine and the audit chain. Every guarantee in this system assumes writes arrive through the engine. A direct SQL tool is a second front door with no gate |
| **Any Finance-category server** | Apex is not a securities, commodities or crypto broker and will not become one through a tool call. Settlement here is two signatures, not an API |
| **Cloud-control servers with write** (Railway, Cloudflare, cloud storage) | Infrastructure mutation driven by a model prompt. The blast radius is the deployment |
| **Communication servers** (Slack, email, messaging) | An agent that can message counterparties can negotiate outside the mandate and outside the record. Negotiation belongs in proposals, where it is signed and auditable |
| **Everything else in the directory** | Unattributed source, unverified "official" badge, and no review. The default for a system that holds other companies' money is no |
| **The "install any and all" posture itself** | See §3 |

**Anything moved from refused to adopted is a reviewed change to this file.**
That is the whole mechanism — the list is the control.

---

## 6. Wiring it up

Mount beside the existing external routes, behind the **same** authentication —
so an MCP caller is authenticated and scoped exactly like a REST caller,
because it is the same caller with a different client:

```ts
import express from 'express';
import { mcpHandler, MCP_ROUTE } from './server/mcp/server';

app.post(
  MCP_ROUTE.path,                 // POST /api/v1/mcp
  external.authenticate,          // same API key, same scopes, same rate limit
  express.json({ limit: '256kb' }),
  mcpHandler((req) => commandCentrePort(req.externalKey!.tenantId)),
);
```

`commandCentrePort` implements `CommandCentrePort` — nine methods, all read or
draft. **There is nothing in that interface that binds.** Adding a method that
does is a visible change to a type, reviewed as one.

Client config:

```json
{
  "mcpServers": {
    "apex-atlas": {
      "url": "https://v12-apex-atlas.onrender.com/api/v1/mcp",
      "headers": { "Authorization": "Bearer apex_<keyId>_<secret>" }
    }
  }
}
```

Issue that key with the **narrowest** scopes the client needs. A research
client wants `inventory:read`; it does not want `audit:read`.

---

## 7. Verification

22 tests in `tests/mcp.test.ts`, including exhaustive sweeps: every binding act
refused under every scope, every advertised capability reachable, every
unscoped call refused.

Mutations run, and two **survived first time** — both genuine test weaknesses,
now closed:

- `hasScope(ctx, null) → true` survived, because the refusal check runs first
  and the `null` arm is unreachable through the public path. Safe today, a
  loaded gun for whoever reorders those two checks. `hasScope` is now exported
  and asserted on its own terms.
- Blanking a refusal's `humanPath` survived, because `body.includes('')` is
  true of every string. The classic empty-string trap. Refusal text is now
  required to be substantial, not merely present.

One mutation still survives: mangling the opening clause of a refusal's
*reason* while leaving it long. No length assertion can tell that from an edit,
and asserting exact prose would make the suite brittle without making the
system safer. Recorded rather than papered over.

---

## 8. Still open

- `CommandCentrePort` has no implementation yet — the protocol layer, catalogue
  and boundary are done and tested against a fake. Binding the nine methods to
  the real store is the next commit.
- Rate limiting is per-key, shared with REST. A chatty MCP client and a REST
  integration on one key will contend. Split before any partner gets a key.
- If you meant Zed's **Agent Client Protocol**, it is not built. Say the word.

---

*V12 Apex Atlas · V12 Multimedia · Urban Visions Enterprises · Internal.*
