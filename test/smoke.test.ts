import { describe, expect, it } from 'vitest';
import { connect } from './helpers/harness.js';
import { dv, mockFetch } from './helpers/mockFetch.js';

describe('server smoke', () => {
  it('lists tools and runs get_incident end to end', async () => {
    const mf = mockFetch()
      .on('GET', '/api/now/table/incident', () => ({
        result: [{ sys_id: dv('a'.repeat(32)), number: dv('INC0010001'), short_description: dv('<b>VPN</b> down'), assigned_to: dv('b'.repeat(32), 'Beth Anglin') }],
      }))
      .on('GET', '/api/now/table/sys_journal_field', () => ({ result: [] }));
    const h = await connect({ fetch: mf.fetch });
    const tools = await h.client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain('get_incident');
    const r = await h.call('get_incident', { number: 'inc0010001' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.incident).toMatchObject({ number: 'INC0010001', short_description: 'VPN down', assigned_to: 'Beth Anglin', assigned_to_sys_id: 'b'.repeat(32) });
    expect(mf.calls[0]!.url.searchParams.get('sysparm_query')).toBe('number=INC0010001');
    await h.close();
  });

  it('rejects a bad incident number without calling ServiceNow', async () => {
    const mf = mockFetch();
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('get_incident', { number: 'CHG0000001' });
    expect(r.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
    await h.close();
  });
});
