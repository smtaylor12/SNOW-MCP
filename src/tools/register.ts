import { isInputRequiredResult, type McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { ServiceNowError, ToolInputError } from '../servicenow/errors.js';
import type { ToolContext, ToolDefinition, ToolModule } from './types.js';

const READ_ONLY_KINDS = new Set(['read']);

/** Registers every tool from the enabled modules, honoring MCP_READ_ONLY. Returns the names registered. */
export function registerModules(server: McpServer, modules: ToolModule[], tc: ToolContext): string[] {
  const names: string[] = [];
  const enabled = new Set(tc.config.modules);
  for (const mod of modules) {
    if (!enabled.has(mod.name)) continue;
    for (const def of mod.tools) {
      if (tc.config.readOnly && !READ_ONLY_KINDS.has(def.kind)) continue;
      registerTool(server, def, tc);
      names.push(def.name);
    }
    mod.registerExtras?.(server, tc);
  }
  return names;
}

export function registerTool(server: McpServer, def: ToolDefinition, tc: ToolContext): void {
  server.registerTool(
    def.name,
    {
      title: def.title,
      description: def.description,
      inputSchema: def.input,
      annotations: {
        title: def.title,
        readOnlyHint: def.kind === 'read',
        destructiveHint: def.kind === 'high_impact',
        idempotentHint: def.kind === 'read' || def.idempotent === true,
        openWorldHint: false,
      },
    },
    (async (args: unknown, mcp: unknown) => {
      const started = Date.now();
      try {
        const out = await def.handler(args as never, tc, { mcp: mcp as never, toolName: def.name });
        if (isInputRequiredResult(out)) {
          tc.logger.log('tool.confirm_requested', { tool: def.name, args });
          return out;
        }
        tc.logger.log('tool.ok', { tool: def.name, args, ms: Date.now() - started });
        return toResult(out);
      } catch (e) {
        const err = e as Error;
        tc.logger.log('tool.error', { tool: def.name, args, ms: Date.now() - started, error: err.message, kind: err.name });
        return toError(err);
      }
    }) as never,
  );
}

export function toResult(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 1) }],
    structuredContent: data,
  };
}

export function toError(err: Error): CallToolResult {
  const known = err instanceof ToolInputError || err instanceof ServiceNowError;
  const text = known ? err.message : `Unexpected error: ${err.message}`;
  return { isError: true, content: [{ type: 'text', text }] };
}
