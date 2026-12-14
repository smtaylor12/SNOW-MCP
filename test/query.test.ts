import { describe, expect, it } from 'vitest';
import { QueryBuilder } from '../src/servicenow/query.js';
import { ToolInputError } from '../src/servicenow/errors.js';

const qb = (fields: string[] | null = ['priority', 'state', 'short_description', 'assigned_to', 'opened_at', 'number', 'assignment_group.name']) => new QueryBuilder(fields);

describe('QueryBuilder: building', () => {
  it('joins conditions with ^ in call order and puts ordering last', () => {
    const q = qb().orderByDesc('opened_at').eq('priority', 1).like('short_description', 'vpn').in('state', [1, 2]).build();
    expect(q).toBe('priority=1^short_descriptionLIKEvpn^stateIN1,2^ORDERBYDESCopened_at');
  });

  it('emits every operator in ServiceNow syntax', () => {
    const q = qb(null)
      .eq('a', 'x')
      .neq('b', 'y')
      .like('c', 'z')
      .startsWith('d', 'w')
      .in('e', ['1', '2'])
      .notIn('f', ['3'])
      .gt('g', 1)
      .gte('h', 2)
      .lt('i', 3)
      .lte('j', 4)
      .isEmpty('k')
      .isNotEmpty('l')
      .build();
    expect(q).toBe('a=x^b!=y^cLIKEz^dSTARTSWITHw^eIN1,2^fNOT IN3^g>1^h>=2^i<3^j<=4^kISEMPTY^lISNOTEMPTY');
  });

  it('skips undefined values (optional tool args pass straight through)', () => {
    const q = qb().eq('priority', undefined).neq('state', undefined).like('short_description', undefined).like('number', '')
      .startsWith('number', undefined).in('state', undefined).in('state', []).gt('priority', undefined).after('opened_at', undefined)
      .before('opened_at', undefined).build();
    expect(q).toBe('');
    expect(qb().isEmptyQuery()).toBe(true);
  });

  it('keeps false and 0 (only undefined is skipped)', () => {
    expect(qb(null).eq('active', false).eq('priority', 0).build()).toBe('active=false^priority=0');
  });

  it('last orderBy wins', () => {
    expect(qb().orderBy('number').orderByDesc('priority').build()).toBe('ORDERBYDESCpriority');
    expect(qb().orderBy('number').build()).toBe('ORDERBYnumber');
  });

  it('converts ISO dates to ServiceNow UTC datetimes', () => {
    expect(qb().after('opened_at', '2026-12-01T09:30:00+02:00').build()).toBe('opened_at>=2026-12-01 07:30:00');
    expect(qb().before('opened_at', '2026-12-01').build()).toBe('opened_at<=2026-12-01 00:00:00');
    expect(() => qb().after('opened_at', 'last tuesday')).toThrow(ToolInputError);
  });

  it('allows a dot-walked field when it is on the allowlist', () => {
    expect(qb().eq('assignment_group.name', 'Network').build()).toBe('assignment_group.name=Network');
  });
});

describe('QueryBuilder: hostile input', () => {
  const bad = (fn: () => unknown) => expect(fn).toThrow(ToolInputError);

  it('rejects carets, ^NQ and ^OR injections in values', () => {
    bad(() => qb().eq('short_description', 'x^priority=1'));
    bad(() => qb().like('short_description', 'vpn^NQactive=true'));
    bad(() => qb().eq('state', '1^ORstate=7'));
    bad(() => qb().in('state', ['1', '2^NQpriority=1']));
    bad(() => qb().notIn('state', ['6^NQ']));
    bad(() => qb().startsWith('number', '^'));
  });

  it('rejects newlines and carriage returns', () => {
    bad(() => qb().eq('short_description', 'a\nb'));
    bad(() => qb().eq('short_description', 'a\rb'));
    bad(() => qb().like('short_description', 'line1\r\nline2'));
  });

  it('rejects very long values (5,000 chars) but allows 200', () => {
    bad(() => qb().like('short_description', 'a'.repeat(5000)));
    bad(() => qb().eq('short_description', 'a'.repeat(201)));
    expect(qb().eq('short_description', 'a'.repeat(200)).build()).toHaveLength('short_description='.length + 200);
  });

  it('rejects commas inside IN values (they would split into extra values)', () => {
    bad(() => qb().in('state', ['1,7']));
  });

  it('caps IN lists at 50 values', () => {
    expect(() => qb().in('state', Array.from({ length: 50 }, (_, i) => i))).not.toThrow();
    bad(() => qb().in('state', Array.from({ length: 51 }, (_, i) => i)));
  });

  // BUG (src/servicenow/query.ts notIn): unlike in(), notIn() neither rejects commas nor caps the list,
  // so notIn('state', ['6,7']) silently excludes two states.
  it.fails('rejects commas inside NOT IN values, like IN does', () => {
    bad(() => qb().notIn('state', ['6,7']));
  });

  it('rejects fields that are not on the allowlist', () => {
    bad(() => qb().eq('caller_id', 'x'));
    bad(() => qb().like('description', 'x'));
    bad(() => qb().isEmpty('resolved_at'));
    bad(() => qb().eq('assignment_group.manager', 'x'));
  });

  it('rejects malformed field names even when the allowlist is off', () => {
    for (const f of ['Priority', 'priority=1', 'priority^NQactive', 'a.b.c.d', '.priority', 'priority.', '1priority', 'pri ority', 'priority;drop', 'priority\n', '']) {
      bad(() => qb(null).eq(f, 'x'));
    }
    bad(() => qb(null).orderBy('opened_at^NQactive=true'));
    bad(() => qb(null).orderByDesc('ORDERBYx y'));
  });

  it('documents: orderBy is NOT checked against the allowlist (only field-name syntax)', () => {
    // Sorting cannot leak rows, but tools that let the model pick a sort field must enum it themselves.
    expect(qb(['priority']).orderBy('caller_id').build()).toBe('ORDERBYcaller_id');
  });

  it('accepts operator-looking text inside values (harmless without a caret)', () => {
    expect(qb().like('short_description', 'NQ ORDERBY !=<>= LIKE').build()).toBe('short_descriptionLIKENQ ORDERBY !=<>= LIKE');
  });

  // BUG (src/servicenow/query.ts / validate.ts assertSafeQueryValue): ServiceNow evaluates values
  // that start with "javascript:" in encoded queries (e.g. number=javascript:gs.getUserID()). The
  // builder says dynamic values are "deliberately not supported" but nothing rejects them.
  it.fails('rejects javascript: values, which ServiceNow would evaluate server-side', () => {
    bad(() => qb().eq('number', 'javascript:gs.getUserID()'));
  });
});
