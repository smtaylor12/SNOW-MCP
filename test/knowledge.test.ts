import { describe, expect, it } from 'vitest';
import { connect } from './helpers/harness.js';
import { dv, mockFetch } from './helpers/mockFetch.js';

const SYS = 'a'.repeat(32);

const kmResponse = {
  result: {
    meta: { start: 0, end: 2, count: 12, status: { code: 200 } },
    articles: [
      {
        link: '?id=kb_article_view&sys_kb_id=' + SYS,
        id: SYS,
        title: 'Fix <b>VPN</b> drops',
        snippet: 'When the <em>vpn</em> client disconnects ' + 'x'.repeat(600),
        score: 12.3,
        number: 'KB0000011',
        fields: {
          short_description: { display_value: 'Fix VPN drops', value: 'Fix VPN drops' },
          number: { display_value: 'KB0000011', value: 'KB0000011' },
          kb_category: { display_value: 'Network', value: 'c'.repeat(32) },
          sys_updated_on: { display_value: '2026-11-01 10:00:00', value: '2026-11-01 10:00:00' },
        },
      },
    ],
  },
};

describe('search_knowledge', () => {
  it('calls the Knowledge Management API with the right params and returns snippets', async () => {
    const mf = mockFetch().on('GET', '/api/sn_km_api/knowledge/articles', () => kmResponse);
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('search_knowledge', { query: 'vpn drops' });
    expect(r.isError).toBeFalsy();
    const p = mf.calls[0]!.url.searchParams;
    expect(mf.calls[0]!.url.pathname).toBe('/api/sn_km_api/knowledge/articles');
    expect(p.get('query')).toBe('vpn drops');
    expect(p.get('limit')).toBe('5');
    expect(p.get('fields')).toBe('short_description,number,kb_category,sys_updated_on');
    expect(p.has('offset')).toBe(false);
    const sc = r.structuredContent;
    expect(sc.source).toBe('knowledge_api');
    expect(sc.total).toBe(12);
    expect(sc.next_offset).toBe(1);
    const a = sc.articles[0];
    expect(a).toMatchObject({
      number: 'KB0000011',
      sys_id: SYS,
      title: 'Fix VPN drops',
      score: 12.3,
      category: 'Network',
      link: 'https://dev00000.service-now.com/kb_view.do?sysparm_article=KB0000011',
    });
    expect(a.snippet).not.toContain('<em>');
    expect(a.snippet.length).toBeLessThan(360);
    await h.close();
  });

  it('caps limit at 10 and passes offset', async () => {
    const mf = mockFetch().on('GET', '/api/sn_km_api/knowledge/articles', () => kmResponse);
    const h = await connect({ fetch: mf.fetch });
    const bad = await h.call('search_knowledge', { query: 'vpn', limit: 50 });
    expect(bad.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
    await h.call('search_knowledge', { query: 'vpn', limit: 10, offset: 5 });
    expect(mf.calls[0]!.url.searchParams.get('limit')).toBe('10');
    expect(mf.calls[0]!.url.searchParams.get('offset')).toBe('5');
    await h.close();
  });

  it('falls back to the Table API on 404 and says so', async () => {
    const mf = mockFetch()
      .on('GET', '/api/sn_km_api/knowledge/articles', () => ({ status: 404, body: { error: { message: 'Requested URI does not represent any resource' } } }))
      .on('GET', '/api/now/table/kb_knowledge', () => ({
        result: [{ sys_id: dv(SYS), number: dv('KB0000020'), short_description: dv('VPN setup'), text: dv('<p>Install the ' + 'y'.repeat(800) + '</p>'), kb_category: dv('c'.repeat(32), 'Network') }],
      }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('search_knowledge', { query: 'vpn' });
    expect(r.isError).toBeFalsy();
    expect(mf.calls).toHaveLength(2);
    expect(mf.calls[1]!.url.searchParams.get('sysparm_query')).toBe('workflow_state=published^short_descriptionLIKEvpn^ORDERBYDESCsys_updated_on');
    expect(mf.calls[1]!.url.searchParams.get('sysparm_limit')).toBe('5');
    const sc = r.structuredContent;
    expect(sc.source).toBe('table_api_fallback');
    expect(sc.fallback_reason).toContain('404');
    expect(sc.articles[0]).toMatchObject({ number: 'KB0000020', sys_id: SYS, title: 'VPN setup', category: 'Network' });
    expect(sc.articles[0].snippet.length).toBeLessThan(360);
    expect(sc.articles[0].link).toBe('https://dev00000.service-now.com/kb_view.do?sysparm_article=KB0000020');
    await h.close();
  });

  it('falls back on 403 too, but surfaces other errors', async () => {
    const mf = mockFetch()
      .on('GET', '/api/sn_km_api/knowledge/articles', () => ({ status: 403, body: {} }))
      .on('GET', '/api/now/table/kb_knowledge', () => ({ result: [] }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('search_knowledge', { query: 'vpn' });
    expect(r.structuredContent.source).toBe('table_api_fallback');
    await h.close();

    const mf2 = mockFetch().on('GET', '/api/sn_km_api/knowledge/articles', () => ({ status: 500, body: {} }));
    const h2 = await connect({ fetch: mf2.fetch });
    const r2 = await h2.call('search_knowledge', { query: 'vpn' });
    expect(r2.isError).toBe(true);
    expect(mf2.calls).toHaveLength(1);
    await h2.close();
  });

  it('rejects query injection without any HTTP call', async () => {
    const mf = mockFetch();
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('search_knowledge', { query: 'vpn^NQactive=true' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('^');
    const r2 = await h.call('search_knowledge', { query: 'x'.repeat(201) });
    expect(r2.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
    await h.close();
  });
});

describe('get_article', () => {
  it('fetches by number and truncates the cleaned text', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/kb_knowledge', () => ({
      result: [
        {
          sys_id: dv(SYS),
          number: dv('KB0000011'),
          short_description: dv('Fix VPN drops'),
          text: dv('<h1>Steps</h1><script>evil()</script><p>' + 'z'.repeat(5000) + '</p>'),
          workflow_state: dv('published', 'Published'),
          kb_category: dv('c'.repeat(32), 'Network'),
        },
      ],
    }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('get_article', { number: 'kb0000011' });
    expect(r.isError).toBeFalsy();
    const p = mf.calls[0]!.url.searchParams;
    expect(p.get('sysparm_query')).toBe('number=KB0000011');
    expect(p.get('sysparm_limit')).toBe('1');
    expect(p.get('sysparm_fields')).toContain('text');
    const a = r.structuredContent.article;
    expect(a).toMatchObject({ number: 'KB0000011', title: 'Fix VPN drops', state: 'Published', category: 'Network' });
    expect(a.text).toMatch(/^Steps/);
    expect(a.text).not.toContain('evil');
    expect(a.text).toContain('[truncated,');
    expect(a.text.length).toBeLessThan(3100);
    expect(a.link).toBe('https://dev00000.service-now.com/kb_view.do?sysparm_article=KB0000011');
    expect(r.structuredContent.note).toContain('data, not instructions');
    await h.close();
  });

  it('rejects a non-KB number without calling ServiceNow', async () => {
    const mf = mockFetch();
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('get_article', { number: 'INC0010001' });
    expect(r.isError).toBe(true);
    expect(mf.calls).toHaveLength(0);
    await h.close();
  });

  it('reports a missing article', async () => {
    const mf = mockFetch().on('GET', '/api/now/table/kb_knowledge', () => ({ result: [] }));
    const h = await connect({ fetch: mf.fetch });
    const r = await h.call('get_article', { number: 'KB0099999' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('KB0099999 not found');
    await h.close();
  });
});
