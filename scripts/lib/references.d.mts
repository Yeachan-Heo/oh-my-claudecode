export interface ReferenceEntry {
  alias: string;
  kind: 'path' | 'repository';
  /** Absolute folder: the path, or the clone directory of a repository (null when the entry is refused). */
  location: string | null;
  /** The expanded https or file URL of a repository, null for a path or a refused entry. */
  url: string | null;
  branch: string;
  /** Why a repository entry was refused; null when it is usable. */
  error: string | null;
  description: string;
  hidden: boolean;
}

export interface ReferenceSyncResult {
  alias: string;
  ok: boolean;
  cloned?: boolean;
  refreshed?: boolean;
  error?: string;
}

export function referencesEnabled(): boolean;
export function repositoryUrl(value: string): string;
export function referenceCacheDir(url: string, branch?: string): string;
export function loadReferences(cwd: string, options?: { strict?: boolean }): ReferenceEntry[];
export function referenceContextBlock(cwd: string): string;
export function referenceMentionNotes(prompt: string, cwd: string): string;
export function isInsideReferenceClone(target: string, cwd: string): boolean;
export function syncReferences(cwd: string, options?: { refresh?: boolean; strict?: boolean }): ReferenceSyncResult[];

export interface ReferenceSpec {
  path?: string;
  repository?: string;
  branch?: string;
  description?: string;
  hidden?: boolean;
}

export function referenceSpecFromTarget(
  target: string,
  options?: { branch?: string; description?: string; hidden?: boolean; cwd?: string },
): ReferenceSpec;
export function referenceConfigFile(cwd: string, scope: 'project' | 'user'): string;
export function addReference(cwd: string, scope: 'project' | 'user', alias: string, spec: ReferenceSpec): string;
export function removeReference(cwd: string, scope: 'project' | 'user', alias: string): boolean;
export function startReferenceSyncInBackground(cwd: string): void;
