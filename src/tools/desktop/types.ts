/**
 * Shared types of the desktop tools: the snapshot a backend returns, the action it performs, and the
 * structured error codes the tools report back to the caller.
 */

/** Native identity of an accessible object: the unique bus name of its application and its object path. */
export interface NativeIdentity {
  owner: string;
  path: string;
}

export interface SnapshotNode {
  identity: NativeIdentity;
  /** Identity of the parent node; null for a direct child of the window. */
  parent: NativeIdentity | null;
  role: string;
  name: string;
  text?: string;
  /** True when the helper cut the text to its per-node limit. */
  textTruncated?: boolean;
  actions: string[];
  states: string[];
}

export interface WindowSnapshot {
  root: NativeIdentity;
  /** False when the walk stopped early (node limit reached, a child could not be read). */
  complete: boolean;
  /** Descendants of the window in depth-first order: a parent comes before its children. */
  nodes: SnapshotNode[];
}

export type DesktopAction =
  | { kind: 'invoke' }
  | { kind: 'focus' }
  | { kind: 'set_text'; text: string }
  | { kind: 'click' }
  | { kind: 'key'; keys: string };

export interface ActRequest {
  identity: NativeIdentity;
  role: string;
  name: string;
  action: DesktopAction;
  foreground: boolean;
}

export interface DesktopBackend {
  /** Finds the window by title and returns its tree. Throws DesktopError (target_ambiguous, backend_unavailable). */
  snapshot(window: string): Promise<WindowSnapshot>;
  /** Performs one action on an element the caller has checked against the current revision. */
  act(request: ActRequest): Promise<void>;
}

export const DESKTOP_ERROR_CODES = [
  'element_stale',
  'write_not_applied',
  'no_focused_text_input',
  'target_ambiguous',
  'backend_unavailable',
] as const;

export type DesktopErrorCode = (typeof DESKTOP_ERROR_CODES)[number];

export class DesktopError extends Error {
  readonly code: DesktopErrorCode;

  constructor(code: DesktopErrorCode, message: string) {
    super(message);
    this.name = 'DesktopError';
    this.code = code;
  }
}
