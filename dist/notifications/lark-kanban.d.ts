/**
 * One-way projection of team tasks into a Lark Base table. Only the public fields leave the machine: the title (the task
 * subject), the status and the owner. A new task creates a record, a changed task updates its record, and an unchanged
 * task is not written. The record id of each task is kept in `<state>/lark/kanban/<table>.json` (0600), keyed by the app
 * token, the team, the task id and the task's creation time. Two teams that share a table never write over each other's rows,
 * and a team created again under the same name never writes over the rows of the team it replaced: its task ids start at 1
 * again, but its tasks are created later.
 */
import { type FeishuDomain } from "./feishu.js";
export interface KanbanTask {
    id: string;
    subject: string;
    status: string;
    owner?: string;
    /** Creation time of the task (ISO 8601); it tells the tasks of a team created again apart from the replaced ones */
    createdAt: string;
}
export interface KanbanSyncResult {
    created: number;
    updated: number;
    unchanged: number;
    /** Tasks whose record could not be written; the next sync tries them again */
    failed: number;
    /** Messages of the first failed records (at most three) */
    errors: string[];
}
/** The Base fields of one task. The Base columns are named title, status and owner. */
export declare function kanbanFields(task: KanbanTask): Record<string, string>;
/**
 * Projects the tasks of one team into the Base table. `teamKey` identifies the team (its state root). The state is
 * written after every record, so a record created before a later failure is never created twice.
 */
export declare function syncKanban(options: {
    stateDir: string;
    domain: FeishuDomain;
    token: string;
    appToken: string;
    tableId: string;
    teamKey: string;
    tasks: KanbanTask[];
}): Promise<KanbanSyncResult>;
