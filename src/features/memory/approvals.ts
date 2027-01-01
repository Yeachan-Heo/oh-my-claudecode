/**
 * Approvals: the user's consent to show one entry of one project in automatic prompts on this computer. An approval holds the
 * project storage key, the entry identifier and the sha256 of the entry text the user approved, never the text itself. A changed
 * text no longer matches its approval, so it needs a new one. The project is the one the project registry names for the directory,
 * so checkouts of one repository share approvals, while two clones with the same identifier do not. The file is in the global OMC
 * state, is written under a file lock and atomically with mode 0600, and is never overwritten when it cannot be read.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { listProjects, projectStorageKey, registerProject, removeProject, resolveProject } from './projects.js';

export interface Approval {
  /** Storage key of the project, see projectStorageKey. */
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

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
// An entry is named by its file name inside the wiki directory: a single path part ending in .md.
const ENTRY_ID_PATTERN = /^[^/\\]+\.md$/;

const approvalSchema = z.object({
  storageKey: z.string().min(1),
  entryId: z.string().min(1),
  sha256: z.string().regex(SHA256_PATTERN),
  approvedAt: z.string().min(1),
});

const storeSchema = z
  .object({ schemaVersion: z.literal(1), approvals: z.array(approvalSchema) })
  .refine(
    (store) => new Set(store.approvals.map((a) => `${a.storageKey}\n${a.entryId}`)).size === store.approvals.length,
    'approvals must be unique per project and entry',
  );

const STORE_FILE = 'approvals.json';
const STORE_LOCK_TIMEOUT_MS = 5000;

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
  const parsed = storeSchema.safeParse(json);
  if (!parsed.success) throw damaged;
  return parsed.data;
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

function checkEntryAndHash(entryId: string, sha256: string): void {
  if (!ENTRY_ID_PATTERN.test(entryId)) throw new ApprovalError(`entry identifier is not a wiki page file name: ${entryId}`);
  if (!SHA256_PATTERN.test(sha256)) throw new ApprovalError('sha256 must be 64 lowercase hex characters');
}

/**
 * Approves the entry text with this sha256 for the project of the directory. Registers the project without consent when it is
 * new. A new approval for the same entry replaces the old one. Throws ProjectRegistryError when the directory cannot be placed.
 */
export function approveEntry(root: string, entryId: string, sha256: string): Approval {
  checkEntryAndHash(entryId, sha256);
  const storageKey = projectStorageKey(registerProject(root));
  return mutateStore((store) => {
    const approval: Approval = { storageKey, entryId, sha256, approvedAt: new Date().toISOString() };
    store.approvals = store.approvals.filter((a) => a.storageKey !== storageKey || a.entryId !== entryId);
    store.approvals.push(approval);
    return approval;
  });
}

/**
 * True only when the project of the directory has an approval for this entry and the approved sha256 equals the given one.
 * A project that is not registered has no approvals.
 */
export function isApproved(root: string, entryId: string, sha256: string): boolean {
  const project = resolveProject(root);
  if (project === null) return false;
  const storageKey = projectStorageKey(project);
  const approval = readStore().approvals.find((a) => a.storageKey === storageKey && a.entryId === entryId);
  return approval !== undefined && approval.sha256 === sha256;
}

/** Removes the approval of this entry for the project of the directory. Returns false when there was none. */
export function revokeApproval(root: string, entryId: string): boolean {
  const project = resolveProject(root);
  if (project === null) return false;
  const storageKey = projectStorageKey(project);
  return mutateStore((store) => {
    const before = store.approvals.length;
    store.approvals = store.approvals.filter((a) => a.storageKey !== storageKey || a.entryId !== entryId);
    return store.approvals.length !== before;
  });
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
