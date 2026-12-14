/**
 * Schema knowledge the mock needs to behave like ServiceNow: table hierarchy, reference
 * fields, display fields, choice labels and number prefixes. Only what the seed data uses.
 */

/** child -> parent, for extended tables (CMDB classes and task tables). */
export const PARENT: Record<string, string> = {
  // CMDB
  cmdb_ci_hardware: 'cmdb_ci',
  cmdb_ci_computer: 'cmdb_ci_hardware',
  cmdb_ci_server: 'cmdb_ci_computer',
  cmdb_ci_linux_server: 'cmdb_ci_server',
  cmdb_ci_win_server: 'cmdb_ci_server',
  cmdb_ci_netgear: 'cmdb_ci_hardware',
  cmdb_ci_appl: 'cmdb_ci',
  // As in real ServiceNow, app servers and DB instances extend Application.
  cmdb_ci_app_server: 'cmdb_ci_appl',
  cmdb_ci_db_instance: 'cmdb_ci_appl',
  cmdb_ci_database: 'cmdb_ci',
  cmdb_ci_service: 'cmdb_ci',
  cmdb_ci_service_auto: 'cmdb_ci_service',
  // Task
  incident: 'task',
  change_request: 'task',
  change_task: 'task',
  problem: 'task',
};

export const CLASS_LABEL: Record<string, string> = {
  cmdb_ci: 'Configuration Item',
  cmdb_ci_hardware: 'Hardware',
  cmdb_ci_computer: 'Computer',
  cmdb_ci_server: 'Server',
  cmdb_ci_linux_server: 'Linux Server',
  cmdb_ci_win_server: 'Windows Server',
  cmdb_ci_netgear: 'Network Gear',
  cmdb_ci_appl: 'Application',
  cmdb_ci_app_server: 'Application Server',
  cmdb_ci_db_instance: 'Database Instance',
  cmdb_ci_database: 'Database',
  cmdb_ci_service: 'Business Service',
  cmdb_ci_service_auto: 'Application Service',
  task: 'Task',
  incident: 'Incident',
  change_request: 'Change Request',
  change_task: 'Change Task',
  problem: 'Problem',
  sys_user: 'User',
};

export const TASK_TABLES = ['incident', 'change_request', 'change_task', 'problem'] as const;

/** Is `cls` the same as, or extended from, `table`? */
export function isA(cls: string, table: string): boolean {
  for (let c: string | undefined = cls; c; c = PARENT[c]) if (c === table) return true;
  return false;
}

export function isCiClass(table: string): boolean {
  return table === 'cmdb_ci' || isA(table, 'cmdb_ci');
}

/** Ancestors from the class itself up to the root. */
export function lineage(cls: string): string[] {
  const out: string[] = [];
  for (let c: string | undefined = cls; c; c = PARENT[c]) out.push(c);
  return out;
}

const COMMON_REFS: Record<string, string> = {
  assigned_to: 'sys_user',
  caller_id: 'sys_user',
  opened_by: 'sys_user',
  requested_by: 'sys_user',
  resolved_by: 'sys_user',
  closed_by: 'sys_user',
  author: 'sys_user',
  manager: 'sys_user',
  managed_by: 'sys_user',
  owned_by: 'sys_user',
  user: 'sys_user',
  assignment_group: 'sys_user_group',
  support_group: 'sys_user_group',
  group: 'sys_user_group',
  cmdb_ci: 'cmdb_ci',
  ci_item: 'cmdb_ci',
  business_service: 'cmdb_ci_service',
  location: 'cmn_location',
  role: 'sys_user_role',
  problem_id: 'problem',
  rfc: 'change_request',
  change_request: 'change_request',
  task: 'task',
  kb_knowledge_base: 'kb_knowledge_base',
};

const TABLE_REFS: Record<string, Record<string, string>> = {
  cmdb_rel_ci: { parent: 'cmdb_ci', child: 'cmdb_ci', type: 'cmdb_rel_type' },
  incident: { parent_incident: 'incident' },
};

/** Referenced table for a field of `table` (any class in its lineage), or undefined. */
export function refTable(table: string, field: string): string | undefined {
  for (const t of lineage(table)) {
    const r = TABLE_REFS[t]?.[field];
    if (r) return r;
  }
  return COMMON_REFS[field];
}

/** The field ServiceNow shows for a record of this table when it is referenced. */
export function displayField(table: string): string {
  if (table === 'task' || isA(table, 'task') || table === 'kb_knowledge') return 'number';
  if (table === 'sys_user_grmember' || table === 'sys_user_has_role' || table === 'task_ci' || table === 'sys_journal_field') return 'sys_id';
  return 'name';
}

const PRIORITY = { '1': '1 - Critical', '2': '2 - High', '3': '3 - Moderate', '4': '4 - Low', '5': '5 - Planning' };
const IMPACT = { '1': '1 - High', '2': '2 - Medium', '3': '3 - Low' };

const CHOICES: Record<string, Record<string, Record<string, string>>> = {
  task: { priority: PRIORITY, impact: IMPACT, urgency: IMPACT },
  incident: {
    state: { '1': 'New', '2': 'In Progress', '3': 'On Hold', '6': 'Resolved', '7': 'Closed', '8': 'Canceled' },
    category: { inquiry: 'Inquiry / Help', software: 'Software', hardware: 'Hardware', network: 'Network', database: 'Database' },
    contact_type: { email: 'Email', phone: 'Phone', 'self-service': 'Self-service', monitoring: 'Monitoring', walk_in: 'Walk-in' },
    hold_reason: { '1': 'Awaiting Caller', '3': 'Awaiting Problem', '4': 'Awaiting User Info', '5': 'Awaiting Evidence' },
  },
  change_request: {
    state: { '-5': 'New', '-4': 'Assess', '-3': 'Authorize', '-2': 'Scheduled', '-1': 'Implement', '0': 'Review', '3': 'Closed', '4': 'Canceled' },
    type: { normal: 'Normal', standard: 'Standard', emergency: 'Emergency' },
    risk: { '1': 'Very High', '2': 'High', '3': 'Moderate', '4': 'Low' },
    approval: { 'not requested': 'Not Yet Requested', requested: 'Requested', approved: 'Approved', rejected: 'Rejected' },
    close_code: { successful: 'Successful', successful_issues: 'Successful with issues', unsuccessful: 'Unsuccessful' },
  },
  change_task: {
    state: { '-5': 'Pending', '1': 'Open', '2': 'In Progress', '3': 'Closed', '4': 'Canceled' },
  },
  problem: {
    state: { '101': 'New', '102': 'Assess', '103': 'Root Cause Analysis', '104': 'Fix in Progress', '106': 'Resolved', '107': 'Closed' },
  },
  kb_knowledge: {
    workflow_state: { draft: 'Draft', review: 'Review', published: 'Published', retired: 'Retired' },
  },
  cmdb_ci: {
    operational_status: { '1': 'Operational', '2': 'Non-Operational', '3': 'Repair in Progress', '5': 'Retired' },
    install_status: { '1': 'Installed', '3': 'In Maintenance', '6': 'In Stock', '7': 'Retired' },
  },
  sys_journal_field: {
    element: { work_notes: 'Work notes', comments: 'Additional comments' },
  },
};

/** Choice list for a field, or undefined if it isn't a choice field. */
export function choices(table: string, field: string): Record<string, string> | undefined {
  for (const t of lineage(table)) {
    const c = CHOICES[t]?.[field];
    if (c) return c;
  }
  return undefined;
}

export const NUMBER_PREFIX: Record<string, string> = {
  incident: 'INC',
  change_request: 'CHG',
  change_task: 'CTASK',
  problem: 'PRB',
  kb_knowledge: 'KB',
};

/** Journal fields: writes become sys_journal_field rows; reads return "". */
export const JOURNAL_FIELDS = new Set(['work_notes', 'comments']);

export const BASE_FIELDS = ['sys_id', 'sys_created_on', 'sys_created_by', 'sys_updated_on', 'sys_updated_by', 'sys_mod_count'];
