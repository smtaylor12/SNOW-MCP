import { describe, expect, it } from 'vitest';
import { MODULE_NAMES, loadConfig } from '../src/config.js';

const base = { SN_INSTANCE_URL: 'https://dev12345.service-now.com', SN_AUTH_MODE: 'basic', SN_USERNAME: 'mcp.agent', SN_PASSWORD: 'pw' };

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      instanceUrl: 'https://dev12345.service-now.com',
      auth: { mode: 'basic', username: 'mcp.agent', password: 'pw' },
      modules: [...MODULE_NAMES],
      readOnly: false,
      maxRows: 25,
      rateLimitPerMin: 60,
      requestTimeoutMs: 20_000,
    });
  });

  it('defaults to oauth, which needs both client id and secret', () => {
    const env = { SN_INSTANCE_URL: base.SN_INSTANCE_URL };
    expect(() => loadConfig(env)).toThrow(/oauth needs SN_CLIENT_ID and SN_CLIENT_SECRET/);
    expect(() => loadConfig({ ...env, SN_CLIENT_ID: 'id' })).toThrow(/SN_CLIENT_SECRET/);
    expect(() => loadConfig({ ...env, SN_CLIENT_SECRET: 's' })).toThrow(/SN_CLIENT_ID/);
    expect(loadConfig({ ...env, SN_CLIENT_ID: 'id', SN_CLIENT_SECRET: 's' }).auth).toEqual({ mode: 'oauth', clientId: 'id', clientSecret: 's' });
  });

  it('basic needs username and password', () => {
    expect(() => loadConfig({ ...base, SN_PASSWORD: undefined })).toThrow(/basic needs SN_USERNAME and SN_PASSWORD/);
    expect(() => loadConfig({ ...base, SN_USERNAME: '' })).toThrow(/basic needs/);
  });

  it('rejects unknown auth modes', () => {
    expect(() => loadConfig({ ...base, SN_AUTH_MODE: 'token' })).toThrow(/SN_AUTH_MODE/);
  });

  it('error messages never echo secrets', () => {
    try {
      loadConfig({ SN_INSTANCE_URL: 'ftp://x', SN_AUTH_MODE: 'oauth', SN_CLIENT_ID: 'id', SN_CLIENT_SECRET: 'top-secret-123' });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain('top-secret-123');
    }
  });

  it('requires https, except for localhost / 127.0.0.1', () => {
    expect(() => loadConfig({ ...base, SN_INSTANCE_URL: 'http://dev12345.service-now.com' })).toThrow(/must be https/);
    expect(() => loadConfig({ ...base, SN_INSTANCE_URL: 'http://localhost.evil.example' })).toThrow(/must be https/);
    expect(() => loadConfig({ ...base, SN_INSTANCE_URL: 'http://127.0.0.1.nip.io:8080' })).toThrow(/must be https/);
    expect(() => loadConfig({ ...base, SN_INSTANCE_URL: 'http://10.0.0.5:8080' })).toThrow(/must be https/);
    expect(() => loadConfig({ ...base, SN_INSTANCE_URL: 'not a url' })).toThrow(/SN_INSTANCE_URL/);
    expect(loadConfig({ ...base, SN_INSTANCE_URL: 'http://localhost:8080' }).instanceUrl).toBe('http://localhost:8080');
    expect(loadConfig({ ...base, SN_INSTANCE_URL: 'http://127.0.0.1:8089/' }).instanceUrl).toBe('http://127.0.0.1:8089');
    expect(loadConfig({ ...base, SN_INSTANCE_URL: 'http://localhost' }).instanceUrl).toBe('http://localhost');
  });

  it('strips trailing slashes', () => {
    expect(loadConfig({ ...base, SN_INSTANCE_URL: 'https://dev12345.service-now.com///' }).instanceUrl).toBe('https://dev12345.service-now.com');
  });

  it('parses MCP_MODULES, trimming, de-duplicating and rejecting unknown names', () => {
    expect(loadConfig({ ...base, MCP_MODULES: ' incident , cmdb,incident,' }).modules).toEqual(['incident', 'cmdb']);
    expect(() => loadConfig({ ...base, MCP_MODULES: 'incident,hr,catalog' })).toThrow(/Unknown MCP_MODULES entries: hr, catalog\. Valid: incident, change, cmdb, knowledge, common/);
    expect(() => loadConfig({ ...base, MCP_MODULES: 'Incident' })).toThrow(/Unknown MCP_MODULES/);
  });

  it('documents: an empty MCP_MODULES enables no modules (server starts with zero tools)', () => {
    expect(loadConfig({ ...base, MCP_MODULES: '' }).modules).toEqual([]);
  });

  it('parses MCP_READ_ONLY', () => {
    const ro = (v: string | undefined) => loadConfig({ ...base, MCP_READ_ONLY: v }).readOnly;
    for (const v of ['1', 'true', 'TRUE', ' yes ', 'on', 'On']) expect(ro(v), v).toBe(true);
    for (const v of ['0', 'false', 'no', 'off', '', undefined]) expect(ro(v), String(v)).toBe(false);
    // note: unrecognized values (e.g. "enabled", "y") silently mean false
    expect(ro('enabled')).toBe(false);
  });

  it('validates numeric limits', () => {
    expect(loadConfig({ ...base, MCP_MAX_ROWS: '50', MCP_RATE_LIMIT_PER_MIN: '120', MCP_REQUEST_TIMEOUT_MS: '5000' })).toMatchObject({ maxRows: 50, rateLimitPerMin: 120, requestTimeoutMs: 5000 });
    expect(() => loadConfig({ ...base, MCP_MAX_ROWS: '0' })).toThrow(/MCP_MAX_ROWS/);
    expect(() => loadConfig({ ...base, MCP_MAX_ROWS: '101' })).toThrow(/MCP_MAX_ROWS/);
    expect(() => loadConfig({ ...base, MCP_MAX_ROWS: 'lots' })).toThrow(/MCP_MAX_ROWS/);
    expect(() => loadConfig({ ...base, MCP_MAX_ROWS: '2.5' })).toThrow(/MCP_MAX_ROWS/);
    expect(() => loadConfig({ ...base, MCP_REQUEST_TIMEOUT_MS: '10' })).toThrow(/MCP_REQUEST_TIMEOUT_MS/);
  });

  it('passes through the log file', () => {
    expect(loadConfig({ ...base, MCP_LOG_FILE: '/tmp/x.jsonl' }).logFile).toBe('/tmp/x.jsonl');
  });
});
