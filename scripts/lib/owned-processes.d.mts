/** Types for scripts/lib/owned-processes.mjs. */

/** running: alive and its registering process is alive. orphan: alive, registering process gone. gone: the pid no longer holds it. unknown: not confirmed. */
export type OwnedProcessState = 'running' | 'orphan' | 'gone' | 'unknown';

export interface OwnedRegistration {
  id: string;
  pid: number;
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

/** Records a spawned child when OMC_PROCESS_REGISTRY=1. Returns null when nothing was recorded. Never throws. */
export function registerOwned(options: { pid: number; kind: string; group: boolean }): OwnedRegistration | null;

/** Removes only the record that registerOwned returned for this registration. */
export function unregisterOwned(registration: OwnedRegistration | null | undefined): void;

/** Every registered process with its state; unreadable records are skipped and named in notes. */
export function listOwned(): OwnedProcessList;
