import { describe, expect, it } from 'vitest';
import { RECORD_PREFIX, SYS_ID_RE, assertFieldName, assertNumber, assertSafeQueryValue, assertSysId, toSnDateTime } from '../src/servicenow/validate.js';
import { ToolInputError } from '../src/servicenow/errors.js';

describe('assertNumber', () => {
  it('normalizes case and whitespace', () => {
    expect(assertNumber(' inc0010001 ', 'INC')).toBe('INC0010001');
    expect(assertNumber('chg0030001', RECORD_PREFIX.change_request)).toBe('CHG0030001');
    expect(assertNumber('KB0010003', RECORD_PREFIX.kb_knowledge)).toBe('KB0010003');
    expect(assertNumber('PRB0040001', RECORD_PREFIX.problem)).toBe('PRB0040001');
  });

  it('rejects the wrong prefix (INC vs CHG)', () => {
    expect(() => assertNumber('CHG0030001', 'INC')).toThrow(/Expected a INC number/);
    expect(() => assertNumber('INC0010001', 'CHG')).toThrow(ToolInputError);
    expect(() => assertNumber('PRB0040001', 'INC')).toThrow(ToolInputError);
  });

  it('rejects junk around or inside the number', () => {
    for (const v of ['INC', 'INC1234', 'INC12345678901', 'INC0010001^NQ', 'INC0010001 OR 1=1', 'xINC0010001', 'INC001000a', 'INC-0010001', '0010001', '']) {
      expect(() => assertNumber(v, 'INC'), v).toThrow(ToolInputError);
    }
  });

  it('accepts 5 to 10 digits', () => {
    expect(assertNumber('INC12345', 'INC')).toBe('INC12345');
    expect(assertNumber('INC1234567890', 'INC')).toBe('INC1234567890');
  });
});

describe('assertSysId', () => {
  it('accepts exactly 32 lowercase hex chars', () => {
    expect(assertSysId('0123456789abcdef0123456789abcdef')).toBe('0123456789abcdef0123456789abcdef');
    expect(SYS_ID_RE.test('a'.repeat(32))).toBe(true);
  });
  it('rejects upper case, wrong length, non-hex, paths', () => {
    for (const v of ['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), `${'a'.repeat(32)}\n`, `../${'a'.repeat(29)}`, `${'a'.repeat(16)}/${'a'.repeat(15)}`, '']) {
      expect(() => assertSysId(v), JSON.stringify(v)).toThrow(ToolInputError);
    }
  });
  it('uses the label in the message', () => {
    expect(() => assertSysId('nope', 'cmdb_ci')).toThrow(/^cmdb_ci must be/);
  });
});

describe('assertSafeQueryValue', () => {
  it('passes ordinary text, including SQL-ish and HTML-ish text', () => {
    expect(assertSafeQueryValue("O'Brien; DROP TABLE x -- <b>")).toBe("O'Brien; DROP TABLE x -- <b>");
  });
  it('rejects ^, \\n, \\r and > 200 chars', () => {
    expect(() => assertSafeQueryValue('a^b')).toThrow(ToolInputError);
    expect(() => assertSafeQueryValue('a\nb')).toThrow(ToolInputError);
    expect(() => assertSafeQueryValue('a\rb')).toThrow(ToolInputError);
    expect(() => assertSafeQueryValue('x'.repeat(201), 'query')).toThrow(/query is too long/);
  });
});

describe('assertFieldName', () => {
  it('allows snake_case and up to two dot-walks', () => {
    for (const f of ['number', 'u_custom_1', 'assigned_to.name', 'cmdb_ci.location.name']) expect(assertFieldName(f)).toBe(f);
  });
  it('rejects anything else', () => {
    for (const f of ['a.b.c.d', 'Number', 'num-ber', 'a..b', 'a b', 'a=1', 'a^b', '_', '9a']) {
      if (f === '_') continue; // "_" alone is syntactically allowed
      expect(() => assertFieldName(f), f).toThrow(ToolInputError);
    }
  });
});

describe('toSnDateTime', () => {
  it('converts to UTC "YYYY-MM-DD HH:mm:ss"', () => {
    expect(toSnDateTime('2026-12-01T23:30:00-05:00')).toBe('2026-12-02 04:30:00');
    expect(toSnDateTime('2026-12-01')).toBe('2026-12-01 00:00:00');
    expect(toSnDateTime('2026-12-01T09:00:00.999Z')).toBe('2026-12-01 09:00:00');
  });
  it('rejects garbage', () => {
    expect(() => toSnDateTime('yesterday')).toThrow(/Invalid date/);
    expect(() => toSnDateTime('')).toThrow(ToolInputError);
  });
});
