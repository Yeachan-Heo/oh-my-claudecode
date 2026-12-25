/**
 * The sessions an editor can load again. The store lives in the working directory's OMC state and
 * is separate from the client registry of the ACP client, so the two never share a file.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getOmcRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';

export interface AgentSessionRecord {
  id: string;
  cwd: string;
  /** The Claude session id the SDK reports; set once the conversation has produced a message. */
  sdkSessionId?: string;
  createdAt: string;
  updatedAt: string;
}

function storeFile(cwd: string): string {
  return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'state', 'acp', 'agent-sessions.json');
}

function readStore(cwd: string): Record<string, AgentSessionRecord> {
  const file = storeFile(cwd);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, AgentSessionRecord>;
  } catch {
    // A damaged store is kept as a .bad copy; the next save starts a new store.
    copyFileSync(file, `${file}.bad`);
    return {};
  }
}

export function findAgentSession(cwd: string, id: string): AgentSessionRecord | undefined {
  return readStore(cwd)[id];
}

/**
 * The records saved for a working directory, most recently updated first. The store can be shared by
 * several working directories, so records of other directories are left out. A record without a Claude
 * session (a session that never ran) cannot be resumed, so it is left out too.
 */
export function listAgentSessions(cwd: string): AgentSessionRecord[] {
  return Object.values(readStore(cwd))
    .filter((record) => record.cwd === cwd && record.sdkSessionId !== undefined)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Writes one record into the store of its working directory, through a temporary file. */
export function saveAgentSession(record: AgentSessionRecord): void {
  const file = storeFile(record.cwd);
  const store = readStore(record.cwd);
  store[record.id] = record;
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}
