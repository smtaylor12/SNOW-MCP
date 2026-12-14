/**
 * End-to-end harness: a real McpServer + a real MCP Client over an in-memory transport,
 * with ServiceNow replaced by a fetch double. Use it to test tools exactly as a client sees them.
 *
 *   const h = await connect({ fetch: mf.fetch });
 *   const r = await h.call('get_incident', { number: 'INC0010001' });
 *   expect(r.structuredContent.incident.number).toBe('INC0010001');
 *
 * Confirmations: pass `confirm: true | false` (or a function) to auto-answer write prompts.
 */
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../../src/server.js';
import type { Config } from '../../src/config.js';
import { nullLogger } from '../../src/logger.js';
import { ServiceNowClient } from '../../src/servicenow/client.js';
import { TEST_CONFIG } from './mockFetch.js';

export interface HarnessOptions {
  fetch: typeof fetch;
  config?: Partial<Config>;
  /** answer to write confirmations; default true. A function gets the prompt message. */
  confirm?: boolean | ((message: string) => boolean);
  /** false = a client that can't show confirmation prompts (exercises the token fallback) */
  elicitation?: boolean;
}

export interface Harness {
  client: Client;
  /** messages shown to the "user" in confirmation prompts */
  prompts: string[];
  call(name: string, args?: Record<string, unknown>): Promise<{ isError?: boolean; structuredContent?: any; text: string }>;
  close(): Promise<void>;
}

export async function connect(opts: HarnessOptions): Promise<Harness> {
  const config = { ...TEST_CONFIG, ...opts.config };
  const sn = new ServiceNowClient(config, { fetch: opts.fetch, sleep: async () => {} });
  const server = createServer(config, { logger: nullLogger, sn });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const prompts: string[] = [];
  const client = new Client({ name: 'test-client', version: '0.0.0' }, { capabilities: opts.elicitation === false ? {} : { elicitation: { form: {} } } });
  if (opts.elicitation !== false) client.setRequestHandler('elicitation/create', async (req: any) => {
    const message: string = req.params?.message ?? '';
    prompts.push(message);
    const c = opts.confirm ?? true;
    const yes = typeof c === 'function' ? c(message) : c;
    return yes ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
  });
  await server.connect(serverT);
  await client.connect(clientT);
  return {
    client,
    prompts,
    async call(name, args = {}) {
      const r: any = await client.callTool({ name, arguments: args });
      const text = (r.content ?? []).map((c: any) => c.text ?? '').join('\n');
      return { isError: r.isError, structuredContent: r.structuredContent, text };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}
