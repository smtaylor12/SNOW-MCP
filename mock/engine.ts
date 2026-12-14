/**
 * Record store + encoded query engine for the mock ServiceNow.
 * Knows nothing about HTTP; servicenow.ts maps REST calls onto it.
 */
import type { MockDb, Row } from './data.js';
import { BASE_FIELDS, CLASS_LABEL, JOURNAL_FIELDS, TASK_TABLES, choices, displayField, isA, isCiClass, refTable } from './schema.js';

export type DisplayMode = 'true' | 'false' | 'all';

export interface Condition {
  field: string;
  op: string;
  value: string;
  /** ^OR alternatives */
  or: Condition[];
}

export interface ParsedQuery {
  /** OR of AND-groups (^NQ separates groups) */
  groups: Condition[][];
  order: { field: string; desc: boolean }[];
  /** parts we could not parse */
  invalid: string[];
}

// longest first so "NOT IN" wins over "IN", ">=" over ">", etc.
const OPS = ['NOT LIKE', 'NOT IN', 'ISNOTEMPTY', 'ISEMPTY', 'STARTSWITH', 'ENDSWITH', 'ANYTHING', 'LIKE', 'IN', '!=', '>=', '<=', '=', '>', '<'];
const COND_RE = new RegExp(`^([a-z0-9_.]+?)(${OPS.map((o) => o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})([\\s\\S]*)$`);

export function parseQuery(q: string | null | undefined): ParsedQuery {
  const out: ParsedQuery = { groups: [], order: [], invalid: [] };
  if (!q) return out;
  for (const groupText of q.split('^NQ')) {
    const group: Condition[] = [];
    for (const part of groupText.split('^')) {
      if (!part || part === 'EQ') continue;
      if (part.startsWith('ORDERBYDESC')) {
        out.order.push({ field: part.slice(11), desc: true });
        continue;
      }
      if (part.startsWith('ORDERBY')) {
        out.order.push({ field: part.slice(7), desc: false });
        continue;
      }
      const isOr = part.startsWith('OR') && group.length > 0;
      const text = isOr ? part.slice(2) : part;
      const m = COND_RE.exec(text);
      if (!m) {
        out.invalid.push(part);
        continue;
      }
      const cond: Condition = { field: m[1]!, op: m[2]!, value: m[3] ?? '', or: [] };
      if (isOr) group[group.length - 1]!.or.push(cond);
      else group.push(cond);
    }
    if (group.length) out.groups.push(group);
  }
  return out;
}

export interface EngineOptions {
  baseUrl?: string;
}

export class Engine {
  /** Things a real instance would silently ignore (invalid query fields etc.). */
  readonly warnings: string[] = [];

  constructor(public db: MockDb) {}

  // ---------- tables ----------

  isTable(table: string): boolean {
    return table === 'task' || isCiClass(table) || table in this.db;
  }

  /** Rows of a table, including rows of extended tables (cmdb_ci_server -> linux + win servers). */
  rows(table: string): Row[] {
    if (isCiClass(table)) return (this.db.cmdb_ci ?? []).filter((r) => isA(r.sys_class_name ?? 'cmdb_ci', table));
    if (table === 'task') return TASK_TABLES.flatMap((t) => this.db[t] ?? []);
    return this.db[table] ?? [];
  }

  /** Storage array a row of this table lives in. */
  storage(table: string): Row[] {
    const key = isCiClass(table) ? 'cmdb_ci' : table;
    return (this.db[key] ??= []);
  }

  /** The concrete class of a row (for choices/references). */
  classOf(row: Row, table: string): string {
    return row.sys_class_name && (isCiClass(table) || table === 'task' || isA(row.sys_class_name, 'task')) ? row.sys_class_name : table;
  }

  byId(table: string, sysId: string): Row | undefined {
    if (!sysId) return undefined;
    return this.rows(table).find((r) => r.sys_id === sysId);
  }

  /** Fields a table has: union over its rows, plus system fields and journal fields on tasks. */
  fields(table: string): string[] {
    const set = new Set<string>(BASE_FIELDS);
    for (const r of this.rows(table)) for (const k of Object.keys(r)) set.add(k);
    if (table === 'task' || isA(table, 'task')) for (const j of JOURNAL_FIELDS) set.add(j);
    return [...set];
  }

  hasField(table: string, path: string): boolean {
    const parts = path.split('.');
    let t = table;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (!this.fields(t).includes(p)) return false;
      if (i < parts.length - 1) {
        const rt = refTable(t, p);
        if (!rt) return false;
        t = rt;
      }
    }
    return true;
  }

  // ---------- values ----------

  /** Resolve a (possibly dot-walked) field to the row/table that holds it. */
  private walk(table: string, row: Row, path: string): { table: string; row: Row | undefined; field: string } {
    const parts = path.split('.');
    let t = this.classOf(row, table);
    let r: Row | undefined = row;
    for (let i = 0; i < parts.length - 1 && r; i++) {
      const rt = refTable(t, parts[i]!);
      if (!rt) return { table: t, row: undefined, field: parts[parts.length - 1]! };
      r = this.byId(rt, r[parts[i]!] ?? '');
      t = r ? this.classOf(r, rt) : rt;
    }
    return { table: t, row: r, field: parts[parts.length - 1]! };
  }

  raw(table: string, row: Row, path: string): string {
    const w = this.walk(table, row, path);
    if (!w.row) return '';
    if (JOURNAL_FIELDS.has(w.field)) return '';
    return w.row[w.field] ?? '';
  }

  /** Display value: reference -> referenced record's display field, choice -> label. */
  display(table: string, row: Row, path: string): string {
    const w = this.walk(table, row, path);
    if (!w.row) return '';
    const value = JOURNAL_FIELDS.has(w.field) ? '' : (w.row[w.field] ?? '');
    if (!value) return '';
    if (w.field === 'sys_class_name') return CLASS_LABEL[value] ?? value;
    const rt = refTable(w.table, w.field);
    if (rt) {
      const target = this.byId(rt, value);
      if (!target) return '';
      const df = displayField(this.classOf(target, rt));
      return target[df] ?? '';
    }
    const ch = choices(w.table, w.field);
    if (ch) return ch[value] ?? value;
    return value;
  }

  /** Referenced table of a (possibly dot-walked) field, for rendering links. */
  refOf(table: string, row: Row, path: string): string | undefined {
    const w = this.walk(table, row, path);
    return refTable(w.table, w.field);
  }

  // ---------- query ----------

  matches(table: string, row: Row, q: ParsedQuery): boolean {
    if (!q.groups.length) return true;
    return q.groups.some((g) => g.every((c) => this.test(table, row, c) || c.or.some((o) => this.test(table, row, o))));
  }

  private test(table: string, row: Row, c: Condition): boolean {
    const raw = this.raw(table, row, c.field);
    const isRef = !!this.refOf(table, row, c.field);
    const disp = isRef ? this.display(table, row, c.field) : raw;
    const v = c.value;
    const lc = (s: string) => s.toLowerCase();
    const eq = (x: string) => lc(raw) === lc(x) || (isRef && lc(disp) === lc(x));
    const text = lc(isRef ? disp : raw);
    switch (c.op) {
      case '=':
        return eq(v);
      case '!=':
        return !eq(v);
      case 'LIKE':
        return text.includes(lc(v));
      case 'NOT LIKE':
        return !text.includes(lc(v));
      case 'STARTSWITH':
        return text.startsWith(lc(v));
      case 'ENDSWITH':
        return text.endsWith(lc(v));
      case 'IN':
        return v.split(',').some(eq);
      case 'NOT IN':
        return !v.split(',').some(eq);
      case 'ISEMPTY':
        return raw === '';
      case 'ISNOTEMPTY':
        return raw !== '';
      case 'ANYTHING':
        return true;
      case '>':
        return raw !== '' && compare(raw, v) > 0;
      case '>=':
        return raw !== '' && compare(raw, v) >= 0;
      case '<':
        return raw !== '' && compare(raw, v) < 0;
      case '<=':
        return raw !== '' && compare(raw, v) <= 0;
      default:
        return false;
    }
  }

  /** Run an encoded query against a table. Invalid conditions are ignored, as a real instance does by default. */
  query(table: string, encoded: string | null | undefined): Row[] {
    const q = parseQuery(encoded);
    for (const p of q.invalid) this.warnings.push(`${table}: ignored unparseable query part "${p}"`);
    // ServiceNow ignores conditions on unknown fields (glide.invalid_query.returns_no_rows=false)
    for (const g of q.groups) {
      for (let i = g.length - 1; i >= 0; i--) {
        if (!this.hasField(table, g[i]!.field)) {
          this.warnings.push(`${table}: ignored condition on unknown field "${g[i]!.field}"`);
          g.splice(i, 1);
        }
      }
    }
    q.groups = q.groups.filter((g) => g.length);
    let rows = this.rows(table).filter((r) => this.matches(table, r, q));
    for (const o of [...q.order].reverse()) {
      if (!this.hasField(table, o.field)) {
        this.warnings.push(`${table}: ignored ORDERBY on unknown field "${o.field}"`);
        continue;
      }
      const isRef = (r: Row) => !!this.refOf(table, r, o.field);
      rows = [...rows].sort((a, b) => {
        const av = isRef(a) ? this.display(table, a, o.field) : this.raw(table, a, o.field);
        const bv = isRef(b) ? this.display(table, b, o.field) : this.raw(table, b, o.field);
        return (o.desc ? -1 : 1) * compare(av, bv);
      });
    }
    return rows;
  }

  // ---------- rendering ----------

  render(
    table: string,
    row: Row,
    opts: { fields?: string[]; mode: DisplayMode; excludeLinks: boolean; baseUrl: string },
  ): Record<string, unknown> {
    const fields = opts.fields?.length ? opts.fields : this.fields(table).filter((f) => f in row || JOURNAL_FIELDS.has(f));
    const out: Record<string, unknown> = {};
    for (const f of fields) {
      if (!this.hasField(table, f)) continue; // ServiceNow drops unknown fields silently
      const raw = this.raw(table, row, f);
      const disp = this.display(table, row, f);
      const rt = this.refOf(table, row, f);
      const link = rt && raw && !opts.excludeLinks ? `${opts.baseUrl}/api/now/table/${rt}/${raw}` : undefined;
      if (opts.mode === 'false') out[f] = link ? { link, value: raw } : raw;
      else if (opts.mode === 'true') out[f] = link ? { display_value: disp, link } : disp;
      else out[f] = link ? { display_value: disp, link, value: raw } : { display_value: disp, value: raw };
    }
    return out;
  }

  /** Reference as the CMDB/Change APIs show it. */
  refObject(table: string, sysId: string, baseUrl: string): { display_value: string; link: string; value: string } | '' {
    if (!sysId) return '';
    const r = this.byId(table, sysId);
    const df = r ? displayField(this.classOf(r, table)) : 'name';
    return { display_value: r?.[df] ?? '', link: `${baseUrl}/api/now/table/${table}/${sysId}`, value: sysId };
  }
}

export function compare(a: string, b: string): number {
  const num = /^-?\d+(\.\d+)?$/;
  if (num.test(a) && num.test(b)) return Number(a) - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
}
