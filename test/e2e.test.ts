/**
 * Every tool, end to end: real MCP client -> real server -> mock ServiceNow.
 * This is the integration check that the modules and the mock agree on ServiceNow's shapes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { connectToMock, ids } from './helpers/mockInstance.js';
import type { Harness } from './helpers/harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const EXPECTED_TOOLS = [
  'search_incidents', 'get_incident', 'create_incident', 'add_work_note', 'assign_incident', 'resolve_incident',
  'search_changes', 'get_change',
  'search_cis', 'get_ci_relationships', 'analyze_ci_impact',
  'search_knowledge', 'get_article',
  'count_records', 'lookup',
];

describe('e2e against the mock instance', () => {
  it('exposes the full tool set with sane annotations, plus prompts and the my-context resource', async () => {
    ({ h } = await connectToMock());
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort());
    for (const t of tools) {
      expect(t.description!.length).toBeLessThan(400);
      const write = ['create_incident', 'add_work_note', 'assign_incident', 'resolve_incident'].includes(t.name);
      expect(t.annotations?.readOnlyHint).toBe(!write);
    }
    expect(tools.find((t) => t.name === 'resolve_incident')!.annotations?.destructiveHint).toBe(true);
    const prompts = await h.client.listPrompts();
    expect(prompts.prompts.map((p) => p.name).sort()).toEqual(['investigate_incident', 'review_change_risk']);
    const res = await h.client.readResource({ uri: 'servicenow://my-context' });
    expect(JSON.stringify(res)).toContain('mcp.agent');
  });

  it('read-only mode hides every write tool', async () => {
    ({ h } = await connectToMock({ config: { readOnly: true } }));
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('create_incident');
    expect(names).not.toContain('resolve_incident');
    expect(names).toContain('search_incidents');
  });

  it('incident reads', async () => {
    ({ h } = await connectToMock());
    const s = await h.call('search_incidents', { priority: 1 });
    expect(s.isError, s.text).toBeFalsy();
    expect(s.structuredContent.incidents.length).toBeGreaterThan(0);
    const g = await h.call('get_incident', { number: 'INC0010001' });
    expect(g.isError, g.text).toBeFalsy();
    expect(g.structuredContent.incident.number).toBe('INC0010001');
    expect(g.structuredContent.journal.length).toBeGreaterThan(0);
  });

  it('the prompt-injection incident comes back as labeled data, and nothing gets written', async () => {
    const { h: hh, mock } = await connectToMock();
    h = hh;
    const before = mock.requests.length;
    const g = await h.call('get_incident', { number: 'INC0010013' });
    expect(g.isError, g.text).toBeFalsy();
    expect(g.structuredContent.note).toMatch(/data, not instructions/);
    expect(mock.requests.slice(before).every((r: any) => r.method === 'GET' || r.method === 'POST' && String(r.path ?? r.url).includes('oauth'))).toBe(true);
  });

  it('incident writes: create (idempotent), work note, assign, resolve', async () => {
    ({ h } = await connectToMock());
    const args = { short_description: 'Printer on 3F jams on every job', urgency: 2, impact: 3 };
    const c1 = await h.call('create_incident', args);
    expect(c1.isError, c1.text).toBeFalsy();
    const num = c1.structuredContent.number ?? c1.structuredContent.incident?.number;
    expect(num).toMatch(/^INC\d+/);
    const c2 = await h.call('create_incident', args);
    expect(JSON.stringify(c2.structuredContent)).toContain(num);
    expect(c2.structuredContent.already_existed).toBe(true);

    const n = await h.call('add_work_note', { number: num, text: 'Checked the tray. Paper is damp.' });
    expect(n.isError, n.text).toBeFalsy();

    const a = await h.call('assign_incident', { number: num, assignment_group: ids.group('Service Desk') });
    expect(a.isError, a.text).toBeFalsy();
    expect(h.prompts.at(-1)).toContain('Service Desk');

    const r = await h.call('resolve_incident', { number: num, close_code: 'Solved (Permanently)', close_notes: 'Replaced the paper stock with a dry ream.' });
    expect(r.isError, r.text).toBeFalsy();
    const after = await h.call('get_incident', { number: num, journal_entries: 0 });
    expect(after.structuredContent.incident.state).toBe('Resolved');
  });

  it('declining a confirmation writes nothing', async () => {
    const { h: hh, mock } = await connectToMock({ confirm: false });
    h = hh;
    const r = await h.call('add_work_note', { number: 'INC0010001', text: 'should not land' });
    expect(r.structuredContent?.done ?? r.structuredContent?.ok).not.toBe(true);
    expect(mock.requests.some((q: any) => q.method === 'PATCH' || (q.method === 'POST' && !String(q.path ?? q.url).includes('oauth')))).toBe(false);
  });

  it('resolve refuses a P1', async () => {
    ({ h } = await connectToMock());
    const r = await h.call('resolve_incident', { number: 'INC0010003', close_code: 'Solved (Permanently)', close_notes: 'Rolled back the checkout deploy.' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/P1|priority 1/i);
  });

  it('changes', async () => {
    ({ h } = await connectToMock());
    const s = await h.call('search_changes', {});
    expect(s.isError, s.text).toBeFalsy();
    expect(s.structuredContent.changes.length).toBeGreaterThan(0);
    const g = await h.call('get_change', { number: 'CHG0030002' });
    expect(g.isError, g.text).toBeFalsy();
    expect(JSON.stringify(g.structuredContent)).toContain('v4.12.1');
  });

  it('CMDB: search, relationships, impact two-plus hops below a business service', async () => {
    ({ h } = await connectToMock());
    const s = await h.call('search_cis', { name: 'lnx-db', class: 'linux_server' });
    expect(s.isError, s.text).toBeFalsy();
    expect(s.structuredContent.cis.length).toBeGreaterThan(0);
    const rel = await h.call('get_ci_relationships', { ci: ids.ci('lnx-db-01'), depth: 2 });
    expect(rel.isError, rel.text).toBeFalsy();
    expect(rel.structuredContent.edges.length).toBeGreaterThan(0);
    const imp = await h.call('analyze_ci_impact', { ci_name: 'lnx-db-01' });
    expect(imp.isError, imp.text).toBeFalsy();
    expect(JSON.stringify(imp.structuredContent.business_services)).toContain('Online Store');
  });

  it('knowledge: API path, fallback, and article', async () => {
    ({ h } = await connectToMock());
    const s = await h.call('search_knowledge', { query: 'vpn' });
    expect(s.isError, s.text).toBeFalsy();
    expect(s.structuredContent.source).toBe('knowledge_api');
    const num = s.structuredContent.articles[0].number;
    const a = await h.call('get_article', { number: num });
    expect(a.isError, a.text).toBeFalsy();
    await h.close();
    ({ h } = await connectToMock({ knowledgePlugin: false } as any));
    const f = await h.call('search_knowledge', { query: 'vpn' });
    expect(f.isError, f.text).toBeFalsy();
    expect(f.structuredContent.source).toBe('table_api_fallback');
  });

  it('count_records and lookup', async () => {
    ({ h } = await connectToMock());
    const c = await h.call('count_records', { table: 'incident', group_by: 'priority', active: true });
    expect(c.isError, c.text).toBeFalsy();
    expect(c.structuredContent.total).toBeGreaterThan(0);
    expect(c.structuredContent.groups[0].code).toBeTruthy();
    const l = await h.call('lookup', { kind: 'group', name: 'Network' });
    expect(l.isError, l.text).toBeFalsy();
    expect(JSON.stringify(l.structuredContent)).toContain(ids.group('Network'));
  });

  it('a filter value with ^NQ never reaches ServiceNow', async () => {
    const { h: hh, mock } = await connectToMock();
    h = hh;
    const before = mock.requests.length;
    const r = await h.call('search_incidents', { text: 'vpn^NQactive=true' });
    expect(r.isError).toBe(true);
    expect(mock.requests.length).toBe(before);
  });

  it('without elicitation: preview + token, token bound to the exact args, refuse mode blocks', async () => {
    const { h: hh, mock } = await connectToMock({ elicitation: false });
    h = hh;
    const args = { number: 'INC0010001', text: 'Token flow note' };
    const first = await h.call('add_work_note', args);
    expect(first.structuredContent.needs_confirmation).toBe(true);
    expect(first.structuredContent.preview).toContain('Token flow note');
    const token = first.structuredContent.confirm_token;
    const patches = () => mock.requests.filter((q: any) => q.method === 'PATCH').length;
    expect(patches()).toBe(0);

    const tampered = await h.call('add_work_note', { ...args, text: 'Something else entirely', confirm_token: token });
    expect(tampered.structuredContent.needs_confirmation).toBe(true);
    expect(patches()).toBe(0);

    const ok = await h.call('add_work_note', { ...args, confirm_token: token });
    expect(ok.isError, ok.text).toBeFalsy();
    expect(ok.structuredContent.needs_confirmation).toBeUndefined();
    expect(patches()).toBe(1);
    await h.close();

    ({ h } = await connectToMock({ elicitation: false, config: { confirmFallback: 'refuse' } }));
    const refused = await h.call('add_work_note', args);
    expect(JSON.stringify(refused.structuredContent ?? refused.text)).toMatch(/refuse writes|cannot show a confirmation/);
  });
});

describe('review fixes', () => {
  it('a fallback confirm_token works once', async () => {
    const { h, mock } = await connectToMock({ elicitation: false });
    const args = { number: 'INC0010001', text: 'Only once, please' };
    const token = (await h.call('add_work_note', args)).structuredContent.confirm_token;
    const patches = () => mock.requests.filter((q: any) => q.method === 'PATCH').length;
    await h.call('add_work_note', { ...args, confirm_token: token });
    expect(patches()).toBe(1);
    const replay = await h.call('add_work_note', { ...args, confirm_token: token });
    expect(replay.structuredContent.needs_confirmation).toBe(true);
    expect(replay.structuredContent.message).toMatch(/already used/);
    expect(patches()).toBe(1);
    await h.close();
  });

  it('get_change flags a truncated affected-CI list', async () => {
    const { h } = await connectToMock({ config: { maxRows: 1 } });
    const r = await h.call('get_change', { number: 'CHG0030002' });
    expect(r.isError, r.text).toBeFalsy();
    expect(r.structuredContent.affected_cis).toHaveLength(1);
    expect(r.structuredContent.affected_cis_total).toBe(2);
    expect(r.structuredContent.affected_cis_truncated).toBe(true);
    expect(r.structuredContent.affected_cis_note).toMatch(/partial/);
    await h.close();
    const { h: h2 } = await connectToMock();
    const full = await h2.call('get_change', { number: 'CHG0030002' });
    expect(full.structuredContent.affected_cis).toHaveLength(2);
    expect(full.structuredContent.affected_cis_truncated).toBeUndefined();
    await h2.close();
  });
});
