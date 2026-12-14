import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { registerTool } from '../src/tools/register.js';
import { confirmWrite } from '../src/tools/confirm.js';
import { defineTool } from '../src/tools/types.js';
import { nullLogger } from '../src/logger.js';
import { TEST_CONFIG, testClient, mockFetch } from './helpers/mockFetch.js';

async function setup(answer: 'accept' | 'decline') {
  let writes = 0;
  const server = new McpServer({ name: 't', version: '0' }, { capabilities: { tools: {} } });
  const tool = defineTool({
    name: 'do_write', module: 'incident', kind: 'write', title: 'w', description: 'w',
    input: z.object({ x: z.string() }),
    async handler({ x }, _tc, call) {
      const c = confirmWrite(call, { action: 'Set x', changes: { x: { from: 'old', to: x } } });
      if (c.status === 'ask') return c.result;
      if (c.status === 'declined') return { done: false, message: c.message };
      writes++;
      return { done: true };
    },
  });
  registerTool(server, tool, { sn: testClient(mockFetch().fetch), config: TEST_CONFIG, logger: nullLogger });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '0' }, { capabilities: { elicitation: { form: {} } } });
  const prompts: string[] = [];
  client.setRequestHandler('elicitation/create', async (req: any) => {
    prompts.push(req.params.message);
    return answer === 'accept' ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
  });
  await server.connect(b);
  await client.connect(a);
  return { client, prompts, writes: () => writes };
}

describe('confirmWrite', () => {
  it('asks, then writes on accept', async () => {
    const s = await setup('accept');
    const r: any = await s.client.callTool({ name: 'do_write', arguments: { x: 'new' } });
    expect(r.structuredContent).toEqual({ done: true });
    expect(s.prompts[0]).toContain('x: "old" → "new"');
    expect(s.writes()).toBe(1);
  });
  it('does nothing on decline', async () => {
    const s = await setup('decline');
    const r: any = await s.client.callTool({ name: 'do_write', arguments: { x: 'new' } });
    expect(r.structuredContent.done).toBe(false);
    expect(s.writes()).toBe(0);
  });
});
