/** Run slots per grant. A run holds one slot until it settles. */
export const REMOTE_SLOT_LIMIT: number;

/** A grant name: 1 to 64 letters, digits, "_" or "-". */
export const GRANT_PATTERN: RegExp;

/** Permission modes, least permissive first. */
export const PERMISSION_MODES: readonly string[];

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

/** Whether `path` is `root` or lies inside it. Both paths are real paths. */
export function isInside(root: string, path: string): boolean;

/** Whether the workspace is on the trusted list, or inside a listed workspace, after symlinks are resolved. */
export function isTrustedWorkspace(workspace: string): boolean;

export function pidAlive(pid: number): boolean;

/** The start time of a process, or null when it is unknown. A reused pid has another start time. */
export function processStart(pid: number): string | null;

/** The slots of the grant that no live run holds. */
export function freeSlots(grant: string): number;

/**
 * Takes the first free slot of the grant and writes the record into it. Returns the slot path, or undefined when every
 * slot is held by a live run.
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

/** Sends SIGTERM to the live runs of a grant. Returns how many were signalled. */
export function revokeGrant(grant: string): number;
