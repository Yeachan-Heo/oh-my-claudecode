/**
 * The links between the tasks of a session's main list and the Azure DevOps work items they are synced with, in
 * <logdir>/ado/<session>/main.links.json. A task is linked by the hash of its text: the link holds the work item id, the revision the
 * service last reported, the local status and the state the service had at the last sync. The file holds no token.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { taskListLogDir } from '../../../scripts/lib/jev-task-list.mjs';
import type { LocalStatus, Resolved } from './config.js';

export interface LinkRecord {
  id: number;
  rev: number;
  status: LocalStatus;
  /** The Azure DevOps state the service had at the last sync (the state sent by a push, or the one a pull read). */
  state: string;
}

export interface LinkFile {
  /** When the last pull ran; the next incremental pull reads the work items changed from the UTC day before it on. */
  last_sync?: string;
  /** The filters of the pull that set last_sync: a pull with other filters reads the whole query. */
  last_sync_filters?: string;
  /** Syncs since the last reconciliation scan. */
  syncs_since_reconcile: number;
  /** The links by contentKey of the task text. */
  links: Record<string, LinkRecord>;
}

const LOCAL_STATUSES: readonly LocalStatus[] = ['pending', 'in_progress', 'completed', 'abandoned'];
/** A contentKey: the lowercase hex of a SHA-256 digest. */
const CONTENT_KEY = /^[0-9a-f]{64}$/;

export const contentKey = (content: string): string => createHash('sha256').update(content).digest('hex');

export const emptyLinks = (): LinkFile => ({ syncs_since_reconcile: 0, links: {} });

export function linksPath(sessionId: string, env: NodeJS.ProcessEnv): string {
  return join(taskListLogDir(env), 'ado', sessionId, 'main.links.json');
}

const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isLocalStatus = (value: unknown): value is LocalStatus => (LOCAL_STATUSES as readonly unknown[]).includes(value);

/** One link, or null when a field is not what the sync writes: id and rev are positive integers, status a local status, state text. */
function linkRecordOf(raw: unknown): LinkRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { id, rev, status, state } = raw as Record<string, unknown>;
  if (!isPositiveInteger(id) || !isPositiveInteger(rev) || !isLocalStatus(status) || typeof state !== 'string') return null;
  return { id, rev, status, state };
}

/** The link file, checked field by field. One bad field makes the whole file unreadable: a sync that acted on the rest could create
 *  work items a second time or drop links it cannot see. */
function linkFileOf(raw: unknown): LinkFile | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const file = raw as Record<string, unknown>;
  const lastSync = typeof file.last_sync === 'string' ? file.last_sync : undefined;
  const lastSyncFilters = typeof file.last_sync_filters === 'string' ? file.last_sync_filters : undefined;
  if (file.last_sync !== undefined && lastSync === undefined) return null;
  if (file.last_sync_filters !== undefined && lastSyncFilters === undefined) return null;
  const { syncs_since_reconcile: syncs, links } = file;
  if (typeof syncs !== 'number' || !Number.isSafeInteger(syncs) || syncs < 0) return null;
  if (typeof links !== 'object' || links === null || Array.isArray(links)) return null;
  const records: Record<string, LinkRecord> = {};
  for (const [key, value] of Object.entries(links)) {
    const record = linkRecordOf(value);
    if (record === null || !CONTENT_KEY.test(key)) return null;
    records[key] = record;
  }
  return {
    ...(lastSync === undefined ? {} : { last_sync: lastSync }),
    ...(lastSyncFilters === undefined ? {} : { last_sync_filters: lastSyncFilters }),
    syncs_since_reconcile: syncs,
    links: records,
  };
}

/** The links of the session: an empty file when none was written yet; a file that cannot be read is a reason to stop, since
 *  an empty answer would create every work item a second time. */
export function readLinks(path: string): Resolved<LinkFile> {
  if (!existsSync(path)) return { ok: true, value: emptyLinks() };
  const unreadable: Resolved<LinkFile> = { ok: false, reason: `the link file is not readable: ${path}` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return unreadable;
  }
  const file = linkFileOf(raw);
  return file === null ? unreadable : { ok: true, value: file };
}

export function writeLinks(path: string, file: LinkFile): void {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
}
