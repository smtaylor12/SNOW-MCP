#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig, loadDotEnv } from './config.js';
import { createLogger } from './logger.js';
import { createServer } from './server.js';

async function main(): Promise<void> {
  await loadDotEnv(process.env.MCP_ENV_FILE ?? '.env');
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    process.stderr.write(`servicenow-mcp: ${(e as Error).message}\n`);
    process.exit(1);
  }
  const logger = createLogger(config.logFile);
  serveStdio(() => createServer(config, { logger }), {
    onerror: (err) => logger.log('transport.error', { error: err.message }),
  });
}

main().catch((e) => {
  process.stderr.write(`servicenow-mcp: fatal: ${(e as Error).stack ?? e}\n`);
  process.exit(1);
});
