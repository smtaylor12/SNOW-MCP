import { z } from 'zod';
import { acceptedContent, inputRequired, inputResponse, type InputRequiredResult } from '@modelcontextprotocol/server';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CallContext } from './types.js';

const ConfirmSchema = z.object({
  confirm: z.boolean().describe('Tick to go ahead'),
});

export interface ChangePreview {
  /** e.g. "Resolve INC0010023" */
  action: string;
  /** record being changed, e.g. "INC0010023 - Email down for sales" (omit for creates) */
  record?: string;
  /** field -> { from, to }. For creates, `from` is omitted. */
  changes: Record<string, { from?: string; to: string }>;
}

export function describePreview(p: ChangePreview): string {
  const lines = [p.action + (p.record ? ` on ${p.record}` : '') + '?'];
  for (const [field, c] of Object.entries(p.changes)) {
    const to = c.to.length > 300 ? c.to.slice(0, 300) + '…' : c.to;
    lines.push(c.from !== undefined ? `• ${field}: "${c.from}" → "${to}"` : `• ${field}: "${to}"`);
  }
  return lines.join('\n');
}

export type ConfirmOutcome =
  | { status: 'confirmed' }
  | { status: 'ask'; result: InputRequiredResult | Record<string, unknown> }
  | { status: 'declined'; message: string };

// Per-process secret: tokens die with the server and can't be forged by the model.
const SECRET = randomBytes(32);
const TOKEN_TTL_MS = 10 * 60_000;
/** Tokens already spent, keyed by token, valued by expiry. A token works once. */
const usedTokens = new Map<string, number>();

/** Marks a valid token as used. Returns false if it was already spent. */
export function consumeConfirmToken(token: string, now = Date.now()): boolean {
  for (const [t, exp] of usedTokens) if (exp < now) usedTokens.delete(t);
  if (usedTokens.has(token)) return false;
  const expires = parseInt(token.split('.')[0] ?? '', 36);
  usedTokens.set(token, Number.isFinite(expires) ? expires : now + TOKEN_TTL_MS);
  return true;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

function sign(tool: string, args: unknown, expires: number): string {
  return createHmac('sha256', SECRET).update(`${tool}|${expires}|${stable(args)}`).digest('base64url').slice(0, 32);
}

export function issueConfirmToken(tool: string, args: unknown, now = Date.now()): string {
  const expires = now + TOKEN_TTL_MS;
  return `${expires.toString(36)}.${sign(tool, args, expires)}`;
}

export function checkConfirmToken(token: string, tool: string, args: unknown, now = Date.now()): boolean {
  const [exp36, sig] = token.split('.');
  const expires = parseInt(exp36 ?? '', 36);
  if (!sig || !Number.isFinite(expires) || expires < now) return false;
  const want = Buffer.from(sign(tool, args, expires));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Writes need a yes. On the first call this returns an input-required result that makes the
 * client show the preview and ask the user. The client retries the same call with the answer,
 * and on that retry we return 'confirmed' (or 'declined').
 *
 * Usage in a handler:
 *   const c = confirmWrite(call, preview);
 *   if (c.status === 'ask') return c.result;
 *   if (c.status === 'declined') return { done: false, message: c.message };
 *   ... do the write ...
 */
export function confirmWrite(call: CallContext, preview: ChangePreview): ConfirmOutcome {
  if (!call.elicitation) return confirmWithoutElicitation(call, preview);
  const responses = call.mcp.mcpReq.inputResponses;
  const view = inputResponse(responses, 'confirm');
  if (view.kind === 'elicit') {
    const content = acceptedContent(responses, 'confirm', ConfirmSchema);
    if (view.action === 'accept' && content?.confirm === true) return { status: 'confirmed' };
    return { status: 'declined', message: 'The user did not confirm, so nothing was changed. Do not retry unless they ask again.' };
  }
  return {
    status: 'ask',
    result: inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({
          message: describePreview(preview),
          requestedSchema: ConfirmSchema,
        }),
      },
    }),
  };
}

/**
 * Fallback for clients that can't show a confirmation prompt. 'refuse' blocks writes outright.
 * 'token' returns the preview plus a short-lived HMAC token bound to these exact arguments; the
 * model must show the preview, get a yes in chat, and call again with the token. Weaker than a
 * real prompt (the model relays the yes), so the client's own tool-approval dialog matters here.
 */
function confirmWithoutElicitation(call: CallContext, preview: ChangePreview): ConfirmOutcome {
  if (call.confirmFallback === 'refuse') {
    return {
      status: 'declined',
      message: 'This client cannot show a confirmation prompt, and this server is set to refuse writes without one (MCP_CONFIRM_FALLBACK=refuse). Nothing was changed.',
    };
  }
  if (call.confirmToken) {
    if (checkConfirmToken(call.confirmToken, call.toolName, call.args) && consumeConfirmToken(call.confirmToken)) {
      return { status: 'confirmed' };
    }
    return {
      status: 'ask',
      result: {
        done: false,
        needs_confirmation: true,
        message: 'That confirm_token is expired, was already used, or was issued for different arguments. Nothing was changed. Show the user the new preview and ask again.',
        preview: describePreview(preview),
        confirm_token: issueConfirmToken(call.toolName, call.args),
      },
    };
  }
  return {
    status: 'ask',
    result: {
      done: false,
      needs_confirmation: true,
      preview: describePreview(preview),
      confirm_token: issueConfirmToken(call.toolName, call.args),
      instructions: 'Nothing has been changed yet. Show this preview to the user and ask them to confirm. Only if they clearly say yes, call this tool again with the same arguments plus confirm_token. Never confirm on their behalf.',
    },
  };
}
