import type { Config } from '../config.js';
import { ServiceNowError } from './errors.js';

export interface AuthProvider {
  /** Value for the Authorization header. */
  header(): Promise<string>;
  /** Forget any cached token (called after a 401). */
  invalidate(): void;
}

export function createAuthProvider(config: Config, fetchImpl: typeof fetch = fetch): AuthProvider {
  const timeoutMs = config.requestTimeoutMs ?? 20_000;
  const auth = config.auth;
  if (auth.mode === 'basic') {
    const value = 'Basic ' + Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
    return { header: async () => value, invalidate() {} };
  }
  return new ClientCredentialsAuth(config.instanceUrl, auth.clientId, auth.clientSecret, fetchImpl, Date.now, timeoutMs);
}

/** OAuth 2.0 client credentials against /oauth_token.do, cached until shortly before expiry. */
export class ClientCredentialsAuth implements AuthProvider {
  private token?: { value: string; expiresAt: number };
  private inflight?: Promise<string>;

  constructor(
    private readonly instanceUrl: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = 20_000,
  ) {}

  async header(): Promise<string> {
    if (this.token && this.token.expiresAt > this.now()) return `Bearer ${this.token.value}`;
    this.inflight ??= this.fetchToken().finally(() => (this.inflight = undefined));
    return `Bearer ${await this.inflight}`;
  }

  invalidate(): void {
    this.token = undefined;
  }

  private async fetchToken(): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.instanceUrl}/oauth_token.do`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const err = e as Error;
      throw new ServiceNowError(
        err.name === 'TimeoutError' || err.name === 'AbortError'
          ? `ServiceNow OAuth token request timed out after ${this.timeoutMs} ms. Is the PDI awake?`
          : `Could not reach ServiceNow for an OAuth token: ${err.message}`,
        504,
      );
    }
    if (!res.ok) {
      throw new ServiceNowError(
        `ServiceNow OAuth token request failed (${res.status}). Check SN_CLIENT_ID/SN_CLIENT_SECRET and that the client credentials grant is enabled.`,
        res.status,
      );
    }
    let json: { access_token?: string; expires_in?: number };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      throw new ServiceNowError('ServiceNow sent a non-JSON OAuth response. The PDI may be hibernating; wake it at developer.servicenow.com.', 502);
    }
    if (!json.access_token) throw new ServiceNowError('ServiceNow OAuth response had no access_token', 502);
    const ttlMs = (json.expires_in ?? 1800) * 1000;
    // refresh a minute early
    this.token = { value: json.access_token, expiresAt: this.now() + Math.max(ttlMs - 60_000, 5_000) };
    return json.access_token;
  }
}
