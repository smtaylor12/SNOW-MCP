import { ToolInputError } from './errors.js';

export const SYS_ID_RE = /^[0-9a-f]{32}$/;

export function assertSysId(value: string, label = 'sys_id'): string {
  if (!SYS_ID_RE.test(value)) throw new ToolInputError(`${label} must be a 32-character lowercase hex sys_id`);
  return value;
}

/**
 * Validate a record number against the table's prefix, e.g. INC0012345 for incidents.
 * Case-insensitive in, upper-case out.
 */
export function assertNumber(value: string, prefix: string): string {
  const v = value.trim().toUpperCase();
  if (!new RegExp(`^${prefix}\\d{5,10}$`).test(v)) {
    throw new ToolInputError(`Expected a ${prefix} number like ${prefix}0010001, got "${value}"`);
  }
  return v;
}

export const RECORD_PREFIX = {
  incident: 'INC',
  change_request: 'CHG',
  kb_knowledge: 'KB',
  problem: 'PRB',
} as const;

/** Reject values that could break out of an encoded query: ^ separates conditions, ^NQ starts an OR group. */
export function assertSafeQueryValue(value: string, label = 'value'): string {
  if (/[\^\r\n]/.test(value)) throw new ToolInputError(`${label} may not contain "^" or line breaks`);
  if (value.length > 200) throw new ToolInputError(`${label} is too long (max 200 characters)`);
  // ServiceNow evaluates "javascript:" values server-side in queries.
  if (/^\s*javascript\s*:/i.test(value)) throw new ToolInputError(`${label} may not start with "javascript:"`);
  return value;
}

/** Field names are never model-supplied free text, but double-check anything that reaches a query. */
export function assertFieldName(field: string): string {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*){0,2}$/.test(field)) throw new ToolInputError(`Invalid field name "${field}"`);
  return field;
}

/** ISO date or datetime -> ServiceNow "YYYY-MM-DD HH:mm:ss" (UTC). */
export function toSnDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new ToolInputError(`Invalid date "${iso}". Use ISO 8601, e.g. 2026-12-01 or 2026-12-01T09:00:00Z`);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
