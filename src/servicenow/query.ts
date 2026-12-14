import { ToolInputError } from './errors.js';
import { assertFieldName, assertSafeQueryValue, toSnDateTime } from './validate.js';

type Op = '=' | '!=' | 'LIKE' | 'STARTSWITH' | 'IN' | 'NOT IN' | '>' | '>=' | '<' | '<=' | 'ISEMPTY' | 'ISNOTEMPTY';

/**
 * Builds a sysparm_query from typed conditions. The model never writes encoded queries:
 * tools map their typed arguments onto this builder, which checks every field against an
 * allowlist and every value for query-breaking characters.
 *
 *   new QueryBuilder(['priority','state','short_description'])
 *     .eq('priority', '1').like('short_description', 'vpn').orderByDesc('sys_updated_on').build()
 */
export class QueryBuilder {
  private readonly parts: string[] = [];
  private order?: string;
  private readonly allowed: Set<string> | null;

  /** @param allowedFields fields this tool may filter on. Pass null only for internal, fixed queries. */
  constructor(allowedFields: readonly string[] | null) {
    this.allowed = allowedFields ? new Set(allowedFields) : null;
  }

  private field(f: string): string {
    assertFieldName(f);
    if (this.allowed && !this.allowed.has(f)) throw new ToolInputError(`Filtering on "${f}" is not allowed here`);
    return f;
  }

  private add(field: string, op: Op, value?: string): this {
    const f = this.field(field);
    if (op === 'ISEMPTY' || op === 'ISNOTEMPTY') {
      this.parts.push(`${f}${op}`);
      return this;
    }
    if (value === undefined) return this;
    const safe = op === 'IN' || op === 'NOT IN' ? value : assertSafeQueryValue(value, field);
    this.parts.push(`${f}${op}${safe}`);
    return this;
  }

  /** Each helper ignores undefined values, so optional tool arguments can be passed straight through. */
  eq(field: string, value: string | number | boolean | undefined): this {
    return value === undefined ? this : this.add(field, '=', String(value));
  }
  neq(field: string, value: string | number | undefined): this {
    return value === undefined ? this : this.add(field, '!=', String(value));
  }
  like(field: string, value: string | undefined): this {
    return value === undefined || value === '' ? this : this.add(field, 'LIKE', value);
  }
  startsWith(field: string, value: string | undefined): this {
    return value === undefined || value === '' ? this : this.add(field, 'STARTSWITH', value);
  }
  in(field: string, values: readonly (string | number)[] | undefined): this {
    if (!values || values.length === 0) return this;
    return this.add(field, 'IN', this.list(field, values));
  }
  notIn(field: string, values: readonly (string | number)[] | undefined): this {
    if (!values || values.length === 0) return this;
    return this.add(field, 'NOT IN', this.list(field, values));
  }

  /** Each value is checked on its own; the joined list skips the 200-char single-value cap. */
  private list(field: string, values: readonly (string | number)[]): string {
    if (values.length > 50) throw new ToolInputError(`Too many values for ${field} (max 50)`);
    return values
      .map((v) => {
        const s = assertSafeQueryValue(String(v), field);
        if (s.includes(',')) throw new ToolInputError(`${field} values may not contain commas`);
        return s;
      })
      .join(',');
  }
  gt(field: string, value: string | number | undefined): this {
    return value === undefined ? this : this.add(field, '>', String(value));
  }
  gte(field: string, value: string | number | undefined): this {
    return value === undefined ? this : this.add(field, '>=', String(value));
  }
  lt(field: string, value: string | number | undefined): this {
    return value === undefined ? this : this.add(field, '<', String(value));
  }
  lte(field: string, value: string | number | undefined): this {
    return value === undefined ? this : this.add(field, '<=', String(value));
  }
  /** Date filters accept ISO 8601 and convert to ServiceNow's format. */
  after(field: string, iso: string | undefined): this {
    return iso === undefined ? this : this.add(field, '>=', toSnDateTime(iso));
  }
  before(field: string, iso: string | undefined): this {
    return iso === undefined ? this : this.add(field, '<=', toSnDateTime(iso));
  }
  isEmpty(field: string): this {
    return this.add(field, 'ISEMPTY');
  }
  isNotEmpty(field: string): this {
    return this.add(field, 'ISNOTEMPTY');
  }
  /** Built-in "javascript:gs.getUserID()"-style dynamic values are deliberately not supported. */
  orderBy(field: string): this {
    this.order = `ORDERBY${assertFieldName(field)}`;
    return this;
  }
  orderByDesc(field: string): this {
    this.order = `ORDERBYDESC${assertFieldName(field)}`;
    return this;
  }

  isEmptyQuery(): boolean {
    return this.parts.length === 0;
  }

  build(): string {
    return [...this.parts, ...(this.order ? [this.order] : [])].join('^');
  }
}
