/** Output trimming: keep tool results small and plain. */

export const MAX_TEXT = 1000;

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

export function stripHtml(s: string): string {
  return s
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

export function truncate(s: string, max = MAX_TEXT): string {
  return s.length <= max ? s : s.slice(0, max) + ` …[truncated, ${s.length - max} more chars]`;
}

export function cleanText(s: unknown, max = MAX_TEXT): string {
  if (s === null || s === undefined) return '';
  return truncate(stripHtml(String(s)), max);
}

/**
 * ServiceNow with sysparm_display_value=all returns { field: { value, display_value } }.
 * We flatten to the display value, and for reference fields also emit `<field>_sys_id`
 * so the model can chain calls without inventing ids.
 */
export type SnRecord = Record<string, unknown>;

export function flatten(record: SnRecord, opts: { textFields?: readonly string[]; maxText?: number } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const textFields = new Set(opts.textFields ?? []);
  for (const [k, v] of Object.entries(record)) {
    let display: string;
    if (v && typeof v === 'object' && ('display_value' in v || 'value' in v)) {
      const dv = v as { value?: unknown; display_value?: unknown; link?: unknown };
      display = String(dv.display_value ?? dv.value ?? '');
      const raw = String(dv.value ?? '');
      if (raw && raw !== display && /^[0-9a-f]{32}$/.test(raw)) out[`${k}_sys_id`] = raw;
    } else {
      display = v === null || v === undefined ? '' : String(v);
    }
    out[k] = textFields.has(k) ? cleanText(display, opts.maxText) : display;
  }
  return out;
}

/** Drop empty-string fields to save tokens. */
export function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined && v !== null)) as Partial<T>;
}
