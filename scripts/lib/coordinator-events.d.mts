/** Types of the coordinator event log helpers (scripts/lib/coordinator-events.mjs). */

export interface CoordinatorEventRow {
  event_id: string;
  created_at: string;
  type: string;
  session_id?: string;
  [field: string]: unknown;
}

export const TURN_TEXT_MAX_CHARS: number;

export function isCoordinatorKey(value: unknown): value is string;

/** The log file of a key under the coordinator state. Throws invalid_key for a bad key. */
export function coordinatorEventsPath(key: string): string;

/** Appends one event row (secrets masked) and returns the row as written. */
export function appendCoordinatorEvent(key: string, event: Record<string, unknown>): CoordinatorEventRow;

/** coordinator.enabled in .omc-config.json; off when unset or unreadable. */
export function coordinatorEnabled(): boolean;

/** The key a hook writes to, or null. */
export function hookCoordinatorKey(data: Record<string, unknown> | null | undefined, env?: NodeJS.ProcessEnv): string | null;

export function recordTurnCompleted(data: Record<string, unknown> | null | undefined, env?: NodeJS.ProcessEnv): boolean;

export function recordSessionEnded(data: Record<string, unknown> | null | undefined, env?: NodeJS.ProcessEnv): boolean;

/** A pending gate record of a question or permission request. */
export function coordinatorGatePath(id: string): string;

/** The answer file a controller writes to a question gate. */
export function coordinatorAnswerPath(id: string): string;

/** The decision file a controller writes to a permission gate. */
export function coordinatorPermissionPath(id: string): string;

/** Writes a JSON file atomically (temporary file, then rename). */
export function writeCoordinatorFile(path: string, value: unknown): string;
export function writeCoordinatorFileOnce(path: string, value: unknown): string;
