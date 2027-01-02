/**
 * Approvals: the user's consent to show one entry of one project in automatic prompts on this computer. An approval holds the
 * project storage key, the entry identifier and the sha256 of the entry text the user approved, never the text itself. A changed
 * text no longer matches its approval, so it needs a new one. The project is the one the project registry names for the directory,
 * so checkouts of one repository share approvals, while two clones with the same identifier do not. The global library has its own
 * approvals under a key that no project has, in the same file. The file is in the global OMC state, is written under a file lock
 * and atomically with mode 0600, and is never overwritten when it cannot be read.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { arrayOf, isNonEmptyString, isRecord, isSha256, SHA256_PATTERN } from '../../lib/stored-shape.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { isApprovableEntryId } from './approvable.js';
import { listProjects, projectStorageKey, registerProject, removeProject, resolveProject } from './projects.js';

export interface Approval {
  /** Storage key of the project, see projectStorageKey, or GLOBAL_STORAGE_KEY for the global library. */
  readonly storageKey: string;
  readonly entryId: string;
  /** sha256 of the entry text the user approved, as lowercase hex. */
  readonly sha256: string;
  /** ISO time of the approval. */
  readonly approvedAt: string;
}

interface ApprovalStore {
  schemaVersion: 1;
  approvals: Approval[];
}

/** Thrown when the store is damaged or an approval is refused. The store is left unchanged. */
export class ApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalError';
  }
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function approvalOf(value: unknown): Approval | null {
  if (!isRecord(value)) return null;
  const { storageKey, entryId, sha256, approvedAt } = value;
  if (!isNonEmptyString(storageKey) || !isNonEmptyString(entryId) || !isSha256(sha256) || !isNonEmptyString(approvedAt)) return null;
  return { storageKey, entryId, sha256, approvedAt };
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function storeOf(value: unknown): ApprovalStore | null {
  if (!isRecord(value) || value.schemaVersion !== 1) return null;
  const approvals = arrayOf(value.approvals, approvalOf);
  // One approval per project and entry.
  if (approvals === null || new Set(approvals.map((a) => `${a.storageKey}\n${a.entryId}`)).size !== approvals.length) return null;
  return { schemaVersion: 1, approvals };
}

const STORE_FILE = 'approvals.json';
const STORE_LOCK_TIMEOUT_MS = 5000;
// A project key is `<ino>:<birthNs>` (projectStorageKey), so this key never equals one.
export const GLOBAL_STORAGE_KEY = 'global-library';

export function approvalStorePath(): string {
  return getGlobalOmcStatePath('memory', STORE_FILE);
}

function readStore(): ApprovalStore {
  const path = approvalStorePath();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, approvals: [] };
    throw new ApprovalError(`approval store cannot be read: ${path}`);
  }
  const damaged = new ApprovalError(`approval store is damaged; it is left unchanged and grants no approval: ${path}`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw damaged;
  }
  const store = storeOf(json);
  if (store === null) throw damaged;
  return store;
}

// Runs mutate on the store under the file lock and writes the store back. A throw from mutate writes nothing.
function mutateStore<T>(mutate: (store: ApprovalStore) => T): T {
  const path = approvalStorePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLockSync(
    lockPathFor(path),
    () => {
      const store = readStore();
      const result = mutate(store);
      atomicWriteJsonSync(path, store, undefined, undefined, true);
      return result;
    },
    { timeoutMs: STORE_LOCK_TIMEOUT_MS },
  );
}

/** One entry to approve: its identifier (see approvable.ts) and the sha256 of the text shown. */
export interface EntryApproval {
  readonly entryId: string;
  readonly sha256: string;
}

// Throws before anything is written when one entry is refused.
function checkEntries(entries: readonly EntryApproval[]): void {
  for (const { entryId, sha256 } of entries) {
    if (!isApprovableEntryId(entryId)) throw new ApprovalError(`entry identifier cannot be approved: ${entryId}`);
    if (!SHA256_PATTERN.test(sha256)) throw new ApprovalError('sha256 must be 64 lowercase hex characters');
  }
}

// Stores the approvals of several entries under a storage key in one locked write. A later entry with the same identifier replaces
// an earlier one, so the store never holds two approvals of one entry. The caller has checked the entries.
function approveManyUnder(storageKey: string, entries: readonly EntryApproval[]): Approval[] {
  const latest = new Map(entries.map(({ entryId, sha256 }) => [entryId, sha256] as const));
  return mutateStore((store) => {
    const approvedAt = new Date().toISOString();
    const approvals = [...latest].map(([entryId, sha256]): Approval => ({ storageKey, entryId, sha256, approvedAt }));
    const entryIds = new Set(latest.keys());
    store.approvals = store.approvals.filter((a) => a.storageKey !== storageKey || !entryIds.has(a.entryId));
    store.approvals.push(...approvals);
    return approvals;
  });
}

// The sha256 each entry of the storage key was approved with, by entry identifier.
function hashesUnder(approvals: readonly Approval[], storageKey: string): Map<string, string> {
  return new Map<string, string>(approvals.filter((a) => a.storageKey === storageKey).map((a): [string, string] => [a.entryId, a.sha256]));
}

// True when the storage key has an approval of this entry with this sha256.
function approvedUnder(storageKey: string, entryId: string, sha256: string): boolean {
  const approval = readStore().approvals.find((a) => a.storageKey === storageKey && a.entryId === entryId);
  return approval !== undefined && approval.sha256 === sha256;
}

// Removes the approval of this entry under the storage key. Returns false when there was none.
function revokeUnder(storageKey: string, entryId: string): boolean {
  return mutateStore((store) => {
    const before = store.approvals.length;
    store.approvals = store.approvals.filter((a) => a.storageKey !== storageKey || a.entryId !== entryId);
    return store.approvals.length !== before;
  });
}

/**
 * Approves several entries of the project of the directory in one locked write. Registers the project without consent when it is new.
 * A refused entry writes nothing. Throws ApprovalError for a refused entry and ProjectRegistryError when the directory cannot be placed.
 */
export function approveEntries(root: string, entries: readonly EntryApproval[]): Approval[] {
  checkEntries(entries);
  return approveManyUnder(projectStorageKey(registerProject(root)), entries);
}

/**
 * Approves the entry text with this sha256 for the project of the directory. A new approval for the same entry replaces the old one.
 */
export function approveEntry(root: string, entryId: string, sha256: string): Approval {
  const [approval] = approveEntries(root, [{ entryId, sha256 }]);
  return approval;
}

/**
 * True only when the project of the directory has an approval for this entry and the approved sha256 equals the given one.
 * A project that is not registered has no approvals.
 */
export function isApproved(root: string, entryId: string, sha256: string): boolean {
  const project = resolveProject(root);
  if (project === null) return false;
  return approvedUnder(projectStorageKey(project), entryId, sha256);
}

/** The sha256 each entry was approved with, by entry identifier: one map for the project and one for the global library. */
export interface ApprovedHashes {
  readonly project: ReadonlyMap<string, string>;
  readonly global: ReadonlyMap<string, string>;
}

/**
 * The approvals of the project of the directory and of the global library, read in one call: the project is resolved once and the store
 * is read once, so a caller compares each entry against the maps without reading again. The project map is empty when the project is not
 * registered. Throws ApprovalError when the store cannot be read or is damaged, and ProjectRegistryError when the directory is refused.
 */
export function approvedHashesOf(root: string): ApprovedHashes {
  const project = resolveProject(root);
  const approvals = readStore().approvals;
  return {
    project: project === null ? new Map<string, string>() : hashesUnder(approvals, projectStorageKey(project)),
    global: hashesUnder(approvals, GLOBAL_STORAGE_KEY),
  };
}

/**
 * The sha256 each entry of the storage key was approved with. The caller resolves the project, so it is not resolved again here.
 */
export function approvedHashesUnder(storageKey: string): ReadonlyMap<string, string> {
  return hashesUnder(readStore().approvals, storageKey);
}

/** Removes the approval of this entry for the project of the directory. Returns false when there was none. */
export function revokeApproval(root: string, entryId: string): boolean {
  const project = resolveProject(root);
  if (project === null) return false;
  return revokeUnder(projectStorageKey(project), entryId);
}

/**
 * Approves several library entries in one locked write. The library belongs to no project, so no project is registered and no project
 * consent is needed. A refused entry writes nothing.
 */
export function approveGlobalEntries(entries: readonly EntryApproval[]): Approval[] {
  checkEntries(entries);
  return approveManyUnder(GLOBAL_STORAGE_KEY, entries);
}

/**
 * Approves the text of a global library entry with this sha256. The library belongs to no project, so no project is registered and
 * no project consent is needed. A new approval for the same entry replaces the old one.
 */
export function approveGlobalEntry(entryId: string, sha256: string): Approval {
  const [approval] = approveGlobalEntries([{ entryId, sha256 }]);
  return approval;
}

/** A library entry whose approval moves to the sha256 its text has now. The approval moves only while it still holds `fromSha256`. */
export interface GlobalApprovalMove {
  readonly entryId: string;
  readonly fromSha256: string;
  readonly sha256: string;
}

/**
 * Moves the approvals of library entries to new sha256 values in one locked write. An approval moves only while it still holds the sha256 the
 * caller read (`fromSha256`): one revoked, or given another sha256, since then stays as it is. A refused entry writes nothing. Returns the
 * approvals moved.
 */
export function moveGlobalApprovals(moves: readonly GlobalApprovalMove[]): Approval[] {
  checkEntries(moves);
  const latest = new Map(moves.map((move) => [move.entryId, move] as const));
  return mutateStore((store) => {
    const approvedAt = new Date().toISOString();
    const moved: Approval[] = [];
    store.approvals = store.approvals.map((approval) => {
      const move = approval.storageKey === GLOBAL_STORAGE_KEY ? latest.get(approval.entryId) : undefined;
      if (move === undefined || move.fromSha256 !== approval.sha256) return approval;
      const next: Approval = { ...approval, sha256: move.sha256, approvedAt };
      moved.push(next);
      return next;
    });
    return moved;
  });
}

/** True only when the global library has an approval for this entry and the approved sha256 equals the given one. */
export function isGlobalApproved(entryId: string, sha256: string): boolean {
  return approvedUnder(GLOBAL_STORAGE_KEY, entryId, sha256);
}

/** Removes the approval of this global library entry. Returns false when there was none. */
export function revokeGlobalApproval(entryId: string): boolean {
  return revokeUnder(GLOBAL_STORAGE_KEY, entryId);
}

// Removes the approvals of the storages with these keys.
function removeApprovalsOf(storageKeys: readonly string[]): void {
  mutateStore((store) => {
    store.approvals = store.approvals.filter((a) => !storageKeys.includes(a.storageKey));
  });
}

/**
 * Removes the project with this identifier, and the approvals of every storage it had, so a directory registered again under one of
 * those storages starts with none. The storage keys are collected before the entries go. The approvals go first: a failure after
 * that leaves the project without approvals. Returns false when there is no such project. Throws ApprovalError when the approval
 * store is damaged, and removes nothing then.
 */
export function removeProjectAndApprovals(id: string): boolean {
  const storageKeys = listProjects()
    .filter((project) => project.id === id)
    .map((project) => projectStorageKey(project));
  if (storageKeys.length === 0) return false;
  removeApprovalsOf(storageKeys);
  return removeProject(id);
}
