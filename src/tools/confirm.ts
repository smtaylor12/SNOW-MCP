import { z } from 'zod';
import { acceptedContent, inputRequired, inputResponse, type InputRequiredResult } from '@modelcontextprotocol/server';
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
  | { status: 'ask'; result: InputRequiredResult }
  | { status: 'declined'; message: string };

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
