/**
 * One-way projection of team tasks into a Lark Base table. Only the public fields leave the machine: the title (the task
 * subject), the status and the owner. A new task creates a record, a changed task updates its record, and an unchanged
 * task is not written. The record id of each task is kept in `<state>/lark/kanban/<table>.json` (0600), keyed by the app
 * token, the team, the task id and the task's creation time. Two teams that share a table never write over each other's rows,
 * and a team created again under the same name never writes over the rows of the team it replaced: its task ids start at 1
 * again, but its tasks are created later.
 */

import { createHash } from "crypto";
import { chmodSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { lockPathFor, withFileLock } from "../lib/file-lock.js";
import { createBaseRecord, updateBaseRecord, type FeishuDomain } from "./feishu.js";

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

interface KanbanEntry {
  recordId: string;
  /** Digest of the fields last written for the task */
  hash: string;
}

const NAME = /^[A-Za-z0-9_-]+$/;
const MAX_ERRORS = 3;
/** A sync waits this long for another sync of the same table; a live holder is never reaped, so a long sync is waited for. */
const LOCK_OPTIONS = { timeoutMs: 600_000, retryDelayMs: 50 };

/** The Base fields of one task. The Base columns are named title, status and owner. */
export function kanbanFields(task: KanbanTask): Record<string, string> {
  return { title: task.subject, status: task.status, owner: task.owner ?? "" };
}

/** The state key of one task: the table is shared, so the app token and the team identity come first. */
function recordKey(appToken: string, teamKey: string, taskId: string, createdAt: string): string {
  return JSON.stringify([appToken, teamKey, taskId, createdAt]);
}

function statePath(stateDir: string, tableId: string): string {
  if (!NAME.test(tableId)) throw new Error("the Base table id may hold only letters, digits, '-' and '_'");
  return join(stateDir, "lark", "kanban", `${tableId}.json`);
}

function readState(path: string): Record<string, KanbanEntry> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, KanbanEntry>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function writeState(path: string, state: Record<string, KanbanEntry>): void {
  atomicWriteFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
  chmodSync(path, 0o600);
}

/**
 * Projects the tasks of one team into the Base table. `teamKey` identifies the team (its state root). The state is
 * written after every record, so a record created before a later failure is never created twice. The state file is locked
 * from its read to its last write: two syncs of one shared table never both create the same record.
 */
export async function syncKanban(options: {
  stateDir: string;
  domain: FeishuDomain;
  token: string;
  appToken: string;
  tableId: string;
  teamKey: string;
  tasks: KanbanTask[];
}): Promise<KanbanSyncResult> {
  const { stateDir, domain, token, appToken, tableId, teamKey, tasks } = options;
  const path = statePath(stateDir, tableId);
  // The lock creates these directories with the default mode when it is taken, so they are made 0700 before it.
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  return withFileLock(
    lockPathFor(path),
    async () => {
      const state = readState(path);
      const result: KanbanSyncResult = { created: 0, updated: 0, unchanged: 0, failed: 0, errors: [] };

      for (const task of tasks) {
        const key = recordKey(appToken, teamKey, task.id, task.createdAt);
        try {
          const fields = kanbanFields(task);
          const hash = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
          const entry = state[key];
          if (entry === undefined) {
            const recordId = await createBaseRecord({ domain, token, appToken, tableId, fields });
            state[key] = { recordId, hash };
            writeState(path, state);
            result.created++;
          } else if (entry.hash !== hash) {
            await updateBaseRecord({ domain, token, appToken, tableId, recordId: entry.recordId, fields });
            state[key] = { recordId: entry.recordId, hash };
            writeState(path, state);
            result.updated++;
          } else {
            result.unchanged++;
          }
        } catch (error) {
          // One failing record must not stop the tasks after it; the count and the messages show it, and the next sync tries it again
          result.failed++;
          if (result.errors.length < MAX_ERRORS) result.errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      return result;
    },
    LOCK_OPTIONS,
  );
}
