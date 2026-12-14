import type { ToolModule } from '../types.js';
import { incidentModule } from './incident.js';
import { changeModule } from './change.js';
import { cmdbModule } from './cmdb.js';
import { knowledgeModule } from './knowledge.js';
import { commonModule } from './common.js';

export const ALL_MODULES: ToolModule[] = [incidentModule, changeModule, cmdbModule, knowledgeModule, commonModule];
