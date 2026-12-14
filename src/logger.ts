import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Logger {
  log(event: string, data?: Record<string, unknown>): void;
}

const SECRET_KEYS = /token|secret|password|authorization/i;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEYS.test(k) ? '[redacted]' : redact(v)]),
    );
  }
  return value;
}

/**
 * JSON-lines logger. Writes to a file, or to stderr if no file is set.
 * Never stdout: over stdio, stdout belongs to the MCP protocol.
 */
export function createLogger(file?: string): Logger {
  if (file) {
    try {
      mkdirSync(dirname(file), { recursive: true });
    } catch (e) {
      process.stderr.write(`servicenow-mcp: can't create log dir for ${file} (${(e as Error).message}); logging to stderr\n`);
      file = undefined;
    }
  }
  return {
    log(event, data = {}) {
      const line = JSON.stringify({ ts: new Date().toISOString(), event, ...(redact(data) as object) }) + '\n';
      try {
        if (file) appendFileSync(file, line);
        else process.stderr.write(line);
      } catch {
        /* logging must never break a tool call */
      }
    },
  };
}

export const nullLogger: Logger = { log() {} };
