import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { nullLogger } from '../logger.js';
import { createAuthProvider, type AuthProvider } from './auth.js';
import { NotFoundError, ServiceNowError, ToolInputError } from './errors.js';
import { assertFieldName, assertSysId } from './validate.js';
import type { SnRecord } from './shape.js';

/** Paths the client is allowed to call. Anything else is a programming error. */
const ALLOWED_PATH_PREFIXES = [
  '/api/now/table/',
  '/api/now/stats/',
  '/api/now/cmdb/instance/',
  '/api/now/cmdb/meta/',
  '/api/sn_chg_rest/',
  '/api/sn_km_api/',
  '/api/now/ui/user/current_user',
];

/**
 * Tables tools may touch. A tool can never pick a table from model input; this is a
 * second line of defence in case one ever tries.
 */
export const ALLOWED_TABLES = new Set([
  'incident',
  'change_request',
  'change_task',
  'problem',
  'kb_knowledge',
  'sys_user',
  'sys_user_group',
  'sys_user_grmember',
  'sys_user_has_role',
  'sys_journal_field',
  'cmdb_ci',
  'cmdb_ci_server',
  'cmdb_ci_win_server',
  'cmdb_ci_linux_server',
  'cmdb_ci_appl',
  'cmdb_ci_app_server',
  'cmdb_ci_database',
  'cmdb_ci_db_instance',
  'cmdb_ci_service',
  'cmdb_ci_service_auto',
  'cmdb_ci_computer',
  'cmdb_ci_netgear',
  'cmdb_rel_ci',
  'task_ci',
]);

export interface ListOptions {
  query?: string;
  fields?: readonly string[];
  limit?: number;
  offset?: number;
  /** default 'all' so shape.flatten() can give display values plus reference sys_ids */
  displayValue?: 'true' | 'false' | 'all';
}

export interface ListResult<T = SnRecord> {
  records: T[];
  /** X-Total-Count header, when ServiceNow sends it */
  total?: number;
  /** offset for the next page, or undefined if this was the last page */
  nextOffset?: number;
}

export interface AggregateOptions {
  query?: string;
  groupBy?: readonly string[];
}

export interface AggregateRow {
  count: number;
  /** display values, e.g. { priority: '1 - Critical' } */
  groupBy: Record<string, string>;
  /** raw values, e.g. { priority: '1' }, so the model can filter on what it sees */
  groupByValues: Record<string, string>;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  params?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

export interface ServiceNowClientDeps {
  fetch?: typeof fetch;
  logger?: Logger;
  auth?: AuthProvider;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Thin, defensive ServiceNow REST client.
 * - auth (OAuth client credentials or basic), retried once on 401 with a fresh token
 * - a per-minute call budget so a looping model can't hammer the instance
 * - one retry on 429/503 honoring Retry-After (capped), then a clear error
 * - always sends sysparm_limit and sysparm_exclude_reference_link
 */
export class ServiceNowClient {
  readonly instanceUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger;
  private readonly auth: AuthProvider;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly callTimes: number[] = [];

  constructor(
    private readonly config: Pick<Config, 'instanceUrl' | 'auth' | 'maxRows' | 'rateLimitPerMin' | 'requestTimeoutMs'>,
    deps: ServiceNowClientDeps = {},
  ) {
    this.instanceUrl = config.instanceUrl;
    this.fetchImpl = deps.fetch ?? fetch;
    this.logger = deps.logger ?? nullLogger;
    this.auth = deps.auth ?? createAuthProvider(config as Config, this.fetchImpl);
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? Date.now;
  }

  get maxRows(): number {
    return this.config.maxRows;
  }

  // ---------- Table API ----------

  async list<T = SnRecord>(table: string, opts: ListOptions = {}): Promise<ListResult<T>> {
    this.assertTable(table);
    const limit = this.clampLimit(opts.limit);
    const offset = Math.max(0, opts.offset ?? 0);
    const { data, headers } = await this.requestRaw<{ result: T[] }>(`/api/now/table/${table}`, {
      params: {
        sysparm_query: opts.query || undefined,
        sysparm_fields: opts.fields?.map(assertFieldName).join(','),
        sysparm_limit: limit,
        sysparm_offset: offset || undefined,
        sysparm_display_value: opts.displayValue ?? 'all',
        sysparm_exclude_reference_link: true,
      },
    });
    const records = data.result ?? [];
    const totalHeader = headers.get('x-total-count');
    const total = totalHeader ? Number(totalHeader) : undefined;
    const more = total !== undefined ? offset + records.length < total : records.length === limit;
    return { records, total, nextOffset: more ? offset + records.length : undefined };
  }

  async get<T = SnRecord>(table: string, sysId: string, opts: Pick<ListOptions, 'fields' | 'displayValue'> = {}): Promise<T> {
    this.assertTable(table);
    assertSysId(sysId);
    const data = await this.request<{ result: T }>(`/api/now/table/${table}/${sysId}`, {
      params: {
        sysparm_fields: opts.fields?.map(assertFieldName).join(','),
        sysparm_display_value: opts.displayValue ?? 'all',
        sysparm_exclude_reference_link: true,
      },
    });
    return data.result;
  }

  /** Returns the first record matching the query, or undefined. */
  async findOne<T = SnRecord>(table: string, query: string, opts: Pick<ListOptions, 'fields' | 'displayValue'> = {}): Promise<T | undefined> {
    const { records } = await this.list<T>(table, { ...opts, query, limit: 1 });
    return records[0];
  }

  /** Like findOne but throws NotFoundError with a friendly label. */
  async getOne<T = SnRecord>(table: string, query: string, label: string, opts: Pick<ListOptions, 'fields' | 'displayValue'> = {}): Promise<T> {
    const r = await this.findOne<T>(table, query, opts);
    if (!r) throw new NotFoundError(label);
    return r;
  }

  async create<T = SnRecord>(table: string, body: Record<string, unknown>, opts: Pick<ListOptions, 'fields' | 'displayValue'> = {}): Promise<T> {
    this.assertTable(table);
    const data = await this.request<{ result: T }>(`/api/now/table/${table}`, {
      method: 'POST',
      body,
      params: {
        sysparm_fields: opts.fields?.map(assertFieldName).join(','),
        sysparm_display_value: opts.displayValue ?? 'all',
        sysparm_exclude_reference_link: true,
      },
    });
    return data.result;
  }

  async update<T = SnRecord>(table: string, sysId: string, body: Record<string, unknown>, opts: Pick<ListOptions, 'fields' | 'displayValue'> = {}): Promise<T> {
    this.assertTable(table);
    assertSysId(sysId);
    const data = await this.request<{ result: T }>(`/api/now/table/${table}/${sysId}`, {
      method: 'PATCH',
      body,
      params: {
        sysparm_fields: opts.fields?.map(assertFieldName).join(','),
        sysparm_display_value: opts.displayValue ?? 'all',
        sysparm_exclude_reference_link: true,
      },
    });
    return data.result;
  }

  // ---------- Aggregate API ----------

  async aggregate(table: string, opts: AggregateOptions = {}): Promise<AggregateRow[]> {
    this.assertTable(table);
    const groupBy = opts.groupBy?.map(assertFieldName);
    const data = await this.request<{ result: unknown }>(`/api/now/stats/${table}`, {
      params: {
        sysparm_query: opts.query || undefined,
        sysparm_count: true,
        sysparm_group_by: groupBy?.length ? groupBy.join(',') : undefined,
        sysparm_display_value: true,
      },
    });
    const rows = Array.isArray(data.result) ? data.result : [data.result];
    return rows.map((r) => {
      const row = r as { stats?: { count?: string }; groupby_fields?: { field: string; value: string; display_value?: string }[] };
      return {
        count: Number(row.stats?.count ?? 0),
        groupBy: Object.fromEntries((row.groupby_fields ?? []).map((g) => [g.field, g.display_value || g.value])),
        groupByValues: Object.fromEntries((row.groupby_fields ?? []).map((g) => [g.field, g.value])),
      };
    });
  }

  // ---------- Generic (for specialized APIs: change, CMDB instance, knowledge) ----------

  async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return (await this.requestRaw<T>(path, opts)).data;
  }

  async requestRaw<T>(path: string, opts: RequestOptions = {}): Promise<{ data: T; headers: Headers }> {
    // Check the path as the URL parser normalizes it, so "%2e%2e" can't walk out of an allowed prefix.
    const url = new URL(this.instanceUrl + path);
    const base = new URL(this.instanceUrl);
    const decoded = (() => {
      try {
        return decodeURIComponent(path);
      } catch {
        return '..';
      }
    })();
    if (
      url.origin !== base.origin ||
      decoded.includes('..') ||
      !ALLOWED_PATH_PREFIXES.some((p) => url.pathname.startsWith(p) && path.startsWith(p))
    ) {
      throw new Error(`ServiceNow path not allowed: ${path}`);
    }
    this.takeRateBudget();
    for (const [k, v] of Object.entries(opts.params ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const method = opts.method ?? 'GET';
    const started = this.now();

    let throttled = false;
    let reauthed = false;
    for (;;) {
      const res = await this.doFetch(url, method, opts.body);
      if (res.status === 401 && !reauthed) {
        reauthed = true;
        this.auth.invalidate();
        continue;
      }
      if ((res.status === 429 || res.status === 503) && !throttled) {
        throttled = true;
        const ra = Number(res.headers.get('retry-after'));
        const waitSec = Number.isFinite(ra) && ra > 0 ? ra : 2;
        if (waitSec <= 10) {
          this.logger.log('sn.throttled', { path, status: res.status, waitSec });
          await this.sleep(waitSec * 1000);
          continue;
        }
      }
      this.logger.log('sn.request', { method, path, status: res.status, ms: this.now() - started });
      if (!res.ok) throw await this.toError(res, path);
      if (res.status === 204) return { data: undefined as T, headers: res.headers };
      return { data: await this.parseJson<T>(res), headers: res.headers };
    }
  }

  // ---------- internals ----------

  private async parseJson<T>(res: Response): Promise<T> {
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      const looksHtml = /^\s*</.test(text);
      throw new ServiceNowError(
        looksHtml
          ? 'ServiceNow sent back a web page instead of JSON. A hibernating PDI does this; wake it at developer.servicenow.com and try again.'
          : 'ServiceNow sent a response that was not valid JSON.',
        502,
      );
    }
  }

  private async doFetch(url: URL, method: string, body: unknown): Promise<Response> {
    const authorization = await this.auth.header();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.config.requestTimeoutMs);
    try {
      return await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: authorization,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new ServiceNowError(`ServiceNow did not answer within ${this.config.requestTimeoutMs} ms`, 504);
      throw new ServiceNowError(`Could not reach ServiceNow: ${(e as Error).message}`, 502);
    } finally {
      clearTimeout(timer);
    }
  }

  private async toError(res: Response, path: string): Promise<ServiceNowError> {
    let detail: string | undefined;
    try {
      const j = (await res.json()) as { error?: { message?: string; detail?: string } };
      detail = [j.error?.message, j.error?.detail].filter(Boolean).join(': ') || undefined;
    } catch {
      /* not json (or a hibernation page) */
    }
    const ra = Number(res.headers.get('retry-after')) || undefined;
    const msg =
      res.status === 401
        ? 'ServiceNow rejected the credentials (401). Check the integration user or OAuth client.'
        : res.status === 403
          ? `ServiceNow refused access (403)${detail ? `: ${detail}` : ''}. The integration user may lack a role or ACL for this.`
          : res.status === 404
            ? `Not found in ServiceNow${detail ? `: ${detail}` : ''}`
            : res.status === 429
              ? `ServiceNow is rate limiting this integration. Wait ${ra ?? 'a bit'}s before trying again, and don't retry in a loop.`
              : `ServiceNow returned ${res.status} for ${path}${detail ? `: ${detail}` : ''}`;
    return new ServiceNowError(msg, res.status, detail, ra);
  }

  private takeRateBudget(): void {
    const now = this.now();
    while (this.callTimes.length && this.callTimes[0]! <= now - 60_000) this.callTimes.shift();
    if (this.callTimes.length >= this.config.rateLimitPerMin) {
      throw new ServiceNowError(
        `Local rate limit hit (${this.config.rateLimitPerMin} ServiceNow calls per minute). Slow down; don't page through results to count them, use count_records.`,
        429,
      );
    }
    this.callTimes.push(now);
  }

  private clampLimit(limit?: number): number {
    return Math.min(Math.max(1, limit ?? this.config.maxRows), this.config.maxRows);
  }

  private assertTable(table: string): void {
    if (!ALLOWED_TABLES.has(table)) throw new ToolInputError(`Table "${table}" is not available to this server`);
  }
}
