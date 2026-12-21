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

export const contentKey = (content: string): string => createHash('sha256').update(content).digest('hex');

export const emptyLinks = (): LinkFile => ({ syncs_since_reconcile: 0, links: {} });

export function linksPath(sessionId: string, env: NodeJS.ProcessEnv): string {
  return join(taskListLogDir(env), 'ado', sessionId, 'main.links.json');
}

/** The links of the session: an empty file when none was written yet; a file that cannot be read is a reason to stop, since
 *  an empty answer would create every work item a second time. */
export function readLinks(path: string): Resolved<LinkFile> {
  if (!existsSync(path)) return { ok: true, value: emptyLinks() };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LinkFile> | null;
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.links !== 'object' || parsed.links === null) {
      return { ok: false, reason: `the link file is not readable: ${path}` };
    }
    return {
      ok: true,
      value: {
        ...(typeof parsed.last_sync === 'string' ? { last_sync: parsed.last_sync } : {}),
        ...(typeof parsed.last_sync_filters === 'string' ? { last_sync_filters: parsed.last_sync_filters } : {}),
        syncs_since_reconcile: Number.isInteger(parsed.syncs_since_reconcile) ? (parsed.syncs_since_reconcile as number) : 0,
        links: parsed.links,
      },
    };
  } catch {
    return { ok: false, reason: `the link file is not readable: ${path}` };
  }
}

export function writeLinks(path: string, file: LinkFile): void {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
}
