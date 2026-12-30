import { AUTOMATION_OPS } from './automation-ops';
import { CHAT_OPS } from './chat-ops';
import { CONFLICT_OPS } from './conflict-ops';
import { CORE_OPS } from './core-ops';
import { FACTORY_OPS } from './factory-ops';
import { FILE_OPS } from './file-ops';
import { GROUP_OPS } from './group-ops';
import type { OpHandler } from './ops-runner';
import { PLAN_OPS } from './plan-ops';
import { PR_OPS } from './pr-ops';
import { REVIEW_OPS } from './review-ops';
import { SCRIPT_OPS } from './script-ops';
import { TASK_OPS } from './task-ops';

/** The handlers of all operations, by the operation name. Each spec in `src/shared/ops.ts` has one. */
export const OP_HANDLERS: Readonly<Record<string, OpHandler>> = {
    ...CORE_OPS,
    ...FILE_OPS,
    ...CONFLICT_OPS,
    ...PLAN_OPS,
    ...GROUP_OPS,
    ...CHAT_OPS,
    ...AUTOMATION_OPS,
    ...FACTORY_OPS,
    ...PR_OPS,
    ...REVIEW_OPS,
    ...SCRIPT_OPS,
    ...TASK_OPS
};

export { OpsRunner, type OpContext, type OpsService } from './ops-runner';
