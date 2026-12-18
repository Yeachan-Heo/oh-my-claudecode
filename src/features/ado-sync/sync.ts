/**
 * The sync of the main list of one session with the Azure DevOps work items of the configured projects. Push sends the tasks of the
 * list to the service; a task that is not linked is created, a linked one is moved to its state when the state differs. The list is
 * never changed by a push.
 */
import { MAIN, readList, type TaskListItem } from '../../../scripts/lib/jev-task-list.mjs';
import { AdoClient, AdoError } from './client.js';
import { type AdoConnection, type LocalStatus, type StateMap } from './config.js';
import { contentKey, linksPath, readLinks, writeLinks, type LinkFile } from './links.js';

export interface SyncResult {
  code: number;
  stdout: string;
}

export interface PushOptions {
  dryRun: boolean;
}

/** The local status that a state of the service stands for: the state_map entries first (case-insensitive), then the Agile names. */
export function statusOfState(state: string, map: StateMap): LocalStatus {
  const wanted = state.trim().toLowerCase();
  for (const status of ['pending', 'in_progress', 'completed'] as const) {
    if (map[status].toLowerCase() === wanted) return status;
  }
  if (wanted === 'active') return 'in_progress';
  if (wanted === 'closed' || wanted === 'resolved') return 'completed';
  return 'pending';
}

const errorText = (error: unknown): string => (error instanceof AdoError || error instanceof Error ? error.message : String(error));

/**
 * Sends the main list of the session. A task with no link is created in the initial state (the pending state of the map); when that is
 * not its state, it is moved there. A linked task is moved when the state the service had at the last sync does not stand for its status.
 * Each write is one request, never retried; a link is saved as soon as its work item exists, so a later failure cannot create it twice.
 */
export async function pushList(
  connection: AdoConnection,
  project: string,
  sessionId: string,
  env: NodeJS.ProcessEnv,
  options: PushOptions,
): Promise<SyncResult> {
  const items: TaskListItem[] = readList(sessionId, MAIN, env)?.items ?? [];
  const path = linksPath(sessionId, env);
  const read = readLinks(path);
  if (!read.ok) return { code: 1, stdout: read.reason };
  const file: LinkFile = read.value;
  const client = new AdoClient(connection);
  const initial = connection.stateMap.pending;
  const lines: string[] = [];
  const seen = new Set<string>();
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let failed = 0;

  for (const item of items) {
    // host tasks (with an id) and abandoned tasks are not sent
    if (item.id !== undefined || item.status === 'abandoned') continue;
    const key = contentKey(item.content);
    if (seen.has(key)) {
      lines.push(`skipped "${item.content}": the same text is another task of the list`);
      continue;
    }
    seen.add(key);
    const target = connection.stateMap[item.status];
    const link = file.links[key];
    try {
      if (!link) {
        if (options.dryRun) {
          lines.push(`would create "${item.content}" in state ${target}`);
          continue;
        }
        const work = await client.createTask(project, item.content);
        file.links[key] = { id: work.id, rev: work.rev, status: item.status, state: initial };
        writeLinks(path, file);
        if (target !== initial) {
          const moved = await client.setState(project, work.id, target);
          file.links[key] = { id: work.id, rev: moved.rev, status: item.status, state: target };
          writeLinks(path, file);
        }
        lines.push(`created #${work.id} "${item.content}" in state ${target}`);
        created += 1;
        continue;
      }
      if (statusOfState(link.state, connection.stateMap) === item.status) {
        unchanged += 1;
        continue;
      }
      if (options.dryRun) {
        lines.push(`would update #${link.id} "${item.content}" to state ${target}`);
        continue;
      }
      const moved = await client.setState(project, link.id, target);
      file.links[key] = { id: link.id, rev: moved.rev, status: item.status, state: target };
      writeLinks(path, file);
      lines.push(`updated #${link.id} "${item.content}" to state ${target}`);
      updated += 1;
    } catch (error) {
      failed += 1;
      lines.push(`error "${item.content}": ${errorText(error)}`);
    }
  }

  const summary = options.dryRun
    ? `Dry run: ${lines.filter((line) => line.startsWith('would')).length} writes planned, nothing sent`
    : `Pushed: ${created} created, ${updated} updated, ${unchanged} unchanged, ${failed} failed`;
  return { code: failed > 0 ? 1 : 0, stdout: [...lines, summary].join('\n') };
}
