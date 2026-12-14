import type { z } from 'zod';
import type { InputRequiredResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { Config, ModuleName } from '../config.js';
import type { Logger } from '../logger.js';
import type { ServiceNowClient } from '../servicenow/client.js';

/**
 * read        - no side effects
 * write       - changes one record; needs the user's confirmation
 * high_impact - like write, but closes/resolves things; needs confirmation and extra checks
 */
export type ToolKind = 'read' | 'write' | 'high_impact';

/** What every tool handler gets. Built once per server. */
export interface ToolContext {
  sn: ServiceNowClient;
  config: Config;
  logger: Logger;
}

/** Per-call context: the SDK's request context plus the call's arguments, for confirmations. */
export interface CallContext {
  mcp: ServerContext;
  toolName: string;
  /** the validated arguments (without confirm_token) */
  args: Record<string, unknown>;
  /** can the client show a confirmation prompt (elicitation)? */
  elicitation: boolean;
  /** confirm_token passed back by the model on a write retry, when the client can't elicit */
  confirmToken?: string;
  confirmFallback: 'token' | 'refuse';
}

/**
 * A tool returns plain JSON-able data (sent as structuredContent plus a JSON text block),
 * or an input-required result (from confirmWrite) asking the client to check with the user first.
 */
export type ToolReturn = Record<string, unknown> | InputRequiredResult;

export interface ToolDefinition<S extends z.ZodObject = z.ZodObject> {
  name: string;
  module: ModuleName;
  kind: ToolKind;
  title: string;
  /** Say when to use it AND when not to. One or two sharp sentences. */
  description: string;
  input: S;
  /** true if repeating the same call has no extra effect (reads are always idempotent) */
  idempotent?: boolean;
  handler: (args: z.infer<S>, tc: ToolContext, call: CallContext) => Promise<ToolReturn>;
}

/** Identity helper so tool files get full type inference on `args`. */
export function defineTool<S extends z.ZodObject>(def: ToolDefinition<S>): ToolDefinition<S> {
  return def;
}

/** A module is a list of tools, plus optional prompts/resources. */
export interface ToolModule {
  name: ModuleName;
  tools: ToolDefinition<any>[];
  /** Optional: register this module's prompts/resources (keep them light). */
  registerExtras?: (server: McpServer, tc: ToolContext) => void;
}
