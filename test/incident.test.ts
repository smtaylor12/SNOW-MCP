import { afterEach, describe, expect, it } from 'vitest';
import { connect, type Harness } from './helpers/harness.js';
import { dv, mockFetch, type MockFetch } from './helpers/mockFetch.js';

const INC_ID = 'a'.repeat(32);
const GROUP_OLD = 'b'.repeat(32);
const GROUP_NEW = 'c'.repeat(32);
const USER_OLD = 'd'.repeat(32);
const USER_NEW = 'e'.repeat(32);

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function incident(over: Record<string, unknown> = {}) {
  return {
    sys_id: dv(INC_ID),
    number: dv('INC0010001'),
    short_description: dv('Email down for sales'),
    state: dv('2', 'In Progress'),
    priority: dv('3', '3 - Moderate'),
    assignment_group: dv(GROUP_OLD, 'Service Desk'),
    assigned_to: dv(USER_OLD, 'Beth Anglin'),
    close_code: dv(''),
    close_notes: dv(''),
    ...over,
  };
}

const writes = (mf: MockFetch) => mf.calls.filter((c) => c.method === 'POST' || c.method === 'PATCH');
const query = (mf: MockFetch, i: number) => mf.calls[i]!.url.searchParams.get('sysparm_query');

describe('search_incidents', () => {
  it('builds a typed sysparm_query and returns compact rows', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({
      status: 200,
      headers: { 'x-total-count': '12' },
      body: { result: [incident()] },
    }));
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('search_incidents', {
      text: 'email',
      priority: 2,
      assignment_group: 'Service Desk',
      cmdb_ci: 'f'.repeat(32),
      opened_after: '2026-12-01',
      limit: 5,
    });
    expect(r.isError).toBeFalsy();
    expect(query(mf, 0)).toBe(
      `short_descriptionLIKEemail^priority=2^assignment_group.name=Service Desk^cmdb_ci=${'f'.repeat(32)}^active=true^opened_at>=2026-12-01 00:00:00^ORDERBYDESCsys_updated_on`,
    );
    expect(mf.calls[0]!.url.searchParams.get('sysparm_limit')).toBe('5');
    expect(mf.calls[0]!.url.searchParams.get('sysparm_fields')).toContain('short_description');
    expect(r.structuredContent.total).toBe(12);
    expect(r.structuredContent.next_offset).toBe(1);
    expect(r.structuredContent.incidents[0]).toMatchObject({ number: 'INC0010001', assignment_group: 'Service Desk', assignment_group_sys_id: GROUP_OLD });
  });

  it('uses raw state value, group sys_id, and no default active filter when state is given', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [] }));
    h = await connect({ fetch: mf.fetch });
    await h.call('search_incidents', { state: 'resolved', assignment_group: GROUP_NEW, offset: 10 });
    expect(query(mf, 0)).toBe(`state=6^assignment_group=${GROUP_NEW}^ORDERBYDESCsys_updated_on`);
    expect(mf.calls[0]!.url.searchParams.get('sysparm_offset')).toBe('10');
  });

  it("rejects a '^' injection value without calling ServiceNow", async () => {
    const mf = mockFetch();
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('search_incidents', { text: 'x^active=false^NQnumberISNOTEMPTY' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('^');
    expect(mf.calls).toHaveLength(0);
  });

  it('rejects a non-sys_id for assigned_to', async () => {
    const mf = mockFetch();
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('search_incidents', { assigned_to: 'Beth Anglin' });
    expect(r.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
  });
});

describe('create_incident', () => {
  it('returns the existing incident when the correlation_id is found, without POSTing', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [incident()] }));
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('create_incident', { short_description: 'Email down for sales' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.already_existed).toBe(true);
    expect(r.structuredContent.incident.number).toBe('INC0010001');
    expect(query(mf, 0)).toMatch(/^correlation_id=mcp-[0-9a-f]{24}$/);
    expect(writes(mf)).toHaveLength(0);
    expect(h.prompts).toHaveLength(0);
  });

  it('POSTs with correlation fields after the user confirms', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [] }))
      .on('GET', '/api/now/table/sys_user_group', () => ({ result: [{ sys_id: dv(GROUP_NEW), name: dv('Network') }] }))
      .on('POST', '/api/now/table/incident', () => ({ result: { sys_id: dv(INC_ID), number: dv('INC0010099') } }));
    h = await connect({ fetch: mf.fetch, confirm: true });
    const r = await h.call('create_incident', { short_description: 'VPN down', urgency: 2, impact: 2, category: 'network', assignment_group: GROUP_NEW });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ done: true, number: 'INC0010099', sys_id: INC_ID, already_existed: false });
    expect(h.prompts[0]).toContain('Create incident');
    expect(h.prompts[0]).toContain('assignment_group: "Network"');
    const posts = writes(mf);
    expect(posts).toHaveLength(1);
    const corr = query(mf, 0)!.replace('correlation_id=', '');
    expect(posts[0]!.body).toMatchObject({
      short_description: 'VPN down',
      urgency: '2',
      impact: '2',
      category: 'network',
      assignment_group: GROUP_NEW,
      correlation_id: corr,
      correlation_display: 'servicenow-mcp',
    });
  });

  it('does not POST when the user declines', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [] }))
      .on('POST', '/api/now/table/incident', () => ({ result: {} }));
    h = await connect({ fetch: mf.fetch, confirm: false });
    const r = await h.call('create_incident', { short_description: 'VPN down' });
    expect(r.structuredContent.done).toBe(false);
    expect(writes(mf)).toHaveLength(0);
  });

  it('rejects a short_description over 160 chars', async () => {
    const mf = mockFetch();
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('create_incident', { short_description: 'x'.repeat(161) });
    expect(r.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
  });
});

describe('add_work_note', () => {
  function setup() {
    return mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [incident()] }))
      .on('PATCH', `/api/now/table/incident/${INC_ID}`, () => ({ result: { sys_id: dv(INC_ID), number: dv('INC0010001') } }));
  }

  it('writes work_notes by default and says it is internal', async () => {
    const mf = setup();
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('add_work_note', { number: 'INC0010001', text: 'Restarted the mail relay' });
    expect(r.structuredContent.done).toBe(true);
    expect(h.prompts[0]).toContain('internal work note');
    expect(writes(mf)[0]!.body).toEqual({ work_notes: 'Restarted the mail relay' });
  });

  it('writes comments for visibility=comment and says the caller will see it', async () => {
    const mf = setup();
    h = await connect({ fetch: mf.fetch });
    await h.call('add_work_note', { number: 'INC0010001', text: 'We are on it', visibility: 'comment' });
    expect(h.prompts[0]).toContain('CUSTOMER-VISIBLE');
    expect(writes(mf)[0]!.body).toEqual({ comments: 'We are on it' });
  });

  it('does not PATCH when the user declines', async () => {
    const mf = setup();
    h = await connect({ fetch: mf.fetch, confirm: false });
    const r = await h.call('add_work_note', { number: 'INC0010001', text: 'note' });
    expect(r.structuredContent.done).toBe(false);
    expect(writes(mf)).toHaveLength(0);
  });
});

describe('assign_incident', () => {
  it('shows old -> new names in the preview and PATCHes sys_ids', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [incident()] }))
      .on('GET', '/api/now/table/sys_user_group', () => ({ result: [{ sys_id: dv(GROUP_NEW), name: dv('Network') }] }))
      .on('GET', '/api/now/table/sys_user', () => ({ result: [{ sys_id: dv(USER_NEW), name: dv('Fred Luddy') }] }))
      .on('GET', '/api/now/table/sys_user_grmember', () => ({ result: [{ sys_id: dv('9'.repeat(32)) }] }))
      .on('PATCH', `/api/now/table/incident/${INC_ID}`, () => ({
        result: { number: dv('INC0010001'), assignment_group: dv(GROUP_NEW, 'Network'), assigned_to: dv(USER_NEW, 'Fred Luddy') },
      }));
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('assign_incident', { number: 'INC0010001', assignment_group: GROUP_NEW, assigned_to: USER_NEW });
    expect(r.isError).toBeFalsy();
    expect(h.prompts[0]).toContain('assignment_group: "Service Desk" → "Network"');
    expect(h.prompts[0]).toContain('assigned_to: "Beth Anglin" → "Fred Luddy"');
    expect(h.prompts[0]).not.toContain('warning');
    expect(writes(mf)[0]!.body).toEqual({ assignment_group: GROUP_NEW, assigned_to: USER_NEW });
  });

  it('warns when the assignee is not in the group', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [incident()] }))
      .on('GET', '/api/now/table/sys_user', () => ({ result: [{ sys_id: dv(USER_NEW), name: dv('Fred Luddy') }] }))
      .on('GET', '/api/now/table/sys_user_grmember', () => ({ result: [] }))
      .on('PATCH', `/api/now/table/incident/${INC_ID}`, () => ({ result: { number: dv('INC0010001') } }));
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('assign_incident', { number: 'INC0010001', assigned_to: USER_NEW });
    expect(h.prompts[0]).toContain('not a member');
    expect(r.structuredContent.warning).toContain('not a member');
    expect(writes(mf)[0]!.body).toEqual({ assigned_to: USER_NEW });
  });

  it('rejects a bad sys_id and an unknown group', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [incident()] }))
      .on('GET', '/api/now/table/sys_user_group', () => ({ result: [] }));
    h = await connect({ fetch: mf.fetch });
    const bad = await h.call('assign_incident', { number: 'INC0010001', assignment_group: 'Network' });
    expect(bad.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
    const unknown = await h.call('assign_incident', { number: 'INC0010001', assignment_group: GROUP_NEW });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('not found');
    expect(writes(mf)).toHaveLength(0);
  });

  it('does not PATCH when the user declines', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [incident()] }))
      .on('GET', '/api/now/table/sys_user_group', () => ({ result: [{ sys_id: dv(GROUP_NEW), name: dv('Network') }] }))
      .on('GET', '/api/now/table/sys_user_grmember', () => ({ result: [{ sys_id: dv('9'.repeat(32)) }] }));
    h = await connect({ fetch: mf.fetch, confirm: false });
    const r = await h.call('assign_incident', { number: 'INC0010001', assignment_group: GROUP_NEW });
    expect(r.structuredContent.done).toBe(false);
    expect(writes(mf)).toHaveLength(0);
  });
});

describe('resolve_incident', () => {
  const args = { number: 'INC0010001', close_code: 'Solved (Permanently)', close_notes: 'Replaced the failed disk.' };

  it('refuses priority 1 incidents', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [incident({ priority: dv('1', '1 - Critical') })] }));
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('resolve_incident', args);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ServiceNow UI');
    expect(writes(mf)).toHaveLength(0);
    expect(h.prompts).toHaveLength(0);
  });

  it('refuses missing or too-short close notes', async () => {
    const mf = mockFetch();
    h = await connect({ fetch: mf.fetch });
    const missing = await h.call('resolve_incident', { number: 'INC0010001', close_code: 'Solved (Permanently)' });
    expect(missing.isError).toBe(true);
    const short = await h.call('resolve_incident', { ...args, close_notes: '   fixed   ' });
    expect(short.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
  });

  it('refuses an unknown close code', async () => {
    const mf = mockFetch();
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('resolve_incident', { ...args, close_code: 'Fixed' });
    expect(r.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
  });

  it('refuses incidents that are already resolved or closed', async () => {
    for (const st of [dv('6', 'Resolved'), dv('7', 'Closed')]) {
      const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [incident({ state: st })] }));
      h = await connect({ fetch: mf.fetch });
      const r = await h.call('resolve_incident', args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('already');
      expect(writes(mf)).toHaveLength(0);
      await h.close();
      h = undefined;
    }
  });

  it('sends state=6 with close_code and close_notes after confirmation', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({ result: [incident()] }))
      .on('PATCH', `/api/now/table/incident/${INC_ID}`, () => ({
        result: { number: dv('INC0010001'), state: dv('6', 'Resolved'), close_code: dv('Solved (Permanently)') },
      }));
    h = await connect({ fetch: mf.fetch });
    const r = await h.call('resolve_incident', args);
    expect(r.isError).toBeFalsy();
    expect(h.prompts[0]).toContain('state: "In Progress" → "Resolved"');
    expect(writes(mf)).toHaveLength(1);
    expect(writes(mf)[0]!.body).toEqual({ state: '6', close_code: 'Solved (Permanently)', close_notes: 'Replaced the failed disk.' });
    expect(r.structuredContent.incident.state).toBe('Resolved');
  });

  it('does not PATCH when the user declines', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/incident', () => ({ result: [incident()] }));
    h = await connect({ fetch: mf.fetch, confirm: false });
    const r = await h.call('resolve_incident', args);
    expect(r.structuredContent.done).toBe(false);
    expect(writes(mf)).toHaveLength(0);
  });
});

describe('investigate_incident prompt', () => {
  it('is registered and steers the investigation', async () => {
    h = await connect({ fetch: mockFetch().fetch });
    const list = await h.client.listPrompts();
    expect(list.prompts.map((p) => p.name)).toContain('investigate_incident');
    const p = await h.client.getPrompt({ name: 'investigate_incident', arguments: { number: 'inc0010001' } });
    const text = (p.messages[0]!.content as { text: string }).text;
    expect(text).toContain('get_incident');
    expect(text).toContain('analyze_ci_impact');
    expect(text).toContain('search_knowledge');
    expect(text).toContain('INC0010001');
  });
});
