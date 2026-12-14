import { describe, expect, it } from 'vitest';
import { ServiceNowClient } from '../src/servicenow/client.js';
import { ServiceNowError, ToolInputError } from '../src/servicenow/errors.js';
import { ClientCredentialsAuth } from '../src/servicenow/auth.js';
import { TEST_CONFIG, mockFetch, testClient } from './helpers/mockFetch.js';
import { createMockServiceNow } from '../mock/servicenow.js';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ sys_id: { value: String(i).padStart(32, '0') } }));

describe('ServiceNowClient: request shape', () => {
  it('always sends sysparm_limit, exclude_reference_link and display_value=all on list', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [] }));
    await testClient(mf.fetch).list('incident', { fields: ['number', 'state'] });
    const p = mf.calls[0]!.url.searchParams;
    expect(p.get('sysparm_limit')).toBe('25');
    expect(p.get('sysparm_exclude_reference_link')).toBe('true');
    expect(p.get('sysparm_display_value')).toBe('all');
    expect(p.get('sysparm_fields')).toBe('number,state');
    expect(p.has('sysparm_query')).toBe(false);
    expect(p.has('sysparm_offset')).toBe(false);
  });

  it('sends exclude_reference_link on get/create/update too', async () => {
    const id = 'a'.repeat(32);
    const mf = mockFetch()
      .on('GET', `/api/now/table/incident/${id}`, () => ({ result: {} }))
      .on('POST', '/api/now/table/incident', () => ({ result: {} }))
      .on('PATCH', `/api/now/table/incident/${id}`, () => ({ result: {} }));
    const sn = testClient(mf.fetch);
    await sn.get('incident', id);
    await sn.create('incident', { short_description: 'x' });
    await sn.update('incident', id, { work_notes: 'y' });
    for (const c of mf.calls) expect(c.url.searchParams.get('sysparm_exclude_reference_link')).toBe('true');
    expect(mf.calls[1]!.body).toEqual({ short_description: 'x' });
    expect(mf.calls[2]!.method).toBe('PATCH');
  });

  it('clamps limit to maxRows and to at least 1', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [] }));
    const sn = testClient(mf.fetch, { maxRows: 10 });
    await sn.list('incident', { limit: 500 });
    await sn.list('incident', { limit: 0 });
    await sn.list('incident', { limit: -3 });
    await sn.list('incident', { limit: 7 });
    expect(mf.calls.map((c) => c.url.searchParams.get('sysparm_limit'))).toEqual(['10', '1', '1', '7']);
  });

  it('rejects field names that are not field names before calling', async () => {
    const mf = mockFetch();
    await expect(testClient(mf.fetch).list('incident', { fields: ['number', 'x^y'] })).rejects.toThrow(ToolInputError);
    expect(mf.calls).toHaveLength(0);
  });
});

describe('ServiceNowClient: allowlists', () => {
  it('refuses tables that are not on the allowlist', async () => {
    const mf = mockFetch();
    const sn = testClient(mf.fetch);
    for (const t of ['sys_user_password', 'sys_properties', 'incident/../sys_user', 'INCIDENT', '']) {
      await expect(sn.list(t), t).rejects.toThrow(ToolInputError);
    }
    await expect(sn.aggregate('sys_script')).rejects.toThrow(/not available/);
    await expect(sn.create('sys_script', {})).rejects.toThrow(/not available/);
    expect(mf.calls).toHaveLength(0);
  });

  it('refuses a bad sys_id before calling', async () => {
    const mf = mockFetch();
    await expect(testClient(mf.fetch).get('incident', '../../sys_user')).rejects.toThrow(ToolInputError);
    await expect(testClient(mf.fetch).update('incident', 'A'.repeat(32), {})).rejects.toThrow(ToolInputError);
    expect(mf.calls).toHaveLength(0);
  });

  it('refuses paths outside the allowlist and paths with ..', async () => {
    const mf = mockFetch();
    const sn = testClient(mf.fetch);
    await expect(sn.request('/api/now/v1/batch')).rejects.toThrow(/path not allowed/);
    await expect(sn.request('/api/global/script')).rejects.toThrow(/path not allowed/);
    await expect(sn.request('/api/now/table/../../api/now/sp/rectangle')).rejects.toThrow(/path not allowed/);
    await expect(sn.request('/oauth_token.do')).rejects.toThrow(/path not allowed/);
    expect(mf.calls).toHaveLength(0);
  });

  // BUG (src/servicenow/client.ts requestRaw): the ".." check misses percent-encoded dot segments.
  // new URL() normalizes "%2e%2e" to "..", so "/api/now/cmdb/instance/%2e%2e/%2e%2e/..." escapes the
  // allowed prefix (here reaching /api/now/table/sys_user_has_role, which bypasses the table allowlist).
  // Only exploitable if a tool interpolates model input into a path without encoding/validation.
  it('refuses percent-encoded dot segments (%2e%2e)', async () => {
    const mf = mockFetch().on('GET', /.*/, () => ({ result: [] }));
    const sn = testClient(mf.fetch);
    await expect(sn.request('/api/now/cmdb/instance/%2e%2e/%2E%2e/table/sys_user_has_role')).rejects.toThrow(/path not allowed/);
  });
});

describe('ServiceNowClient: paging', () => {
  it('computes nextOffset from X-Total-Count', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ status: 200, body: { result: rows(10) }, headers: { 'X-Total-Count': '23' } }));
    const sn = testClient(mf.fetch, { maxRows: 10 });
    expect(await sn.list('incident', { limit: 10 })).toMatchObject({ total: 23, nextOffset: 10 });
    expect(await sn.list('incident', { limit: 10, offset: 10 })).toMatchObject({ total: 23, nextOffset: 20 });
    expect(mf.calls[1]!.url.searchParams.get('sysparm_offset')).toBe('10');
  });

  it('no nextOffset on the last page', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ status: 200, body: { result: rows(3) }, headers: { 'X-Total-Count': '23' } }));
    expect((await testClient(mf.fetch).list('incident', { limit: 10, offset: 20 })).nextOffset).toBeUndefined();
  });

  it('without X-Total-Count, guesses "more" from a full page', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: rows(5) }))
      .on('GET', '/api/now/table/problem', () => ({ result: rows(4) }));
    const sn = testClient(mf.fetch);
    expect(await sn.list('incident', { limit: 5 })).toMatchObject({ total: undefined, nextOffset: 5 });
    expect((await sn.list('problem', { limit: 5 })).nextOffset).toBeUndefined();
  });

  it('pages through the mock instance using X-Total-Count', async () => {
    const mock = createMockServiceNow({ now: new Date('2026-12-14T12:00:00Z') });
    const sn = testClient(mock.fetch, { maxRows: 8 });
    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const r: Awaited<ReturnType<typeof sn.list>> = await sn.list('incident', { fields: ['number'], offset, query: 'ORDERBYnumber' });
      expect(r.total).toBe(20);
      seen.push(...r.records.map((x) => (x as { number: { value: string } }).number.value));
      offset = r.nextOffset;
    }
    expect(seen).toHaveLength(20);
    expect(new Set(seen).size).toBe(20);
    expect(seen[0]).toBe('INC0010001');
  });
});

describe('ServiceNowClient: auth retry', () => {
  it('on 401 re-authenticates once with a fresh token and retries', async () => {
    let tokenCalls = 0;
    let apiCalls = 0;
    const f = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/oauth_token.do') return Response.json({ access_token: `t${++tokenCalls}`, expires_in: 1800 });
      apiCalls++;
      const auth = new Headers(init?.headers).get('authorization');
      return auth === 'Bearer t1' ? Response.json({ error: { message: 'expired' } }, { status: 401 }) : Response.json({ result: [] });
    }) as typeof fetch;
    const sn = new ServiceNowClient({ ...TEST_CONFIG, auth: { mode: 'oauth', clientId: 'id', clientSecret: 's' } }, { fetch: f, sleep: async () => {} });
    await expect(sn.list('incident')).resolves.toMatchObject({ records: [] });
    expect(tokenCalls).toBe(2);
    expect(apiCalls).toBe(2);
  });

  it('a second 401 becomes a clear credentials error (no loop)', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ status: 401, body: { error: { message: 'User Not Authenticated' } } }));
    await expect(testClient(mf.fetch).list('incident')).rejects.toThrow(/rejected the credentials \(401\)/);
    expect(mf.calls).toHaveLength(2);
  });

  it('recovers against the mock when its tokens are revoked', async () => {
    const mock = createMockServiceNow();
    const sn = new ServiceNowClient({ ...TEST_CONFIG, auth: { mode: 'oauth', clientId: 'id', clientSecret: 's' } }, { fetch: mock.fetch, sleep: async () => {} });
    await sn.list('incident', { limit: 1 });
    mock.revokeTokens();
    await sn.list('incident', { limit: 1 });
    expect(mock.requests.map((r) => `${r.path} ${r.status}`)).toEqual([
      '/oauth_token.do 200',
      '/api/now/table/incident 200',
      '/api/now/table/incident 401',
      '/oauth_token.do 200',
      '/api/now/table/incident 200',
    ]);
  });
});

describe('ServiceNowClient: throttling and limits', () => {
  it('429 with Retry-After is retried once after sleeping that long', async () => {
    const slept: number[] = [];
    let n = 0;
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => (++n === 1 ? { status: 429, headers: { 'Retry-After': '3' } } : { result: [] }));
    const sn = new ServiceNowClient(TEST_CONFIG, { fetch: mf.fetch, sleep: async (ms) => void slept.push(ms) });
    await expect(sn.list('incident')).resolves.toBeDefined();
    expect(slept).toEqual([3000]);
    expect(mf.calls).toHaveLength(2);
  });

  it('a second 429 becomes an error telling the model to wait', async () => {
    const mock = createMockServiceNow();
    mock.throttle(2, 4);
    const slept: number[] = [];
    const sn = new ServiceNowClient(TEST_CONFIG, { fetch: mock.fetch, sleep: async (ms) => void slept.push(ms) });
    const e = await sn.list('incident').catch((x) => x);
    expect(e).toBeInstanceOf(ServiceNowError);
    expect(e.status).toBe(429);
    expect(e.retryAfterSec).toBe(4);
    expect(e.message).toMatch(/rate limiting.*Wait 4s.*don't retry in a loop/);
    expect(slept).toEqual([4000]);
    // the throttle is used up; the next call goes through
    await expect(sn.list('incident', { limit: 1 })).resolves.toMatchObject({ total: 20 });
  });

  it('does not sleep for a Retry-After above 10s; fails straight away', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ status: 429, headers: { 'Retry-After': '120' } }));
    const slept: number[] = [];
    const sn = new ServiceNowClient(TEST_CONFIG, { fetch: mf.fetch, sleep: async (ms) => void slept.push(ms) });
    await expect(sn.list('incident')).rejects.toThrow(/Wait 120s/);
    expect(slept).toEqual([]);
    expect(mf.calls).toHaveLength(1);
  });

  it('503 without Retry-After waits 2s and retries once', async () => {
    let n = 0;
    const slept: number[] = [];
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => (++n === 1 ? { status: 503 } : { result: [] }));
    const sn = new ServiceNowClient(TEST_CONFIG, { fetch: mf.fetch, sleep: async (ms) => void slept.push(ms) });
    await sn.list('incident');
    expect(slept).toEqual([2000]);
  });

  // BUG (minor, src/servicenow/client.ts requestRaw): the 429 retry only happens when attempt === 1,
  // and a 401 re-auth consumes attempt 1, so a 429 right after a token refresh is not retried.
  it('still retries a 429 that follows a 401 re-auth', async () => {
    let n = 0;
    const mf = mockFetch().on('GET', '/api/now/table/incident', () =>
      ++n === 1 ? { status: 401 } : n === 2 ? { status: 429, headers: { 'Retry-After': '1' } } : { result: [] },
    );
    await expect(testClient(mf.fetch).list('incident')).resolves.toBeDefined();
  });

  it('enforces the local per-minute budget, and it refills after a minute', async () => {
    let t = 1_000_000;
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [] }));
    const sn = new ServiceNowClient({ ...TEST_CONFIG, rateLimitPerMin: 3 }, { fetch: mf.fetch, sleep: async () => {}, now: () => t });
    await sn.list('incident');
    await sn.list('incident');
    await sn.list('incident');
    await expect(sn.list('incident')).rejects.toThrow(/Local rate limit hit \(3 ServiceNow calls per minute\)/);
    expect(mf.calls).toHaveLength(3);
    t += 60_001;
    await expect(sn.list('incident')).resolves.toBeDefined();
  });

  it('times out a slow instance with a clear message', async () => {
    const mock = createMockServiceNow({ latencyMs: 500 });
    const sn = new ServiceNowClient({ ...TEST_CONFIG, requestTimeoutMs: 30 }, { fetch: mock.fetch, sleep: async () => {} });
    const e = await sn.list('incident').catch((x) => x);
    expect(e).toBeInstanceOf(ServiceNowError);
    expect(e.status).toBe(504);
    expect(e.message).toMatch(/did not answer within 30 ms/);
  });

  it('network failures become a 502 ServiceNowError', async () => {
    const f = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(testClient(f).list('incident')).rejects.toMatchObject({ status: 502, message: /Could not reach ServiceNow: fetch failed/ });
  });

  // BUG (src/servicenow/auth.ts): the OAuth token request has no timeout/AbortSignal. The client's
  // timer aborts only the API fetch, and auth.header() is awaited before that fetch starts, so a
  // hanging /oauth_token.do hangs the tool call forever.
  it('times out a hanging OAuth token request too', async () => {
    const f = ((input: string | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        if (String(input).endsWith('/oauth_token.do')) {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          return; // never answers
        }
        resolve(Response.json({ result: [] }));
      })) as typeof fetch;
    const sn = new ServiceNowClient({ ...TEST_CONFIG, requestTimeoutMs: 30, auth: { mode: 'oauth', clientId: 'id', clientSecret: 's' } }, { fetch: f, sleep: async () => {} });
    const outcome = await Promise.race([
      sn.list('incident').then(() => 'ok', (e) => `error: ${(e as Error).message}`),
      new Promise((r) => setTimeout(() => r('hung'), 400)),
    ]);
    expect(outcome).not.toBe('hung');
  });
});

describe('ServiceNowClient: errors and other APIs', () => {
  it('404 carries ServiceNow detail', async () => {
    const mock = createMockServiceNow();
    const e = await testClient(mock.fetch).get('incident', 'f'.repeat(32)).catch((x) => x);
    expect(e).toMatchObject({ status: 404 });
    expect(e.message).toBe("Not found in ServiceNow: No Record found: Record doesn't exist or ACL restricts the record retrieval");
  });

  it('403 explains ACLs', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ status: 403, body: { error: { message: 'Insufficient rights' } } }));
    await expect(testClient(mf.fetch).list('incident')).rejects.toThrow(/refused access \(403\): Insufficient rights\. The integration user may lack a role/);
  });

  it('500 with non-JSON body still gives a usable message', async () => {
    const f = (async () => new Response('<html>oops</html>', { status: 500 })) as typeof fetch;
    await expect(testClient(f).list('incident')).rejects.toThrow('ServiceNow returned 500 for /api/now/table/incident');
  });

  it('aggregate parses grouped and ungrouped stats', async () => {
    const mock = createMockServiceNow();
    const sn = testClient(mock.fetch);
    const total = await sn.aggregate('incident', {});
    expect(total).toEqual([{ count: 20, groupBy: {}, groupByValues: {} }]);
    const byPriority = await sn.aggregate('incident', { groupBy: ['priority'], query: 'active=true' });
    expect(byPriority.find((r) => r.groupBy.priority === '1 - Critical')?.count).toBe(2);
    expect(byPriority.find((r) => r.groupBy.priority === '1 - Critical')?.groupByValues.priority).toBe('1');
    expect(byPriority.reduce((a, r) => a + r.count, 0)).toBe(18);
    const p = mock.requests.at(-1)!.params;
    expect(p).toMatchObject({ sysparm_count: 'true', sysparm_group_by: 'priority', sysparm_query: 'active=true' });
  });

  it('request() reaches the specialized APIs on the allowlist', async () => {
    const mock = createMockServiceNow();
    const sn = testClient(mock.fetch);
    const me = await sn.request<{ result: { user_name: string } }>('/api/now/ui/user/current_user');
    expect(me.result.user_name).toBe('mcp.agent');
    const kb = await sn.request<{ result: { meta: { count: number } } }>('/api/sn_km_api/knowledge/articles', { params: { query: 'vpn' } });
    expect(kb.result.meta.count).toBeGreaterThan(0);
  });
});

describe('ClientCredentialsAuth against the mock', () => {
  it('gets a token the mock accepts', async () => {
    const mock = createMockServiceNow({ oauthClient: { clientId: 'good', clientSecret: 'secret' } });
    const auth = new ClientCredentialsAuth('https://x.service-now.com', 'good', 'secret', mock.fetch);
    expect(await auth.header()).toMatch(/^Bearer mock-token-/);
    const bad = new ClientCredentialsAuth('https://x.service-now.com', 'good', 'wrong', mock.fetch);
    await expect(bad.header()).rejects.toThrow(/OAuth token request failed \(401\)/);
  });
});
