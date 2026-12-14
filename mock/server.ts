/**
 * Standalone mock ServiceNow over HTTP, for demos and manual testing.
 *
 *   npx tsx mock/server.ts                 # http://localhost:8080 (PORT=... to change)
 *   MOCK_LATENCY_MS=300 npx tsx mock/server.ts
 *
 * Point the real MCP server at it:
 *   SN_INSTANCE_URL=http://localhost:8080 SN_AUTH_MODE=basic SN_USERNAME=mcp.agent SN_PASSWORD=mock npm run dev
 *
 * With MCP Inspector (in a second terminal, mock running):
 *   npm run build
 *   SN_INSTANCE_URL=http://localhost:8080 SN_AUTH_MODE=basic SN_USERNAME=mcp.agent SN_PASSWORD=mock \
 *     npx @modelcontextprotocol/inspector node dist/index.js
 *   (or add the four SN_* variables under "Environment Variables" in the Inspector UI)
 *
 * Quick check:
 *   curl -u mcp.agent:mock 'http://localhost:8080/api/now/table/incident?sysparm_limit=1&sysparm_display_value=true'
 *
 * Data is in memory and resets on restart. POST /mock/reset reseeds without restarting.
 * Requests are logged to stderr; nothing is written to stdout.
 */
import { createServer } from 'node:http';
import { createMockServiceNow } from './servicenow.js';

const port = Number(process.env.PORT ?? 8080);
const mock = createMockServiceNow({ latencyMs: Number(process.env.MOCK_LATENCY_MS ?? 0) || undefined });

const server = createServer(async (req, res) => {
  const started = Date.now();
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `localhost:${port}`}`);
    if (req.method === 'POST' && url.pathname === '/mock/reset') {
      mock.reset();
      res.writeHead(204).end();
      process.stderr.write(`[mock] reset\n`);
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const out = await mock.handle({ method: (req.method ?? 'GET').toUpperCase(), url, headers, body });
    if (mock.warnings.length) {
      for (const w of mock.warnings.splice(0)) process.stderr.write(`[mock]   warning: ${w}\n`);
    }
    const payload = out.body !== undefined && out.status !== 204 ? JSON.stringify(out.body) : undefined;
    res.writeHead(out.status, { ...out.headers, ...(payload ? { 'Content-Type': 'application/json;charset=UTF-8' } : {}) });
    res.end(payload);
    process.stderr.write(`[mock] ${req.method} ${url.pathname}${url.search ? decodeURIComponent(url.search) : ''} -> ${out.status} (${Date.now() - started} ms)\n`);
  } catch (e) {
    process.stderr.write(`[mock] error: ${(e as Error).stack}\n`);
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Mock internal error', detail: (e as Error).message }, status: 'failure' }));
  }
});

server.listen(port, () => {
  process.stderr.write(`[mock] ServiceNow mock listening on http://localhost:${port} (user mcp.agent, any password)\n`);
});
