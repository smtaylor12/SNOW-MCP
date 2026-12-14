import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { defineTool, type ToolContext, type ToolModule } from '../types.js';
import { QueryBuilder } from '../../servicenow/query.js';
import { ToolInputError } from '../../servicenow/errors.js';
import { assertSafeQueryValue, assertSysId } from '../../servicenow/validate.js';
import { compact, flatten, type SnRecord } from '../../servicenow/shape.js';

/**
 * Cross-module helpers: count_records (Aggregate API), lookup (resolve people/groups/CIs by name),
 * and the servicenow://my-context resource (who the integration user is, its groups and roles).
 */

// ---------------- count_records ----------------

const COUNT_TABLES = ['incident', 'change_request', 'problem'] as const;
type CountTable = (typeof COUNT_TABLES)[number];

/** Fields each table may be grouped by. */
export const GROUP_BY_ALLOWLIST: Record<CountTable, readonly string[]> = {
  incident: ['priority', 'state', 'assignment_group', 'category', 'assigned_to'],
  change_request: ['type', 'state', 'risk', 'assignment_group'],
  problem: ['state', 'priority', 'assignment_group'],
};

/**
 * Date field the opened_after/opened_before filters apply to. change_request uses sys_created_on:
 * it is always set (start_date is empty for unscheduled changes), so "opened" means "created".
 */
export const OPENED_FIELD: Record<CountTable, string> = {
  incident: 'opened_at',
  change_request: 'sys_created_on',
  problem: 'opened_at',
};

const ALL_GROUP_BY = [...new Set(Object.values(GROUP_BY_ALLOWLIST).flat())] as [string, ...string[]];
const MAX_GROUPS = 25;

const countRecords = defineTool({
  name: 'count_records',
  module: 'common',
  kind: 'read',
  title: 'Count records',
  description:
    'Count incidents, changes or problems, optionally broken down by one field, for totals and breakdowns; never page through search tools to count. Not for listing the records themselves.',
  input: z.object({
    table: z.enum(COUNT_TABLES).describe('What to count'),
    active: z.boolean().optional().describe('true = only open/active records, false = only inactive'),
    state: z
      .number()
      .int()
      .min(-10)
      .max(20)
      .optional()
      .describe('Numeric state code. incident: 1 New, 2 In Progress, 3 On Hold, 6 Resolved, 7 Closed; change_request: -5 New, -4 Assess, -3 Authorize, -2 Scheduled, -1 Implement, 0 Review, 3 Closed, 4 Canceled'),
    priority: z.number().int().min(1).max(5).optional().describe('Priority 1 (Critical) to 5 (Planning)'),
    assignment_group: z.string().optional().describe('Assignment group sys_id (use lookup kind=group to find it)'),
    opened_after: z.string().optional().describe('ISO date/time; for change_request this filters on creation time'),
    opened_before: z.string().optional().describe('ISO date/time; for change_request this filters on creation time'),
    group_by: z
      .enum(ALL_GROUP_BY)
      .optional()
      .describe('Break down by one field. incident: priority, state, assignment_group, category, assigned_to; change_request: type, state, risk, assignment_group; problem: state, priority, assignment_group'),
  }),
  async handler(args, { sn }) {
    const table = args.table;
    if (args.group_by && !GROUP_BY_ALLOWLIST[table].includes(args.group_by)) {
      throw new ToolInputError(`Cannot group ${table} by "${args.group_by}". Allowed: ${GROUP_BY_ALLOWLIST[table].join(', ')}`);
    }
    if (args.assignment_group !== undefined) assertSysId(args.assignment_group, 'assignment_group');
    const dateField = OPENED_FIELD[table];
    const query = new QueryBuilder(['active', 'state', 'priority', 'assignment_group', dateField])
      .eq('active', args.active)
      .eq('state', args.state)
      .eq('priority', args.priority)
      .eq('assignment_group', args.assignment_group)
      .after(dateField, args.opened_after)
      .before(dateField, args.opened_before)
      .build();

    const rows = await sn.aggregate(table, { query, groupBy: args.group_by ? [args.group_by] : undefined });

    const filters = compact({
      active: args.active,
      state: args.state,
      priority: args.priority,
      assignment_group: args.assignment_group,
      opened_after: args.opened_after,
      opened_before: args.opened_before,
      date_field: args.opened_after || args.opened_before ? dateField : undefined,
    });

    if (!args.group_by) {
      return { table, total: rows[0]?.count ?? 0, filters };
    }
    const field = args.group_by;
    const all = rows
      .map((r) => ({ value: r.groupBy[field] || '(empty)', code: r.groupByValues[field] ?? '', count: r.count }))
      .sort((a, b) => b.count - a.count);
    const total = all.reduce((s, g) => s + g.count, 0);
    const groups = all.slice(0, MAX_GROUPS);
    return compact({
      table,
      total,
      group_by: field,
      groups,
      groups_omitted: all.length > MAX_GROUPS ? all.length - MAX_GROUPS : undefined,
      filters,
    });
  },
});

// ---------------- lookup ----------------

const LOOKUP_MAX = 10;

type Candidate = Record<string, string | boolean>;

/** Raw value of a display_value=all field (e.g. sys_class_name), falling back to the plain value. */
function rawValue(rec: SnRecord, field: string): string {
  const v = rec[field];
  if (v && typeof v === 'object' && 'value' in v) return String((v as { value?: unknown }).value ?? '');
  return v === null || v === undefined ? '' : String(v);
}

function hintFor(count: number, more: boolean, kind: string): string {
  if (count === 0) return `No active ${kind} matched. Ask the user for another spelling; never invent a sys_id.`;
  if (count === 1 && !more) return `One match. Use its sys_id.`;
  return `${more ? 'More than ' + LOOKUP_MAX : count} ${kind}s matched. Ask the user which one they mean; do not pick one yourself.`;
}

const lookup = defineTool({
  name: 'lookup',
  module: 'common',
  kind: 'read',
  title: 'Look up user, group or CI',
  description:
    'Resolve a person, assignment group or configuration item by name to its sys_id, returning every candidate (max 10). Use it before assigning or filtering by name; if several match, ask the user rather than guessing.',
  input: z.object({
    kind: z.enum(['user', 'group', 'ci']).describe('user = sys_user, group = sys_user_group, ci = cmdb_ci'),
    name: z.string().trim().min(2).max(100).describe('Name, user name or e-mail (users), group name, or CI name; partial is fine'),
  }),
  async handler({ kind, name }, { sn }) {
    const text = assertSafeQueryValue(name, 'name');
    const want = LOOKUP_MAX + 1; // one extra to know whether there are more
    let candidates: Candidate[] = [];
    let more = false;

    if (kind === 'user') {
      const fields = ['sys_id', 'name', 'user_name', 'email', 'title', 'department'];
      const allowed = ['active', 'name', 'user_name', 'email'];
      const queries = text.includes('@')
        ? [new QueryBuilder(allowed).eq('active', true).startsWith('email', text).orderBy('name').build()]
        : [
            new QueryBuilder(allowed).eq('active', true).like('name', text).orderBy('name').build(),
            new QueryBuilder(allowed).eq('active', true).startsWith('user_name', text).orderBy('user_name').build(),
          ];
      const results = await Promise.all(queries.map((query) => sn.list('sys_user', { query, fields, limit: want })));
      const seen = new Map<string, Candidate>();
      for (const { records } of results) {
        for (const r of records) {
          const f = compact(flatten(r)) as Record<string, string>;
          if (f.sys_id && !seen.has(f.sys_id)) seen.set(f.sys_id, f);
        }
      }
      candidates = [...seen.values()];
      more = results.some((r) => r.records.length >= want || r.nextOffset !== undefined);
    } else if (kind === 'group') {
      const { records, nextOffset } = await sn.list('sys_user_group', {
        query: new QueryBuilder(['active', 'name']).eq('active', true).like('name', text).orderBy('name').build(),
        fields: ['sys_id', 'name', 'description', 'manager', 'email'],
        limit: want,
      });
      candidates = records.map((r) => {
        const f = compact(flatten(r)) as Record<string, string>;
        if (f.description) f.description = f.description.slice(0, 200);
        return f;
      });
      more = records.length >= want || nextOffset !== undefined;
    } else {
      const { records, nextOffset } = await sn.list('cmdb_ci', {
        query: new QueryBuilder(['name']).like('name', text).orderBy('name').build(),
        fields: ['sys_id', 'name', 'sys_class_name', 'operational_status', 'install_status'],
        limit: want,
      });
      candidates = records.map((r) => {
        const f = compact(flatten(r)) as Record<string, string>;
        const cls = rawValue(r, 'sys_class_name');
        return compact({ ...f, sys_class_name: cls, class_label: f.sys_class_name !== cls ? f.sys_class_name : undefined }) as Candidate;
      });
      more = records.length >= want || nextOffset !== undefined;
    }

    const lower = text.toLowerCase();
    for (const c of candidates) {
      if ([c.name, c.user_name, c.email].some((v) => typeof v === 'string' && v.toLowerCase() === lower)) c.exact_match = true;
    }
    candidates.sort((a, b) => Number(b.exact_match === true) - Number(a.exact_match === true));
    if (candidates.length > LOOKUP_MAX) more = true;
    candidates = candidates.slice(0, LOOKUP_MAX);

    return compact({
      kind,
      query: text,
      count: candidates.length,
      more_matches: more || undefined,
      candidates,
      hint: hintFor(candidates.length, more, kind === 'ci' ? 'CI' : kind),
    });
  },
});

// ---------------- my-context resource ----------------

export const MY_CONTEXT_URI = 'servicenow://my-context';
const CONTEXT_CAP = 50;

interface CurrentUserResponse {
  result?: { user_sys_id?: string; user_name?: string; user_display_name?: string };
}

/** Reads up to CONTEXT_CAP display values of one reference field, paging because the client caps rows per call. */
async function referencedNames(tc: ToolContext, table: string, userSysId: string, field: string): Promise<{ names: string[]; truncated: boolean }> {
  const names = new Set<string>();
  let offset = 0;
  for (;;) {
    const { records, nextOffset } = await tc.sn.list(table, {
      query: new QueryBuilder(null).eq('user', userSysId).build(),
      fields: [field],
      limit: CONTEXT_CAP - offset,
      offset,
    });
    for (const r of records) {
      const v = flatten(r)[field];
      if (v) names.add(v);
    }
    offset += records.length;
    if (nextOffset === undefined || records.length === 0) return { names: [...names].sort(), truncated: false };
    if (offset >= CONTEXT_CAP) return { names: [...names].sort(), truncated: true };
  }
}

export async function readMyContext(tc: ToolContext): Promise<Record<string, unknown>> {
  const me = await tc.sn.request<CurrentUserResponse>('/api/now/ui/user/current_user');
  const sysId = assertSysId(String(me.result?.user_sys_id ?? ''), 'current user sys_id');
  const [groups, roles] = await Promise.all([
    referencedNames(tc, 'sys_user_grmember', sysId, 'group'),
    referencedNames(tc, 'sys_user_has_role', sysId, 'role'),
  ]);
  return compact({
    instance: tc.sn.instanceUrl,
    user_sys_id: sysId,
    user_name: me.result?.user_name ?? '',
    display_name: me.result?.user_display_name ?? '',
    groups: groups.names,
    groups_truncated: groups.truncated || undefined,
    roles: roles.names,
    roles_truncated: roles.truncated || undefined,
    read_only_mode: tc.config.readOnly,
  });
}

function registerExtras(server: McpServer, tc: ToolContext): void {
  server.registerResource(
    'my-context',
    MY_CONTEXT_URI,
    {
      title: 'My ServiceNow context',
      description: 'The user this server acts as in ServiceNow: sys_id, user name, groups and roles (max 50 each).',
      mimeType: 'application/json',
    },
    async (uri) => {
      const ctx = await readMyContext(tc);
      tc.logger.log('resource.read', { uri: uri.href });
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(ctx, null, 1) }] };
    },
  );
}

export const commonModule: ToolModule = {
  name: 'common',
  tools: [countRecords, lookup],
  registerExtras,
};
