import { createHash } from 'node:crypto';

/**
 * ServiceNow's Table API has no idempotency keys. We get one by writing a correlation_id
 * derived from the request and checking for it before creating, so a retried create_incident
 * finds the first record instead of making a second one.
 *
 * Same args within the same 10-minute bucket => same id.
 */
export function correlationId(tool: string, args: unknown, now = Date.now()): string {
  const bucket = Math.floor(now / 600_000);
  const h = createHash('sha256').update(`${tool}|${bucket}|${stableStringify(args)}`).digest('hex').slice(0, 24);
  return `mcp-${h}`;
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
