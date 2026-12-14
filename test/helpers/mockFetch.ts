/**
 * Tiny route-based fetch double for unit tests. For a realistic fake instance with seeded
 * data, see mock/ (the in-memory ServiceNow) and test/helpers/harness.ts.
 *
 *   const mf = mockFetch()
 *     .on('GET', '/api/now/table/incident', (req) => ({ result: [...] }))
 *   const sn = testClient(mf.fetch)
 *   ...
 *   expect(mf.calls[0].url.searchParams.get('sysparm_query')).toBe('number=INC0010001')
 */
import { ServiceNowClient } from '../../src/servicenow/client.js';
import type { Config } from '../../src/config.js';

export interface RecordedCall {
  method: string;
  url: URL;
  body?: unknown;
}

type Handler = (call: RecordedCall) => unknown | { status: number; body?: unknown; headers?: Record<string, string> };

export interface MockFetch {
  fetch: typeof fetch;
  calls: RecordedCall[];
  on(method: string, pathOrRe: string | RegExp, handler: Handler): MockFetch;
}

export function mockFetch(): MockFetch {
  const routes: { method: string; match: string | RegExp; handler: Handler }[] = [];
  const calls: RecordedCall[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const call = { method, url, body };
    calls.push(call);
    if (url.pathname === '/oauth_token.do') return json({ access_token: 'test-token', expires_in: 1800 });
    const route = routes.find(
      (r) => r.method === method && (typeof r.match === 'string' ? url.pathname === r.match : r.match.test(url.pathname)),
    );
    if (!route) return json({ error: { message: `No mock for ${method} ${url.pathname}` } }, 404);
    const out = route.handler(call) as { status?: number; body?: unknown; headers?: Record<string, string> };
    if (out && typeof out === 'object' && 'status' in out && typeof out.status === 'number') {
      return json(out.body ?? {}, out.status, out.headers);
    }
    return json(out);
  };
  const mf: MockFetch = {
    fetch: impl as typeof fetch,
    calls,
    on(method, match, handler) {
      routes.push({ method: method.toUpperCase(), match, handler });
      return mf;
    },
  };
  return mf;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export const TEST_CONFIG: Config = {
  instanceUrl: 'https://dev00000.service-now.com',
  auth: { mode: 'basic', username: 'mcp.agent', password: 'x' },
  modules: ['incident', 'change', 'cmdb', 'knowledge', 'common'],
  readOnly: false,
  maxRows: 25,
  rateLimitPerMin: 1000,
  requestTimeoutMs: 5000,
  confirmFallback: 'token',
};

export function testClient(f: typeof fetch, overrides: Partial<Config> = {}): ServiceNowClient {
  return new ServiceNowClient({ ...TEST_CONFIG, ...overrides }, { fetch: f, sleep: async () => {} });
}

/** A ServiceNow display_value=all field */
export const dv = (value: string, display_value = value) => ({ value, display_value });
