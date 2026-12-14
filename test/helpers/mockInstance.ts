/**
 * Connect the real MCP server (via the harness) to the in-memory mock ServiceNow.
 *
 *   const { h, mock } = await connectToMock();
 *   const r = await h.call('get_incident', { number: 'INC0010003' });
 *   expect(mock.journal(ids.incident('INC0010003'))).toHaveLength(5);
 *   await h.close();
 *
 * Options are the mock's (now, latencyMs, failNext, knowledgePlugin, ...) plus the harness's
 * (config, confirm). The default clock is MOCK_NOW so dates in assertions are stable.
 */
import { connect, type Harness, type HarnessOptions } from './harness.js';
import { createMockServiceNow, type MockOptions, type MockServiceNow } from '../../mock/servicenow.js';

export const MOCK_NOW = new Date('2026-12-14T12:00:00Z');

export type ConnectToMockOptions = MockOptions & Omit<HarnessOptions, 'fetch'>;

export async function connectToMock(opts: ConnectToMockOptions = {}): Promise<{ h: Harness; mock: MockServiceNow }> {
  const { config, confirm, elicitation, ...mockOpts } = opts;
  const mock = createMockServiceNow({ now: MOCK_NOW, ...mockOpts });
  const h = await connect({ fetch: mock.fetch, config, confirm, elicitation });
  return { h, mock };
}

export { ids } from '../../mock/data.js';
