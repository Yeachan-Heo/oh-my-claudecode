/** Types for scripts/lib/owned-processes.mjs. */

/** running: alive and its registering process is alive. orphan: alive, and its registering process is gone or a group leader has ended while another member of its group lives on. gone: the pid no longer holds it. unknown: not confirmed. */
export type OwnedProcessState = 'running' | 'orphan' | 'gone' | 'unknown';

export interface OwnedRegistration {
  id: string;
  pid: number;
  group: boolean;
}

export interface OwnedProcess {
  id: string;
  pid: number;
  parentPid: number;
  kind: string;
  group: boolean;
  createdAt: string;
  state: OwnedProcessState;
}

export interface OwnedProcessList {
  processes: OwnedProcess[];
  notes: string[];
}

/** Records a spawned child when OMC_PROCESS_REGISTRY=1. Returns null when nothing was recorded. Never throws. Before writing, it removes the records written in this PID namespace whose pid no longer exists, and the records of other PID namespaces (or written before the namespace field) older than 30 days; a group record stays while its group has members. */
export function registerOwned(options: { pid: number; kind: string; group: boolean }): OwnedRegistration | null;

/** Removes only the record that registerOwned returned for this registration. A group record stays while its group has members. */
export function unregisterOwned(registration: OwnedRegistration | null | undefined): void;

/** Whether a process group still has a member. A zombie member counts only while it still has threads (Linux /proc num_threads above 1). Always false on Windows. */
export function groupAlive(pid: number): boolean;

/** Every registered process with its state; unreadable records are skipped and named in notes. */
export function listOwned(): OwnedProcessList;
