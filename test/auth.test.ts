import { describe, expect, it } from 'vitest';
import { ClientCredentialsAuth, createAuthProvider } from '../src/servicenow/auth.js';
import { ServiceNowError } from '../src/servicenow/errors.js';
import { TEST_CONFIG } from './helpers/mockFetch.js';

const URL_ = 'https://dev00000.service-now.com';

/** A token endpoint double: counts calls, hands out t1, t2, ... */
function tokenServer(opts: { expiresIn?: number; status?: number; body?: unknown; delayMs?: number } = {}) {
  const calls: { url: string; body: URLSearchParams; headers: Headers }[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: new URLSearchParams(String(init?.body ?? '')), headers: new Headers(init?.headers) });
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.status && opts.status !== 200) return Response.json(opts.body ?? { error: 'access_denied' }, { status: opts.status });
    return Response.json(opts.body ?? { access_token: `t${calls.length}`, expires_in: opts.expiresIn ?? 1800, token_type: 'Bearer' });
  }) as typeof fetch;
  return { f, calls };
}

describe('ClientCredentialsAuth', () => {
  it('posts a client_credentials form to /oauth_token.do', async () => {
    const ts = tokenServer();
    const auth = new ClientCredentialsAuth(URL_, 'my-id', 'my-secret', ts.f);
    expect(await auth.header()).toBe('Bearer t1');
    expect(ts.calls[0]!.url).toBe(`${URL_}/oauth_token.do`);
    expect(Object.fromEntries(ts.calls[0]!.body)).toEqual({ grant_type: 'client_credentials', client_id: 'my-id', client_secret: 'my-secret' });
    expect(ts.calls[0]!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
  });

  it('caches the token until shortly before expiry, then refreshes', async () => {
    let t = 0;
    const ts = tokenServer({ expiresIn: 1800 });
    const auth = new ClientCredentialsAuth(URL_, 'id', 's', ts.f, () => t);
    expect(await auth.header()).toBe('Bearer t1');
    t = 1000 * (1800 - 61);
    expect(await auth.header()).toBe('Bearer t1');
    expect(ts.calls).toHaveLength(1);
    t = 1000 * (1800 - 60); // refreshes a minute early
    expect(await auth.header()).toBe('Bearer t2');
    expect(ts.calls).toHaveLength(2);
  });

  it('very short TTLs still cache for at least 5s', async () => {
    let t = 0;
    const ts = tokenServer({ expiresIn: 10 });
    const auth = new ClientCredentialsAuth(URL_, 'id', 's', ts.f, () => t);
    await auth.header();
    t = 4999;
    await auth.header();
    expect(ts.calls).toHaveLength(1);
    t = 5000;
    await auth.header();
    expect(ts.calls).toHaveLength(2);
  });

  it('defaults expires_in to 1800s when missing', async () => {
    let t = 0;
    const ts = tokenServer({ body: { access_token: 'tok' } });
    const auth = new ClientCredentialsAuth(URL_, 'id', 's', ts.f, () => t);
    await auth.header();
    t = 1000 * 1700;
    await auth.header();
    expect(ts.calls).toHaveLength(1);
  });

  it('concurrent callers share one token request', async () => {
    const ts = tokenServer({ delayMs: 20 });
    const auth = new ClientCredentialsAuth(URL_, 'id', 's', ts.f);
    const headers = await Promise.all(Array.from({ length: 10 }, () => auth.header()));
    expect(new Set(headers)).toEqual(new Set(['Bearer t1']));
    expect(ts.calls).toHaveLength(1);
  });

  it('invalidate() forces a new token', async () => {
    const ts = tokenServer();
    const auth = new ClientCredentialsAuth(URL_, 'id', 's', ts.f);
    await auth.header();
    auth.invalidate();
    expect(await auth.header()).toBe('Bearer t2');
  });

  it('failure gives an actionable message without leaking the secret, and the next call retries', async () => {
    const ts = tokenServer({ status: 401 });
    const auth = new ClientCredentialsAuth(URL_, 'id', 'super-secret-value', ts.f);
    const e = await auth.header().catch((x) => x);
    expect(e).toBeInstanceOf(ServiceNowError);
    expect(e.status).toBe(401);
    expect(e.message).toMatch(/OAuth token request failed \(401\)\. Check SN_CLIENT_ID\/SN_CLIENT_SECRET/);
    expect(e.message).not.toContain('super-secret-value');
    await auth.header().catch(() => {});
    expect(ts.calls).toHaveLength(2); // failed attempt is not cached
  });

  it('concurrent callers all see the same failure', async () => {
    const ts = tokenServer({ status: 500, delayMs: 10 });
    const auth = new ClientCredentialsAuth(URL_, 'id', 's', ts.f);
    const results = await Promise.allSettled([auth.header(), auth.header(), auth.header()]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(ts.calls).toHaveLength(1);
  });

  it('a 200 without access_token is an error', async () => {
    const ts = tokenServer({ body: { error: 'weird' } });
    await expect(new ClientCredentialsAuth(URL_, 'id', 's', ts.f).header()).rejects.toThrow(/no access_token/);
  });
});

describe('createAuthProvider', () => {
  it('basic mode builds a static Basic header and never calls fetch', async () => {
    const ts = tokenServer();
    const p = createAuthProvider({ ...TEST_CONFIG, auth: { mode: 'basic', username: 'mcp.agent', password: 'p:ss' } }, ts.f);
    expect(await p.header()).toBe('Basic ' + Buffer.from('mcp.agent:p:ss').toString('base64'));
    p.invalidate();
    expect(ts.calls).toHaveLength(0);
  });

  it('oauth mode returns a ClientCredentialsAuth', () => {
    expect(createAuthProvider({ ...TEST_CONFIG, auth: { mode: 'oauth', clientId: 'a', clientSecret: 'b' } })).toBeInstanceOf(ClientCredentialsAuth);
  });
});
