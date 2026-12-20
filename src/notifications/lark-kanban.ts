/**
 * One-way projection of team tasks into a Lark Base table. Only the public fields leave the machine: the title (the task
 * subject), the status and the owner. A new task creates a record, a changed task updates its record, and an unchanged
 * task is not written. The record id of each task is kept in `<state>/lark/kanban/<table>.json` (0600).
 */

import { createHash } from "crypto";
import { chmodSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { createBaseRecord, updateBaseRecord, type FeishuDomain } from "./feishu.js";

export interface KanbanTask {
  id: string;
  subject: string;
  status: string;
  owner?: string;
}

export interface KanbanSyncResult {
  created: number;
  updated: number;
  unchanged: number;
  /** Tasks whose record could not be written; the next sync tries them again */
  failed: number;
}

interface KanbanEntry {
  recordId: string;
  /** Digest of the fields last written for the task */
  hash: string;
}

const NAME = /^[A-Za-z0-9_-]+$/;

/** The Base fields of one task. The Base columns are named title, status and owner. */
export function kanbanFields(task: KanbanTask): Record<string, string> {
  return { title: task.subject, status: task.status, owner: task.owner ?? "" };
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
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
  chmodSync(path, 0o600);
}

/**
 * Projects the tasks into the Base table. The state is written after every record, so a record created before a later
 * failure is never created twice.
 */
export async function syncKanban(options: {
  stateDir: string;
  domain: FeishuDomain;
  token: string;
  appToken: string;
  tableId: string;
  tasks: KanbanTask[];
}): Promise<KanbanSyncResult> {
  const { stateDir, domain, token, appToken, tableId, tasks } = options;
  const path = statePath(stateDir, tableId);
  const state = readState(path);
  const result: KanbanSyncResult = { created: 0, updated: 0, unchanged: 0, failed: 0 };

  for (const task of tasks) {
    try {
      const fields = kanbanFields(task);
      const hash = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
      const entry = state[task.id];
      if (entry === undefined) {
        const recordId = await createBaseRecord({ domain, token, appToken, tableId, fields });
        state[task.id] = { recordId, hash };
        writeState(path, state);
        result.created++;
      } else if (entry.hash !== hash) {
        await updateBaseRecord({ domain, token, appToken, tableId, recordId: entry.recordId, fields });
        state[task.id] = { recordId: entry.recordId, hash };
        writeState(path, state);
        result.updated++;
      } else {
        result.unchanged++;
      }
    } catch {
      // One failing record must not stop the tasks after it; the count shows it and the next sync tries it again
      result.failed++;
    }
  }
  return result;
}
