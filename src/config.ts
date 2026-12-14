import { z } from 'zod';

export const MODULE_NAMES = ['incident', 'change', 'cmdb', 'knowledge', 'common'] as const;
export type ModuleName = (typeof MODULE_NAMES)[number];

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())));

const ConfigSchema = z
  .object({
    SN_INSTANCE_URL: z
      .string()
      .url()
      .transform((u) => u.replace(/\/+$/, ''))
      .refine((u) => /^https:\/\//.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u), {
        message: 'SN_INSTANCE_URL must be https (plain http is only allowed for localhost, e.g. the mock)',
      }),
    SN_AUTH_MODE: z.enum(['oauth', 'basic']).default('oauth'),
    SN_CLIENT_ID: z.string().optional(),
    SN_CLIENT_SECRET: z.string().optional(),
    SN_USERNAME: z.string().optional(),
    SN_PASSWORD: z.string().optional(),
    MCP_MODULES: z.string().default(MODULE_NAMES.join(',')),
    MCP_READ_ONLY: bool.default(false),
    MCP_MAX_ROWS: z.coerce.number().int().min(1).max(100).default(25),
    MCP_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(60),
    MCP_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
    MCP_LOG_FILE: z.string().optional(),
    MCP_CONFIRM_FALLBACK: z.enum(['token', 'refuse']).default('token'),
  })
  .superRefine((c, ctx) => {
    if (c.SN_AUTH_MODE === 'oauth' && (!c.SN_CLIENT_ID || !c.SN_CLIENT_SECRET)) {
      ctx.addIssue({ code: 'custom', message: 'SN_AUTH_MODE=oauth needs SN_CLIENT_ID and SN_CLIENT_SECRET' });
    }
    if (c.SN_AUTH_MODE === 'basic' && (!c.SN_USERNAME || !c.SN_PASSWORD)) {
      ctx.addIssue({ code: 'custom', message: 'SN_AUTH_MODE=basic needs SN_USERNAME and SN_PASSWORD' });
    }
  });

export interface Config {
  instanceUrl: string;
  auth:
    | { mode: 'oauth'; clientId: string; clientSecret: string }
    | { mode: 'basic'; username: string; password: string };
  modules: ModuleName[];
  readOnly: boolean;
  maxRows: number;
  rateLimitPerMin: number;
  requestTimeoutMs: number;
  logFile?: string;
  /** what to do when the client can't show a confirmation prompt (no elicitation support) */
  confirmFallback: 'token' | 'refuse';
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const msgs = parsed.error.issues.map((i) => `  - ${i.path.join('.') || 'config'}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${msgs}`);
  }
  const c = parsed.data;
  const modules = c.MCP_MODULES.split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  const unknown = modules.filter((m) => !(MODULE_NAMES as readonly string[]).includes(m));
  if (unknown.length) throw new Error(`Unknown MCP_MODULES entries: ${unknown.join(', ')}. Valid: ${MODULE_NAMES.join(', ')}`);

  return {
    instanceUrl: c.SN_INSTANCE_URL,
    auth:
      c.SN_AUTH_MODE === 'oauth'
        ? { mode: 'oauth', clientId: c.SN_CLIENT_ID!, clientSecret: c.SN_CLIENT_SECRET! }
        : { mode: 'basic', username: c.SN_USERNAME!, password: c.SN_PASSWORD! },
    modules: [...new Set(modules)] as ModuleName[],
    readOnly: c.MCP_READ_ONLY,
    maxRows: c.MCP_MAX_ROWS,
    rateLimitPerMin: c.MCP_RATE_LIMIT_PER_MIN,
    requestTimeoutMs: c.MCP_REQUEST_TIMEOUT_MS,
    logFile: c.MCP_LOG_FILE,
    confirmFallback: c.MCP_CONFIRM_FALLBACK,
  };
}

/** Minimal .env loader so we don't need dotenv. Existing env vars win. */
export async function loadDotEnv(path = '.env'): Promise<void> {
  const { readFile } = await import('node:fs/promises');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const [, key, raw] = m as unknown as [string, string, string];
    if (process.env[key] !== undefined) continue;
    process.env[key] = raw.replace(/^(['"])(.*)\1$/, '$2');
  }
}
