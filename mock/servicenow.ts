/**
 * An in-memory ServiceNow for tests and demos.
 *
 *   const mock = createMockServiceNow({ now: new Date('2026-12-14T12:00:00Z') });
 *   const sn = new ServiceNowClient(config, { fetch: mock.fetch });
 *   mock.throttle(1, 2);            // next API call gets 429 Retry-After: 2
 *   mock.setKnowledgePlugin(false); // Knowledge API answers 404, as if the plugin were missing
 *   mock.requests                   // every request seen, with status
 *   mock.reset()                    // back to the seed data
 *
 * Implements (response shapes as a real instance sends them):
 *   POST /oauth_token.do                                   client_credentials
 *   GET|POST /api/now/table/{table}, GET|PATCH|PUT|DELETE /api/now/table/{table}/{sys_id}
 *   GET /api/now/stats/{table}                             Aggregate API (count, group_by)
 *   GET|POST|PATCH /api/sn_chg_rest/change[/{type}][/{sys_id}]  Change Management API
 *   GET /api/now/cmdb/instance/{class}[/{sys_id}], GET /api/now/cmdb/meta/{class}
 *   GET /api/sn_km_api/knowledge/articles[/{id}]           Knowledge Management API
 *   GET /api/now/ui/user/current_user
 * Auth: Basic (any active sys_user; any password unless `basicPassword` is set) or a Bearer
 * token from /oauth_token.do. Missing/invalid auth -> 401.
 */
import { AGENT_USER, seed, snDate, sysId, type MockDb, type Row } from './data.js';
import { Engine, type DisplayMode } from './engine.js';
import { CLASS_LABEL, JOURNAL_FIELDS, NUMBER_PREFIX, PARENT, isA, isCiClass, refTable } from './schema.js';

export interface FailSpec {
  /** HTTP status to return, e.g. 429, 500, 503 */
  status: number;
  /** how many matching calls fail (default 1) */
  count?: number;
  /** Retry-After header, seconds */
  retryAfter?: number;
  /** response body (default: a ServiceNow-style error) */
  body?: unknown;
  /** only calls whose path matches (default: any /api/ call) */
  match?: string | RegExp;
}

export interface MockOptions {
  /** clock for seed data and new records (default: real now). Each write advances it 1s. */
  now?: Date;
  /** delay every response this long (honors AbortSignal, so client timeouts work) */
  latencyMs?: number;
  /** failures to inject for the first calls */
  failNext?: FailSpec | FailSpec[];
  /** Knowledge Management API plugin installed (default true) */
  knowledgePlugin?: boolean;
  /** if set, Basic auth must use this password */
  basicPassword?: string;
  /** if set, OAuth must use these client credentials */
  oauthClient?: { clientId: string; clientSecret: string };
  /** OAuth token lifetime in seconds (default 1800) */
  tokenTtlSec?: number;
  /** base URL used in reference links when none can be derived from the request */
  baseUrl?: string;
}

export interface MockRequest {
  method: string;
  url: URL;
  path: string;
  params: Record<string, string>;
  body?: unknown;
  status: number;
}

export interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
}

export interface IncomingMock {
  method: string;
  url: URL;
  headers: Headers;
  body?: string;
}

export interface MockServiceNow {
  fetch: typeof fetch;
  /** the store; `db.incident`, `db.cmdb_ci` (all CI classes), `db.sys_journal_field`, ... */
  readonly db: MockDb;
  engine: Engine;
  requests: MockRequest[];
  /** reseed data, clear requests, failures, tokens and options set at runtime */
  reset(): void;
  /** handle one request (what fetch and mock/server.ts both use) */
  handle(req: IncomingMock): Promise<MockResponse>;
  failNext(spec: FailSpec): void;
  /** next `count` API calls answer 429 with Retry-After */
  throttle(count?: number, retryAfterSec?: number): void;
  setKnowledgePlugin(installed: boolean): void;
  /** invalidate every issued OAuth token (next call with one gets 401) */
  revokeTokens(): void;
  /** rows of a table (CI classes and task included), raw values */
  table(name: string): Row[];
  /** find a task by number in any task table */
  byNumber(number: string): Row | undefined;
  /** journal rows for a record, oldest first */
  journal(sysId: string): Row[];
  /** current mock clock */
  now(): Date;
  /** warnings: query parts a real instance would silently ignore */
  readonly warnings: string[];
}

const err = (status: number, message: string, detail: string | null = null): MockResponse => ({
  status,
  headers: {},
  body: { error: { message, detail }, status: 'failure' },
});
const ok = (body: unknown, headers: Record<string, string> = {}, status = 200): MockResponse => ({ status, headers, body });

const NOT_FOUND = () => err(404, 'No Record found', "Record doesn't exist or ACL restricts the record retrieval");
const NO_RESOURCE = () => err(400, 'Requested URI does not represent any resource');

export function createMockServiceNow(opts: MockOptions = {}): MockServiceNow {
  const startNow = opts.now ?? new Date(Math.floor(Date.now() / 60_000) * 60_000);
  let clockOffsetSec = 0;
  let db = seed(startNow);
  let engine = new Engine(db);
  let failures: (FailSpec & { count: number })[] = [];
  let kbInstalled = opts.knowledgePlugin ?? true;
  const tokens = new Map<string, { expiresAt: number; user: string }>();
  let tokenSeq = 0;
  let newSeq = 0;
  const requests: MockRequest[] = [];

  const initFailures = () => {
    failures = (Array.isArray(opts.failNext) ? opts.failNext : opts.failNext ? [opts.failNext] : []).map((f) => ({ ...f, count: f.count ?? 1 }));
  };
  initFailures();

  const now = () => new Date(startNow.getTime() + clockOffsetSec * 1000);
  const tick = () => {
    clockOffsetSec += 1;
    return snDate(now());
  };

  // ---------------- auth ----------------
  function authenticate(req: IncomingMock): { user: Row } | MockResponse {
    const h = req.headers.get('authorization');
    const unauth = err(401, 'User Not Authenticated', 'Required to provide Auth information');
    if (!h) return unauth;
    const [scheme, cred] = h.split(' ', 2) as [string, string | undefined];
    if (/^basic$/i.test(scheme) && cred) {
      const decoded = Buffer.from(cred, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      const userName = i >= 0 ? decoded.slice(0, i) : decoded;
      const password = i >= 0 ? decoded.slice(i + 1) : '';
      const user = db.sys_user?.find((u) => u.user_name === userName && u.active === 'true');
      if (!user || (opts.basicPassword !== undefined && password !== opts.basicPassword)) return unauth;
      return { user };
    }
    if (/^bearer$/i.test(scheme) && cred) {
      const t = tokens.get(cred);
      if (!t || t.expiresAt <= Date.now()) return unauth;
      const user = db.sys_user?.find((u) => u.user_name === t.user);
      return user ? { user } : unauth;
    }
    return unauth;
  }

  function oauthToken(req: IncomingMock): MockResponse {
    if (req.method !== 'POST') return err(405, 'Method not allowed');
    const form = new URLSearchParams(req.body ?? '');
    let clientId = form.get('client_id') ?? '';
    let clientSecret = form.get('client_secret') ?? '';
    const h = req.headers.get('authorization');
    if (h && /^basic /i.test(h)) {
      const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
      [clientId = '', clientSecret = ''] = decoded.split(':');
    }
    const denied: MockResponse = { status: 401, headers: {}, body: { error_description: 'access_denied', error: 'server_error' } };
    if (form.get('grant_type') !== 'client_credentials' && form.get('grant_type') !== 'password') return { status: 400, headers: {}, body: { error_description: 'unsupported_grant_type', error: 'unsupported_grant_type' } };
    if (!clientId || !clientSecret) return denied;
    if (opts.oauthClient && (clientId !== opts.oauthClient.clientId || clientSecret !== opts.oauthClient.clientSecret)) return denied;
    const ttl = opts.tokenTtlSec ?? 1800;
    const token = `mock-token-${++tokenSeq}-${sysId(`token:${tokenSeq}:${clientId}`).slice(0, 12)}`;
    tokens.set(token, { expiresAt: Date.now() + ttl * 1000, user: form.get('username') || AGENT_USER });
    return ok({ access_token: token, refresh_token: `mock-refresh-${tokenSeq}`, scope: 'useraccount', token_type: 'Bearer', expires_in: ttl });
  }

  // ---------------- helpers ----------------
  const baseUrlOf = (req: IncomingMock) => opts.baseUrl ?? req.url.origin;

  function listParams(p: URLSearchParams) {
    const mode = (p.get('sysparm_display_value') ?? 'false').toLowerCase();
    return {
      query: p.get('sysparm_query'),
      fields: p.get('sysparm_fields')?.split(',').map((s) => s.trim()).filter(Boolean),
      limit: p.has('sysparm_limit') ? Math.max(0, parseInt(p.get('sysparm_limit')!, 10) || 0) : 10000,
      offset: Math.max(0, parseInt(p.get('sysparm_offset') ?? '0', 10) || 0),
      mode: (mode === 'true' || mode === 'all' ? mode : 'false') as DisplayMode,
      excludeLinks: (p.get('sysparm_exclude_reference_link') ?? '').toLowerCase() === 'true',
    };
  }

  function nextNumber(table: string): string {
    const prefix = NUMBER_PREFIX[table]!;
    let max = 0;
    for (const r of engine.rows(table)) {
      const m = new RegExp(`^${prefix}(\\d+)$`).exec(r.number ?? '');
      if (m) max = Math.max(max, Number(m[1]));
    }
    const n = max ? max + 1 : 10001;
    return prefix + String(n).padStart(7, '0');
  }

  /** Coerce an incoming JSON value to a stored string; resolve reference display values. */
  function coerce(table: string, field: string, v: unknown): string {
    if (v && typeof v === 'object' && 'value' in (v as object)) v = (v as { value: unknown }).value;
    const s = v === null || v === undefined ? '' : typeof v === 'boolean' ? String(v) : String(v);
    const rt = refTable(table, field);
    if (rt && s && !/^[0-9a-f]{32}$/.test(s)) {
      const target = engine.rows(rt).find((r) => r.name === s || r.number === s || r.user_name === s);
      if (target) return target.sys_id!;
    }
    return s;
  }

  function addJournal(table: string, row: Row, element: string, value: string, user: Row) {
    if (!value.trim()) return;
    db.sys_journal_field!.push({
      sys_id: sysId(`journal:new:${++newSeq}`),
      name: table,
      element,
      element_id: row.sys_id!,
      value,
      sys_created_on: tick(),
      sys_created_by: user.user_name!,
      sys_updated_on: snDate(now()),
      sys_updated_by: user.user_name!,
      sys_mod_count: '0',
    });
  }

  /** Apply field writes, ServiceNow-style side effects included. */
  function applyWrites(table: string, row: Row, body: Record<string, unknown>, user: Row, isNew: boolean) {
    const known = new Set(engine.fields(table));
    const journal: [string, string][] = [];
    for (const [k, v] of Object.entries(body ?? {})) {
      if (k === 'sys_id' && !isNew) continue;
      if (JOURNAL_FIELDS.has(k)) {
        journal.push([k, coerce(table, k, v)]);
        continue;
      }
      if (!known.has(k)) {
        engine.warnings.push(`${table}: ignored write to unknown field "${k}"`);
        continue;
      }
      row[k] = coerce(table, k, v);
    }
    const ts = tick();
    if (isA(table, 'task')) {
      // incident priority is derived from impact x urgency (data lookup); others only if not given
      if (('impact' in body || 'urgency' in body) && (table === 'incident' || !('priority' in body))) {
        const i = Number(row.impact || 3);
        const u = Number(row.urgency || 3);
        row.priority = String(Math.min(5, i + u - 1));
      }
      if (table === 'incident' && 'state' in body) {
        if (row.state === '6' && !row.resolved_at) {
          row.resolved_at = ts;
          row.resolved_by = user.sys_id!;
        }
        if (row.state === '7' && !row.closed_at) {
          row.closed_at = ts;
          row.closed_by = user.sys_id!;
        }
        row.active = ['6', '7', '8'].includes(row.state ?? '') ? 'false' : 'true';
      }
      if (table === 'change_request' && 'state' in body) {
        if (row.state === '3' && !row.closed_at) row.closed_at = ts;
        row.active = ['3', '4'].includes(row.state ?? '') ? 'false' : 'true';
      }
    }
    row.sys_updated_on = ts;
    row.sys_updated_by = user.user_name!;
    if (!isNew) row.sys_mod_count = String(Number(row.sys_mod_count || 0) + 1);
    for (const [element, value] of journal) addJournal(table, row, element, value, user);
  }

  const TASK_DEFAULTS: Record<string, Row> = {
    incident: { state: '1', impact: '3', urgency: '3', priority: '5', active: 'true', contact_type: 'self-service' },
    change_request: { state: '-5', type: 'normal', risk: '3', impact: '3', urgency: '3', priority: '4', approval: 'not requested', active: 'true', on_hold: 'false' },
    change_task: { state: '-5', active: 'true' },
    problem: { state: '101', impact: '3', urgency: '3', priority: '5', active: 'true', known_error: 'false' },
    kb_knowledge: { workflow_state: 'draft', active: 'true', sys_view_count: '0' },
  };

  function createRecord(table: string, body: Record<string, unknown>, user: Row): Row {
    const fields = engine.fields(table);
    const row: Row = Object.fromEntries(fields.filter((f) => !JOURNAL_FIELDS.has(f)).map((f) => [f, '']));
    const ts = snDate(now());
    Object.assign(row, TASK_DEFAULTS[table] ?? {});
    row.sys_id = sysId(`new:${table}:${++newSeq}`);
    row.sys_created_on = ts;
    row.sys_created_by = user.user_name!;
    row.sys_mod_count = '0';
    if (isCiClass(table) || isA(table, 'task')) row.sys_class_name = table;
    if (NUMBER_PREFIX[table]) row.number = nextNumber(table);
    if (isA(table, 'task')) {
      row.opened_at = ts;
      row.opened_by = user.sys_id!;
    }
    applyWrites(table, row, body, user, true);
    engine.storage(table).push(row);
    return row;
  }

  function parseBody(req: IncomingMock): Record<string, unknown> | MockResponse {
    if (!req.body) return {};
    try {
      const j = JSON.parse(req.body);
      if (!j || typeof j !== 'object' || Array.isArray(j)) return err(400, 'Exception while reading request', 'The payload is not valid JSON.');
      return j as Record<string, unknown>;
    } catch {
      return err(400, 'Exception while reading request', 'The payload is not valid JSON.');
    }
  }

  const isResponse = (x: unknown): x is MockResponse => !!x && typeof x === 'object' && 'status' in x && 'headers' in x;

  // ---------------- Table API ----------------
  function tableApi(req: IncomingMock, table: string, id: string | undefined, user: Row): MockResponse {
    if (!engine.isTable(table)) return err(400, `Invalid table ${table}`);
    const p = listParams(req.url.searchParams);
    const base = baseUrlOf(req);
    const render = (r: Row) => engine.render(table, r, { fields: p.fields, mode: p.mode, excludeLinks: p.excludeLinks, baseUrl: base });

    if (!id) {
      if (req.method === 'GET') {
        const all = engine.query(table, p.query);
        const page = all.slice(p.offset, p.offset + p.limit);
        return ok({ result: page.map(render) }, { 'X-Total-Count': String(all.length) });
      }
      if (req.method === 'POST') {
        const body = parseBody(req);
        if (isResponse(body)) return body;
        return ok({ result: render(createRecord(table, body, user)) }, { Location: `${base}/api/now/table/${table}` }, 201);
      }
      return err(405, 'Method not Supported', `${req.method} is not supported for this resource`);
    }

    const row = engine.byId(table, id);
    if (!row) return NOT_FOUND();
    if (req.method === 'GET') return ok({ result: render(row) });
    if (req.method === 'PATCH' || req.method === 'PUT') {
      const body = parseBody(req);
      if (isResponse(body)) return body;
      applyWrites(engine.classOf(row, table), row, body, user, false);
      return ok({ result: render(row) });
    }
    if (req.method === 'DELETE') {
      const store = engine.storage(table);
      store.splice(store.indexOf(row), 1);
      return { status: 204, headers: {} };
    }
    return err(405, 'Method not Supported', `${req.method} is not supported for this resource`);
  }

  // ---------------- Aggregate API ----------------
  function statsApi(req: IncomingMock, table: string): MockResponse {
    if (req.method !== 'GET') return err(405, 'Method not Supported');
    if (!engine.isTable(table)) return err(400, `Invalid table ${table}`);
    const p = req.url.searchParams;
    const rows = engine.query(table, p.get('sysparm_query'));
    const count = (p.get('sysparm_count') ?? '').toLowerCase() === 'true';
    const groupBy = (p.get('sysparm_group_by') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const stats = (n: number) => (count ? { count: String(n) } : {});
    if (!groupBy.length) return ok({ result: { stats: stats(rows.length) } });
    for (const g of groupBy) if (!engine.hasField(table, g)) return err(400, `Invalid group by field: ${g}`);
    const groups = new Map<string, { n: number; fields: { field: string; value: string; display_value: string }[] }>();
    for (const r of rows) {
      const fields = groupBy.map((field) => ({ field, value: engine.raw(table, r, field), display_value: engine.display(table, r, field) }));
      const key = JSON.stringify(fields.map((f) => f.value));
      const g = groups.get(key) ?? { n: 0, fields };
      g.n++;
      groups.set(key, g);
    }
    const sorted = [...groups.values()].sort((a, b) => {
      for (let i = 0; i < groupBy.length; i++) {
        const c = a.fields[i]!.value.localeCompare(b.fields[i]!.value, 'en', { numeric: true });
        if (c) return c;
      }
      return 0;
    });
    return ok({ result: sorted.map((g) => ({ stats: stats(g.n), groupby_fields: g.fields })) });
  }

  // ---------------- Change Management API ----------------
  function changeApi(req: IncomingMock, rest: string[], user: Row): MockResponse {
    // rest: [] | [sys_id] | [type] | [type, sys_id]
    const TYPES = ['normal', 'standard', 'emergency'];
    let type: string | undefined;
    if (rest[0] && TYPES.includes(rest[0])) type = rest.shift();
    const id = rest.shift();
    if (rest.length) return NO_RESOURCE();
    const p = listParams(req.url.searchParams);
    const base = baseUrlOf(req);
    const render = (r: Row) => {
      const all = engine.render('change_request', r, { fields: p.fields, mode: 'all', excludeLinks: true, baseUrl: base });
      return all;
    };
    if (!id) {
      if (req.method === 'GET') {
        let all = engine.query('change_request', p.query);
        if (type) all = all.filter((r) => r.type === type);
        const limit = req.url.searchParams.has('sysparm_limit') ? p.limit : 500;
        return ok({ result: all.slice(p.offset, p.offset + limit).map(render) }, { 'X-Total-Count': String(all.length) });
      }
      if (req.method === 'POST') {
        if (!type) return NO_RESOURCE();
        const body = parseBody(req);
        if (isResponse(body)) return body;
        const row = createRecord('change_request', { ...body, type }, user);
        return ok({ result: render(row) }, {}, 200);
      }
      return err(405, 'Method not Supported');
    }
    const row = engine.byId('change_request', id);
    if (!row || (type && row.type !== type)) return NOT_FOUND();
    if (req.method === 'GET') return ok({ result: render(row) });
    if (req.method === 'PATCH' || req.method === 'PUT') {
      const body = parseBody(req);
      if (isResponse(body)) return body;
      applyWrites('change_request', row, body, user, false);
      return ok({ result: render(row) });
    }
    return err(405, 'Method not Supported');
  }

  // ---------------- CMDB Instance API ----------------
  function cmdbApi(req: IncomingMock, cls: string, id: string | undefined): MockResponse {
    if (req.method !== 'GET') return err(405, 'Method not Supported');
    if (!isCiClass(cls)) return err(400, `Invalid class name: ${cls}`, 'The class name is not a valid CMDB class');
    const base = baseUrlOf(req);
    const p = req.url.searchParams;
    if (!id) {
      const all = engine.query(cls, p.get('sysparm_query'));
      const limit = p.has('sysparm_limit') ? Math.max(0, Number(p.get('sysparm_limit')) || 0) : 1000;
      const offset = Math.max(0, Number(p.get('sysparm_offset')) || 0);
      return ok({ result: all.slice(offset, offset + limit).map((r) => ({ sys_id: r.sys_id, name: r.name })) }, { 'X-Total-Count': String(all.length) });
    }
    const ci = engine.byId(cls, id);
    if (!ci) return err(404, 'No Record found', `No record found for class ${cls} with sys_id ${id}`);
    const ciClass = ci.sys_class_name ?? cls;
    const attributes: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(ci)) {
      const rt = refTable(ciClass, k);
      attributes[k] = rt && v ? engine.refObject(rt, v, base) : v;
    }
    const relType = (t: string) => engine.refObject('cmdb_rel_type', t, base);
    const rels = db.cmdb_rel_ci ?? [];
    const outbound_relations = rels
      .filter((r) => r.parent === id)
      .map((r) => ({ sys_id: r.sys_id, type: relType(r.type!), target: engine.refObject('cmdb_ci', r.child!, base) }));
    const inbound_relations = rels
      .filter((r) => r.child === id)
      .map((r) => ({ sys_id: r.sys_id, type: relType(r.type!), target: engine.refObject('cmdb_ci', r.parent!, base) }));
    return ok({ result: { attributes, outbound_relations, inbound_relations } });
  }

  function cmdbMetaApi(req: IncomingMock, cls: string): MockResponse {
    if (req.method !== 'GET') return err(405, 'Method not Supported');
    if (!isCiClass(cls)) return err(400, `Invalid class name: ${cls}`);
    const children = Object.entries(PARENT)
      .filter(([, parent]) => parent === cls)
      .map(([c]) => c);
    const attributes = engine.fields(cls).map((element) => ({ element, label: element.replace(/_/g, ' '), type: refTable(cls, element) ? 'reference' : 'string' }));
    return ok({
      result: {
        name: cls,
        label: CLASS_LABEL[cls] ?? cls,
        parent: PARENT[cls] ?? '',
        children,
        attributes,
        relationship_rules: [],
        identification_rules: {},
        icon_url: '',
      },
    });
  }

  // ---------------- Knowledge API ----------------
  function stripTags(html: string): string {
    return html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&quot;/g, '"')
      .replace(/&gt;/g, '>')
      .replace(/&lt;/g, '<')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function kbField(row: Row, name: string) {
    const display = engine.display('kb_knowledge', row, name);
    return { display_value: display, name, label: name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), type: refTable('kb_knowledge', name) ? 'reference' : 'string', value: row[name] ?? '' };
  }

  function knowledgeApi(req: IncomingMock, rest: string[]): MockResponse {
    if (!kbInstalled) return err(404, 'Requested URI does not represent any resource', null);
    if (req.method !== 'GET') return err(405, 'Method not Supported');
    const p = req.url.searchParams;
    const fields = (p.get('fields') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const published = (db.kb_knowledge ?? []).filter((r) => r.workflow_state === 'published' && r.active === 'true');
    if (rest[0] === 'articles' && rest[1]) {
      const id = rest[1];
      const row = published.find((r) => r.sys_id === id || r.number === id.toUpperCase());
      if (!row) return err(404, 'Article not found', `No published article with id ${id}`);
      row.sys_view_count = String(Number(row.sys_view_count || 0) + 1);
      return ok({
        result: {
          content: row.text,
          template: false,
          sys_id: row.sys_id,
          number: row.number,
          short_description: row.short_description,
          display_attachments: false,
          attachments: [],
          embedded_content: [],
          fields: Object.fromEntries(fields.map((f) => [f, kbField(row, f)])),
        },
      });
    }
    if (rest[0] !== 'articles' || rest.length > 1) return NO_RESOURCE();
    const query = (p.get('query') ?? '').trim();
    const limit = Math.max(1, Math.min(100, Number(p.get('limit')) || 30));
    const offset = Math.max(0, Number(p.get('offset')) || 0);
    const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
    const scored = published
      .map((r) => {
        const title = (r.short_description ?? '').toLowerCase();
        const body = stripTags(r.text ?? '').toLowerCase();
        let score = 0;
        for (const t of terms) {
          score += (title.split(t).length - 1) * 3;
          score += body.split(t).length - 1;
        }
        return { r, score };
      })
      .filter((x) => !terms.length || x.score > 0)
      .sort((a, b) => b.score - a.score || Number(b.r.sys_view_count) - Number(a.r.sys_view_count));
    const page = scored.slice(offset, offset + limit);
    const articles = page.map(({ r, score }, i) => ({
      link: `?id=kb_article_view&sys_kb_id=${r.sys_id}`,
      rank: offset + i + 1,
      id: `kb_knowledge:${r.sys_id}`,
      title: r.short_description,
      snippet: snippet(stripTags(r.text ?? ''), terms),
      score: Math.round(score * 1000) / 100,
      tags: [],
      number: r.number,
      fields: Object.fromEntries(fields.map((f) => [f, kbField(r, f)])),
    }));
    return ok({
      result: {
        meta: {
          start: offset,
          end: offset + articles.length,
          fields: fields.join(','),
          query,
          filter: p.get('filter') ?? '',
          kb: p.get('kb') ?? '',
          language: p.get('language') ?? 'en',
          count: scored.length,
          ts_query_id: sysId(`ts:${query}`),
          status: { code: 200 },
        },
        articles,
      },
    });
  }

  // ---------------- dispatch ----------------
  async function handle(req: IncomingMock): Promise<MockResponse> {
    const path = req.url.pathname.replace(/\/+$/, '') || '/';
    const params = Object.fromEntries(req.url.searchParams);
    let parsedBody: unknown = req.body;
    try {
      parsedBody = req.body ? JSON.parse(req.body) : undefined;
    } catch {
      /* form body */
    }
    const record = (res: MockResponse) => {
      requests.push({ method: req.method, url: req.url, path, params, body: parsedBody, status: res.status });
      return res;
    };

    // injected failures
    const f = failures.find((x) => (x.match ? (typeof x.match === 'string' ? path.startsWith(x.match) : x.match.test(path)) : path.startsWith('/api/')));
    if (f) {
      f.count--;
      if (f.count <= 0) failures.splice(failures.indexOf(f), 1);
      const headers: Record<string, string> = f.retryAfter !== undefined ? { 'Retry-After': String(f.retryAfter) } : {};
      const body =
        f.body ??
        (f.status === 429
          ? { error: { message: 'Rate limit exceeded', detail: 'Too many requests. Try again later.' }, status: 'failure' }
          : { error: { message: `Simulated failure ${f.status}`, detail: null }, status: 'failure' });
      return record({ status: f.status, headers, body });
    }

    if (path === '/oauth_token.do') return record(oauthToken(req));

    const auth = authenticate(req);
    if (isResponse(auth)) return record(auth);
    const user = auth.user;

    const seg = path.split('/').filter(Boolean).map(decodeURIComponent);
    // /api/now/[v1|v2/]table/...
    if (seg[0] === 'api' && seg[1] === 'now') {
      let s = seg.slice(2);
      if (s[0] && /^v\d+$/.test(s[0])) s = s.slice(1);
      if (s[0] === 'table' && s[1] && s.length <= 3) return record(tableApi(req, s[1], s[2], user));
      if (s[0] === 'stats' && s[1] && s.length === 2) return record(statsApi(req, s[1]));
      if (s[0] === 'cmdb' && s[1] === 'instance' && s[2] && s.length <= 4) return record(cmdbApi(req, s[2], s[3]));
      if (s[0] === 'cmdb' && s[1] === 'meta' && s[2] && s.length === 3) return record(cmdbMetaApi(req, s[2]));
      if (s.join('/') === 'ui/user/current_user') {
        return record(
          ok({
            result: {
              user_sys_id: user.sys_id,
              user_name: user.user_name,
              user_display_name: user.name,
              user_first_name: user.first_name,
              user_last_name: user.last_name,
              user_initials: (user.name ?? '').split(' ').map((w) => w[0]).join(''),
              user_avatar: '',
              user_preferences: {},
            },
          }),
        );
      }
    }
    if (seg[0] === 'api' && seg[1] === 'sn_chg_rest') {
      let s = seg.slice(2);
      if (s[0] && /^v\d+$/.test(s[0])) s = s.slice(1);
      if (s[0] === 'change') return record(changeApi(req, s.slice(1), user));
    }
    if (seg[0] === 'api' && seg[1] === 'sn_km_api' && seg[2] === 'knowledge') return record(knowledgeApi(req, seg.slice(3)));
    return record(NO_RESOURCE());
  }

  // ---------------- fetch adapter ----------------
  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const isReq = typeof Request !== 'undefined' && input instanceof Request;
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
    const method = (init.method ?? (isReq ? (input as Request).method : 'GET')).toUpperCase();
    const headers = new Headers(init.headers ?? (isReq ? (input as Request).headers : undefined));
    let body: string | undefined;
    if (init.body !== undefined && init.body !== null) {
      body = typeof init.body === 'string' ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : await new Response(init.body as ConstructorParameters<typeof Response>[0]).text();
    } else if (isReq) {
      body = (await (input as Request).text()) || undefined;
    }
    const signal = init.signal ?? undefined;
    const abortError = () => new DOMException('This operation was aborted', 'AbortError');
    if (signal?.aborted) throw abortError();
    if (opts.latencyMs && opts.latencyMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, opts.latencyMs);
        const onAbort = () => {
          clearTimeout(t);
          reject(abortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    const res = await handle({ method, url, headers, body });
    const h = new Headers(res.headers);
    if (res.body !== undefined) h.set('content-type', 'application/json;charset=UTF-8');
    return new Response(res.body !== undefined && res.status !== 204 ? JSON.stringify(res.body) : null, { status: res.status, headers: h });
  };

  const api: MockServiceNow = {
    fetch: fetchImpl as typeof fetch,
    get db() {
      return db;
    },
    get engine() {
      return engine;
    },
    set engine(e: Engine) {
      engine = e;
    },
    requests,
    get warnings() {
      return engine.warnings;
    },
    handle,
    reset() {
      clockOffsetSec = 0;
      db = seed(startNow);
      engine = new Engine(db);
      requests.length = 0;
      tokens.clear();
      newSeq = 0;
      kbInstalled = opts.knowledgePlugin ?? true;
      initFailures();
    },
    failNext(spec) {
      failures.push({ ...spec, count: spec.count ?? 1 });
    },
    throttle(count = 1, retryAfterSec = 1) {
      failures.push({ status: 429, count, retryAfter: retryAfterSec });
    },
    setKnowledgePlugin(installed) {
      kbInstalled = installed;
    },
    revokeTokens() {
      tokens.clear();
    },
    table: (name) => engine.rows(name),
    byNumber: (number) => engine.rows('task').find((r) => r.number === number) ?? (db.kb_knowledge ?? []).find((r) => r.number === number),
    journal: (id) =>
      (db.sys_journal_field ?? []).filter((j) => j.element_id === id).sort((a, b) => (a.sys_created_on! < b.sys_created_on! ? -1 : a.sys_created_on! > b.sys_created_on! ? 1 : 0)),
    now,
  };
  return api;
}

/** Cheap extract around the first match, matched terms wrapped in <em>. */
function snippet(text: string, terms: string[], width = 160): string {
  const lower = text.toLowerCase();
  let first = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (first < 0 || i < first)) first = i;
  }
  let start = first < 0 ? 0 : Math.max(0, first - 40);
  if (start > 0) {
    const sp = text.indexOf(' ', start);
    if (sp >= 0 && sp < first) start = sp + 1;
  }
  let s = text.slice(start, start + width);
  if (start > 0) s = '...' + s;
  if (start + width < text.length) s += '...';
  if (!terms.length) return s;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return s.replace(re, '<em>$1</em>');
}

