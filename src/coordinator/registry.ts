import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';
import { CoordinatorError } from './envelope.js';
import { coordinatorStateDir, registryLockPath, registryPath } from './paths.js';

/**
 * The session registry: every session this coordinator started or registered. One file shared by all coordinator
 * processes (two controllers are two server processes), so every read-modify-write runs under one lock and ends with
 * an atomic replace.
 */

export interface RegistryEntry {
  /** The registry key: a random key of a started session, or the session_id of a registered one. */
  key: string;
  /** The short id from the `backgrounded · <id>` line (or the host id of a registered session). */
  id: string | null;
  /** The full session id: from `claude agents --json`, or from the first row of the event log. */
  sessionId: string | null;
  /** The --settings file the session was started with; a resume reuses it. */
  settingsPath: string | null;
  cwd: string;
  /** The idempotency key the caller gave to start_session, if any. */
  idempotencyKey: string | null;
  name: string;
  /** The model profile the session was started with, if any. */
  profile: string | null;
  /** True for a session added with register_session (no gates). */
  registered: boolean;
  /** True once a prompt was answered by a copy of the session under a new id. */
  forked: boolean;
  createdAt: string;
  updatedAt: string;
}

interface RegistryFile {
  version: 1;
  sessions: RegistryEntry[];
}

export function readRegistry(): RegistryEntry[] {
  const path = registryPath();
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new CoordinatorError('registry_unreadable', 'the session registry is not valid JSON');
  }
  const sessions = (parsed as Partial<RegistryFile> | null)?.sessions;
  if (!Array.isArray(sessions)) throw new CoordinatorError('registry_unreadable', 'the session registry has no sessions list');
  return sessions as RegistryEntry[];
}

/** How long a writer waits for the registry lock held by another coordinator process before it gives up as registry_busy. */
const REGISTRY_LOCK_WAIT_MS = 10_000;

/**
 * Runs fn on the registry under the registry lock and writes the result back atomically. fn returns the new list and a value.
 * A writer waits up to REGISTRY_LOCK_WAIT_MS for the lock; a lock still held after that is registry_busy.
 */
export function updateRegistry<T>(fn: (entries: RegistryEntry[]) => { entries: RegistryEntry[]; value: T }): T {
  mkdirSync(coordinatorStateDir(), { recursive: true });
  const handle = acquireFileLockSync(registryLockPath(), { timeoutMs: REGISTRY_LOCK_WAIT_MS, retryDelayMs: 25 });
  if (!handle) throw new CoordinatorError('registry_busy', 'the session registry is held by another coordinator process; try again');
  try {
    const next = fn(readRegistry());
    mkdirSync(dirname(registryPath()), { recursive: true });
    const file: RegistryFile = { version: 1, sessions: next.entries };
    atomicWriteFileSync(registryPath(), JSON.stringify(file, null, 2) + '\n');
    return next.value;
  } finally {
    releaseFileLockSync(handle);
  }
}

export function findEntry(entries: RegistryEntry[], session: string): RegistryEntry | undefined {
  return entries.find((entry) => entry.key === session || entry.id === session || entry.sessionId === session);
}
