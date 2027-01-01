/** Run slots per grant. A run holds one slot until it settles. */
export const REMOTE_SLOT_LIMIT: number;

/** A grant name: 1 to 64 letters, digits, "_" or "-". */
export const GRANT_PATTERN: RegExp;

/** Permission modes, least permissive first. */
export const PERMISSION_MODES: readonly string[];

/** Operations a grant may run: task starts a run, overview reads the attention overview of this host. */
export const REMOTE_OPS: readonly string[];

/** Request names of the remote worker operations. A grant runs them only with its worker permission, never with task or overview. */
export const WORKER_OPS: ReadonlySet<string>;

/** The permissions a grant entry may list: the request operations, and worker for the worker operations. */
export const GRANT_OPS: readonly string[];

/** A failure with the code the remote caller sees, for example workspace_not_trusted or grant_limit. */
export class RemoteError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}

/** The config root of the remote runner: OMC_HOME, else the XDG config root on Linux, else ~/.omc. */
export function remoteRoot(): string;

/** The permission mode a run gets: the requested mode, lowered to the ceiling when the ceiling ranks lower. */
export function permissionAtMost(requested: string, ceiling: string): string;

/** The ceiling of this host. A missing file means `default`. Throws RemoteError with code ceiling_invalid otherwise. */
export function readCeiling(): string;

/** The operations remote-grants.json lists for a grant, or undefined when it has no entry for the grant. Throws RemoteError grants_invalid. */
export function explicitGrantOps(grant: string): string[] | undefined;

/** The operations a grant may run. Without an entry, task only. Throws RemoteError grants_invalid. */
export function allowedOps(grant: string): string[];

/** Allows or denies one operation of a grant and returns the operations it now lists. Throws RemoteError grants_invalid. */
export function setGrantOp(grant: string, op: string, allowed: boolean): string[];

/** Takes away a grant's operations beyond task. Returns whether the grants file changed. Throws RemoteError grants_invalid. */
export function dropGrantOps(grant: string): boolean;

/** Whether `path` is `root` or lies inside it. Both paths are real paths. */
export function isInside(root: string, path: string): boolean;

/** Whether the workspace is on the trusted list, or inside a listed workspace, after symlinks are resolved. */
export function isTrustedWorkspace(workspace: string): boolean;

export function pidAlive(pid: number): boolean;

/** The slots of the grant that no live run holds. */
export function freeSlots(grant: string): number;

/**
 * Takes the first free slot of the grant and writes the record into it. Returns the slot path, or undefined when every
 * slot is held by a live run. Throws RemoteError with code identity_unreadable when this process's start identity cannot be read.
 */
export function acquireSlot(grant: string, record: Record<string, unknown>): string | undefined;

/** Removes a slot taken by acquireSlot, only while the slot still holds the record of run `id`. An undefined path does nothing. */
export function releaseSlot(path: string | undefined, id: string): void;

/** A live run of a grant, with the fields its slot record holds. */
export interface LiveRun {
  grant: string;
  id: string;
  pid: number;
  started: string;
  workspace: string;
}

/** The live runs of one grant, or of every grant when `grant` is undefined. */
export function listLiveRuns(grant?: string): LiveRun[];

/**
 * Sends SIGTERM to the live runs of a grant whose identity still matches. A run whose identity cannot be read is not signalled:
 * it is returned in `unstopped` with its pid and the reason.
 */
export function revokeGrant(grant: string): {
  stopped: number;
  unstopped: { pid: number; id: string; reason: string }[];
};
