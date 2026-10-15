/**
 * MCP over Apex's own HTTP surface.
 *
 * WHY THIS IS HAND-IMPLEMENTED
 * ----------------------------
 * The same reason `interop.ts` parses AP2 and ACP itself rather than taking a
 * library's word for them. Apex is the party that has to be right about what
 * crossed its boundary, and a dependency that silently accepts a shape Apex
 * would refuse moves that judgement into somebody else's release notes. The
 * server half of MCP is a small, fully specified JSON-RPC 2.0 surface —
 * `initialize`, `tools/list`, `tools/call` — and implementing it costs less
 * than auditing a transitive tree would.
 *
 * It also lets the transport be Apex's existing Express app, which means MCP
 * inherits the API-key scopes, the rate limiter and the constitutional engine
 * rather than running beside them. A second server on a second port with its
 * own auth is how two security models end up disagreeing.
 *
 * WHAT A CLIENT GETS
 * ------------------
 * `tools/list` advertises READ and PROPOSE only. A refused capability is never
 * offered — but it IS reachable, and calling it returns a structured refusal
 * naming the rule and the human path. That asymmetry is deliberate: a model
 * should not be tempted by a tool it cannot use, and should not be left
 * guessing when it tries one anyway.
 *
 * ERRORS VS REFUSALS
 * ------------------
 * A refusal is not a protocol error. `tools/call` on a refused capability
 * returns a successful JSON-RPC response whose CONTENT says no, with
 * `isError: true` per the MCP content convention. Returning -32601 "method not
 * found" would tell a model the tool might exist elsewhere, and it would go
 * looking.
 */

import type { Request, Response } from 'express';
import {
  ADVERTISED,
  CAPABILITIES,
  describeBoundary,
  findCapability,
  findRefusal,
  type Capability,
} from './catalogue';
import { renderForAgent } from '../market/listing-safety';
import type { Scope } from '../external/keys';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const SERVER_NAME = 'v12-apex-atlas';

// ---------------------------------------------------------------------------
// JSON-RPC
// ---------------------------------------------------------------------------

export interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export type RpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } };

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
} as const;

const ok = (id: string | number | null, result: unknown): RpcResponse => ({ jsonrpc: '2.0', id, result });

const err = (id: string | number | null, code: number, message: string, data?: unknown): RpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

/** MCP tool result content. `isError` is how a tool says no without failing the call. */
interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: 'text', text: body }],
  ...(isError ? { isError: true } : {}),
});

// ---------------------------------------------------------------------------
// The sanitising boundary
// ---------------------------------------------------------------------------

/**
 * A tool result is model context. Treat it like one.
 *
 * `listing-safety.ts` exists because an agent reads listings written by
 * counterparties it has never met and uses that text to decide what to buy.
 * An MCP result is the same text arriving at the same model through a
 * different door — and arriving with MORE authority, because a tool result
 * reads as the system speaking rather than as quoted user content.
 *
 * So anything a capability declares as `carriesForeignText` goes through the
 * same neutralisation the market boundary uses. A capability that forgets to
 * declare it is caught by a test, not by an incident.
 */
export function sanitiseResult(capability: Capability, payload: unknown): string {
  const body = JSON.stringify(payload, null, 2);
  if (!capability.carriesForeignText) return body;

  return renderForAgent(
    { 'tool-result': body },
    `mcp:${capability.name}`,
  );
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * What the host application supplies. Deliberately narrow: this module may
 * read and may draft, and there is nothing in this interface that binds.
 * Adding a method that does is a visible change to a type, reviewed as one.
 */
export interface CommandCentrePort {
  searchListings(q: { sku?: string; maxUnitPrice?: string; limit: number }): Promise<unknown>;
  inventoryPosition(q: { sku?: string }): Promise<unknown>;
  phantomSupply(): Promise<unknown>;
  tradeProvenance(q: { tradeId: string }): Promise<unknown>;
  mandateStatus(q: { mandateId: string }): Promise<unknown>;
  oversightReport(q: { from?: number; to?: number }): Promise<unknown>;
  auditVerify(): Promise<unknown>;
  draftOffer(q: { sku: string; quantity: number; unitPrice: string; description?: string }): Promise<unknown>;
  proposeTrade(q: {
    offerId: string;
    quantity: number;
    unitPrice: string;
    mandateId: string;
    rationale: string;
  }): Promise<unknown>;
}

export interface CallContext {
  /** Scopes carried by the presented API key. */
  scopes: readonly Scope[];
  port: CommandCentrePort;
}

/**
 * Exported so it can be tested on its own, which matters more than it looks.
 *
 * In the current call order a refused capability never reaches here — the
 * refusal check fires first. That makes the `null` arm unreachable today and
 * therefore invisible to every test that goes through handleToolCall: a
 * mutation flipping it to `return true` survived the whole suite. It is a
 * loaded gun pointed at whoever reorders these two checks. The arm has to be
 * correct on its own terms, and asserted on its own terms.
 */
export function hasScope(ctx: CallContext, needed: Scope | null): boolean {
  if (needed === null) return false; // refused capabilities: no scope buys them
  return ctx.scopes.includes(needed);
}

async function invoke(cap: Capability, args: Record<string, unknown>, ctx: CallContext): Promise<unknown> {
  const p = ctx.port;
  switch (cap.name) {
    case 'atlas_search_listings':
      return p.searchListings({
        sku: args.sku as string | undefined,
        maxUnitPrice: args.maxUnitPrice as string | undefined,
        limit: Math.min(Number(args.limit ?? 25) || 25, 100),
      });
    case 'atlas_inventory_position':
      return p.inventoryPosition({ sku: args.sku as string | undefined });
    case 'atlas_phantom_supply':
      return p.phantomSupply();
    case 'atlas_trade_provenance':
      return p.tradeProvenance({ tradeId: String(args.tradeId) });
    case 'atlas_mandate_status':
      return p.mandateStatus({ mandateId: String(args.mandateId) });
    case 'atlas_oversight_report':
      return p.oversightReport({
        from: args.from === undefined ? undefined : Number(args.from),
        to: args.to === undefined ? undefined : Number(args.to),
      });
    case 'atlas_audit_verify':
      return p.auditVerify();
    case 'atlas_draft_offer':
      return p.draftOffer({
        sku: String(args.sku),
        quantity: Number(args.quantity),
        unitPrice: String(args.unitPrice),
        description: args.description as string | undefined,
      });
    case 'atlas_propose_trade':
      return p.proposeTrade({
        offerId: String(args.offerId),
        quantity: Number(args.quantity),
        unitPrice: String(args.unitPrice),
        mandateId: String(args.mandateId),
        rationale: String(args.rationale),
      });
    default:
      // Unreachable: the caller resolved `cap` from the catalogue, and every
      // advertised capability has an arm above. A test asserts that.
      throw new Error(`no handler for advertised capability ${cap.name}`);
  }
}

export async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: CallContext,
): Promise<ToolResult> {
  const refusal = findRefusal(name);
  if (refusal) {
    return text(
      [
        `REFUSED: ${refusal.name}`,
        '',
        refusal.because,
        '',
        `What happens instead: ${refusal.humanPath}`,
        '',
        'This is not a missing feature and not a permissions problem. No API scope grants it and no handler',
        'exists. Report this to the user rather than looking for another route.',
      ].join('\n'),
      true,
    );
  }

  const cap = findCapability(name);
  if (!cap) {
    return text(
      `Unknown tool "${name}". Call tools/list for what this server offers.`,
      true,
    );
  }

  if (!hasScope(ctx, cap.scope)) {
    return text(
      `Your key does not carry the "${cap.scope}" scope required by ${cap.name}.`,
      true,
    );
  }

  try {
    const payload = await invoke(cap, args, ctx);
    return text(sanitiseResult(cap, payload));
  } catch (e) {
    // The message, never the stack: a stack from a financial system is a map.
    return text(`${cap.name} failed: ${(e as Error).message}`, true);
  }
}

export async function dispatch(req: RpcRequest, ctx: CallContext): Promise<RpcResponse | null> {
  const id = req.id ?? null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return err(id, RPC.INVALID_REQUEST, 'Not a JSON-RPC 2.0 request.');
  }

  switch (req.method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: '1.0.0' },
        instructions: describeBoundary(),
      });

    // Notifications carry no id and get no response.
    case 'notifications/initialized':
      return null;

    case 'ping':
      return ok(id, {});

    case 'tools/list':
      return ok(id, {
        tools: ADVERTISED.map((c) => ({
          name: c.name,
          description: c.description,
          inputSchema: c.input,
        })),
      });

    case 'tools/call': {
      const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params.name !== 'string') {
        return err(id, RPC.INVALID_PARAMS, 'tools/call requires a string "name".');
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      return ok(id, await handleToolCall(params.name, args, ctx));
    }

    default:
      return err(id, RPC.METHOD_NOT_FOUND, `Unsupported method "${req.method}".`);
  }
}

// ---------------------------------------------------------------------------
// Express binding
// ---------------------------------------------------------------------------

/**
 * One POST endpoint. Mount it behind the same key middleware the rest of
 * `/api/v1` uses, so an MCP caller is authenticated and scoped exactly like a
 * REST caller — because it is the same caller with a different client.
 */
export function mcpHandler(portFor: (req: Request) => CommandCentrePort) {
  return async (req: Request, res: Response): Promise<void> => {
    const body = req.body as unknown;

    const batch = Array.isArray(body) ? body : [body];
    if (batch.length === 0) {
      res.status(400).json(err(null, RPC.INVALID_REQUEST, 'Empty batch.'));
      return;
    }

    const scopes = ((req as Request & { externalKey?: { scopes: Scope[] } }).externalKey?.scopes ??
      []) as readonly Scope[];
    const ctx: CallContext = { scopes, port: portFor(req) };

    const out: RpcResponse[] = [];
    for (const one of batch) {
      if (typeof one !== 'object' || one === null) {
        out.push(err(null, RPC.INVALID_REQUEST, 'Request must be an object.'));
        continue;
      }
      const response = await dispatch(one as RpcRequest, ctx);
      if (response) out.push(response);
    }

    // All-notification batches get 202 with no body, per JSON-RPC.
    if (out.length === 0) {
      res.status(202).end();
      return;
    }
    res.json(Array.isArray(body) ? out : out[0]);
  };
}

/** Advertised for discovery, kept in step with the catalogue by a test. */
export const MCP_ROUTE = {
  method: 'POST',
  path: '/api/v1/mcp',
  description: `Model Context Protocol ${MCP_PROTOCOL_VERSION}. ${ADVERTISED.length} tools; ` +
    `${CAPABILITIES.length - ADVERTISED.length} capabilities refused by construction.`,
} as const;
