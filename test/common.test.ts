import { describe, expect, it } from 'vitest';
import { connect } from './helpers/harness.js';
import { dv, mockFetch } from './helpers/mockFetch.js';

const id = (c: string) => c.repeat(32);

describe('count_records', () => {
  it('returns a plain total without group_by', async () => {
    const mf = mockFetch().on('GET', '/api/now/stats/incident', () => ({ result: { stats: { count: '12' } } }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('count_records', { table: 'incident', active: true, priority: 1 });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ table: 'incident', total: 12 });
    expect(r.structuredContent.groups).toBeUndefined();
    const p = mf.calls[0]!.url.searchParams;
    expect(p.get('sysparm_query')).toBe('active=true^priority=1');
    expect(p.get('sysparm_count')).toBe('true');
    expect(p.has('sysparm_group_by')).toBe(false);
    await h.close();
  });

  it('parses groups, sorts by count desc and sums the total', async () => {
    const mf = mockFetch().on('GET', '/api/now/stats/incident', () => ({
      result: [
        { stats: { count: '3' }, groupby_fields: [{ field: 'priority', value: '1', display_value: '1 - Critical' }] },
        { stats: { count: '7' }, groupby_fields: [{ field: 'priority', value: '3', display_value: '3 - Moderate' }] },
        { stats: { count: '1' }, groupby_fields: [{ field: 'priority', value: '', display_value: '' }] },
      ],
    }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('count_records', { table: 'incident', group_by: 'priority', opened_after: '2026-12-01' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      total: 11,
      group_by: 'priority',
      groups: [
        { value: '3 - Moderate', count: 7 },
        { value: '1 - Critical', count: 3 },
        { value: '(empty)', count: 1 },
      ],
    });
    const p = mf.calls[0]!.url.searchParams;
    expect(p.get('sysparm_group_by')).toBe('priority');
    expect(p.get('sysparm_query')).toBe('opened_at>=2026-12-01 00:00:00');
    await h.close();
  });

  it('uses sys_created_on for change_request dates and caps groups at 25', async () => {
    const result = Array.from({ length: 30 }, (_, i) => ({
      stats: { count: String(i + 1) },
      groupby_fields: [{ field: 'assignment_group', value: id('a'), display_value: `Group ${i}` }],
    }));
    const mf = mockFetch().on('GET', '/api/now/stats/change_request', () => ({ result }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('count_records', {
      table: 'change_request',
      group_by: 'assignment_group',
      opened_before: '2026-12-10T12:00:00Z',
      assignment_group: id('b'),
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.groups).toHaveLength(25);
    expect(r.structuredContent.groups[0]).toMatchObject({ value: 'Group 29', count: 30 });
    expect(r.structuredContent.groups_omitted).toBe(5);
    expect(r.structuredContent.total).toBe(465);
    expect(mf.calls[0]!.url.searchParams.get('sysparm_query')).toBe(`assignment_group=${id('b')}^sys_created_on<=2026-12-10 12:00:00`);
    await h.close();
  });

  it('rejects group_by outside the table allowlist, bad sys_ids and bad dates without HTTP calls', async () => {
    const mf = mockFetch();
    const h = await connect({ fetch: mf.fetch });
    const r1 = await h.call('count_records', { table: 'problem', group_by: 'category' });
    expect(r1.isError).toBe(true);
    expect(r1.text).toContain('Allowed: state, priority, assignment_group');
    const r2 = await h.call('count_records', { table: 'incident', group_by: 'short_description' });
    expect(r2.isError).toBe(true);
    const r3 = await h.call('count_records', { table: 'incident', assignment_group: 'Network^ORactive=false' });
    expect(r3.isError).toBe(true);
    const r4 = await h.call('count_records', { table: 'incident', opened_after: 'yesterday' });
    expect(r4.isError).toBe(true);
    const r5 = await h.call('count_records', { table: 'sys_user' });
    expect(r5.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
    await h.close();
  });
});

describe('lookup', () => {
  it('returns every matching user, merged and deduped, and asks instead of guessing', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/sys_user', (c) => {
      const q = c.url.searchParams.get('sysparm_query') ?? '';
      if (q.includes('nameLIKE')) {
        return {
          result: [
            { sys_id: dv(id('1')), name: dv('Beth Anglin'), user_name: dv('beth.anglin'), email: dv('beth.anglin@example.com') },
            { sys_id: dv(id('2')), name: dv('Beth Smith'), user_name: dv('bsmith'), email: dv('') },
          ],
        };
      }
      return { result: [{ sys_id: dv(id('3')), name: dv('Elizabeth Jones'), user_name: dv('beth'), email: dv('') }, { sys_id: dv(id('1')), name: dv('Beth Anglin'), user_name: dv('beth.anglin') }] };
    });
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('lookup', { kind: 'user', name: 'beth' });
    expect(r.isError).toBeFalsy();
    const qs = mf.calls.map((c) => c.url.searchParams.get('sysparm_query'));
    expect(qs).toContain('active=true^nameLIKEbeth^ORDERBYname');
    expect(qs).toContain('active=true^user_nameSTARTSWITHbeth^ORDERBYuser_name');
    const sc = r.structuredContent;
    expect(sc.count).toBe(3);
    expect(sc.candidates.map((c: any) => c.sys_id).sort()).toEqual([id('1'), id('2'), id('3')]);
    // exact user_name match is listed first but still not chosen
    expect(sc.candidates[0]).toMatchObject({ sys_id: id('3'), exact_match: true });
    expect(sc.hint).toContain('Ask the user which one');
    await h.close();
  });

  it('uses an email prefix query when the name looks like an address', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/sys_user', () => ({ result: [{ sys_id: dv(id('1')), name: dv('Beth Anglin'), email: dv('beth.anglin@example.com') }] }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('lookup', { kind: 'user', name: 'beth.anglin@example.com' });
    expect(mf.calls).toHaveLength(1);
    expect(mf.calls[0]!.url.searchParams.get('sysparm_query')).toBe('active=true^emailSTARTSWITHbeth.anglin@example.com^ORDERBYname');
    expect(r.structuredContent.count).toBe(1);
    expect(r.structuredContent.hint).toContain('One match');
    await h.close();
  });

  it('looks up groups and reports no match honestly', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/sys_user_group', () => ({ result: [] }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('lookup', { kind: 'group', name: 'Network' });
    expect(mf.calls[0]!.url.searchParams.get('sysparm_query')).toBe('active=true^nameLIKENetwork^ORDERBYname');
    expect(r.structuredContent.count).toBe(0);
    expect(r.structuredContent.hint).toContain('never invent a sys_id');
    await h.close();
  });

  it('returns CI candidates with their class', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/cmdb_ci', () => ({
      result: [
        { sys_id: dv(id('a')), name: dv('mail01'), sys_class_name: dv('cmdb_ci_linux_server', 'Linux Server') },
        { sys_id: dv(id('b')), name: dv('mail02'), sys_class_name: dv('cmdb_ci_win_server', 'Windows Server') },
      ],
    }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('lookup', { kind: 'ci', name: 'mail' });
    expect(mf.calls[0]!.url.searchParams.get('sysparm_query')).toBe('nameLIKEmail^ORDERBYname');
    expect(mf.calls[0]!.url.searchParams.get('sysparm_fields')).toContain('sys_class_name');
    expect(mf.calls[0]!.url.searchParams.get('sysparm_limit')).toBe('11');
    expect(r.structuredContent.candidates).toEqual([
      { sys_id: id('a'), name: 'mail01', sys_class_name: 'cmdb_ci_linux_server', class_label: 'Linux Server' },
      { sys_id: id('b'), name: 'mail02', sys_class_name: 'cmdb_ci_win_server', class_label: 'Windows Server' },
    ]);
    expect(r.structuredContent.hint).toContain('Ask the user which one');
    await h.close();
  });

  it('caps at 10 candidates and flags more matches', async () => {
    const rows = Array.from({ length: 11 }, (_, i) => ({ sys_id: dv(i.toString(16).padStart(32, '0')), name: dv(`srv${i}`) }));
    const mf = mockFetch().on('GET', '/api/now/table/cmdb_ci', () => ({ result: rows }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('lookup', { kind: 'ci', name: 'srv' });
    expect(r.structuredContent.count).toBe(10);
    expect(r.structuredContent.more_matches).toBe(true);
    expect(r.structuredContent.hint).toContain('More than 10');
    await h.close();
  });

  it('rejects injection without HTTP calls', async () => {
    const mf = mockFetch();
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('lookup', { kind: 'group', name: 'Net^NQname=x' });
    expect(r.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
    await h.close();
  });
});

describe('my-context resource', () => {
  it('reads the current user, groups and roles', async () => {
    const me = id('9');
    const mf = mockFetch()
      .on('GET', '/api/now/ui/user/current_user', () => ({ result: { user_sys_id: me, user_name: 'mcp.agent', user_display_name: 'MCP Agent' } }))
      .on('GET', '/api/now/table/sys_user_grmember', () => ({ result: [{ group: dv(id('c'), 'Service Desk') }, { group: dv(id('d'), 'Network') }] }))
      .on('GET', '/api/now/table/sys_user_has_role', () => ({ result: [{ role: dv(id('e'), 'itil') }, { role: dv(id('e'), 'itil') }, { role: dv(id('f'), 'knowledge') }] }));
    const h = await connect({ fetch: mf.fetch });
    const list = await h.client.listResources();
    expect(list.resources.map((r) => r.uri)).toContain('servicenow://my-context');
    const res: any = await h.client.readResource({ uri: 'servicenow://my-context' });
    const ctx = JSON.parse(res.contents[0].text);
    expect(res.contents[0].mimeType).toBe('application/json');
    expect(ctx).toMatchObject({ user_sys_id: me, user_name: 'mcp.agent', display_name: 'MCP Agent', groups: ['Network', 'Service Desk'], roles: ['itil', 'knowledge'] });
    const gm = mf.calls.find((c) => c.url.pathname.endsWith('sys_user_grmember'))!;
    expect(gm.url.searchParams.get('sysparm_query')).toBe(`user=${me}`);
    expect(gm.url.searchParams.get('sysparm_fields')).toBe('group');
    const hr = mf.calls.find((c) => c.url.pathname.endsWith('sys_user_has_role'))!;
    expect(hr.url.searchParams.get('sysparm_fields')).toBe('role');
    await h.close();
  });

  it('pages past the client row cap up to 50 entries', async () => {
    const me = id('9');
    const mf = mockFetch()
      .on('GET', '/api/now/ui/user/current_user', () => ({ result: { user_sys_id: me, user_name: 'admin' } }))
      .on('GET', '/api/now/table/sys_user_grmember', () => ({ result: [] }))
      .on('GET', '/api/now/table/sys_user_has_role', (c) => {
        const off = Number(c.url.searchParams.get('sysparm_offset') ?? 0);
        const lim = Number(c.url.searchParams.get('sysparm_limit'));
        return { result: Array.from({ length: lim }, (_, i) => ({ role: dv(id('e'), `role${String(off + i).padStart(3, '0')}`) })) };
      });
    const h = await connect({ fetch: mf.fetch });
    const res: any = await h.client.readResource({ uri: 'servicenow://my-context' });
    const ctx = JSON.parse(res.contents[0].text);
    expect(ctx.roles).toHaveLength(50);
    expect(ctx.roles_truncated).toBe(true);
    expect(mf.calls.filter((c) => c.url.pathname.endsWith('sys_user_has_role'))).toHaveLength(2);
    await h.close();
  });
});
