/**
 * The sync of the main list of one session with the Azure DevOps work items of the configured projects. Push sends the tasks of the
 * list to the service; a task that is not linked is created, a linked one is moved to its state when its status changed here since the last sync. Pull brings
 * the work items of a WIQL query into the list; a change on both sides is a conflict that the preference decides.
 */
import {
  ITEMS_MAX,
  listTextOf,
  MAIN,
  readList,
  recordListCall,
  updateRejection,
  type TaskListItem,
} from '../../../scripts/lib/jev-task-list.mjs';
import { AdoClient, AdoError, sameDescription, titleOf, type WorkItemData } from './client.js';
import { type AdoConnection, type LocalStatus, type StateMap, type Resolved } from './config.js';
import { contentKey, linksPath, readLinks, writeLinks, type LinkFile } from './links.js';

export interface SyncResult {
  code: number;
  stdout: string;
}

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const PATH_VALUE = /^[A-Za-z0-9 ._\\/-]+$/;
const STATE_VALUE = /^[A-Za-z0-9 _]+$/;
const ONE_DAY_MS = 86_400_000;

/** A list with a task that has an id (a host task) cannot be replaced by a pull or a reconciliation: the save rewrites the ids away. */
const hasHostTasks = (items: TaskListItem[]): boolean => items.some((item) => item.id !== undefined);

/**
 * The save of a list can store a status other than the one it was given: at most one task is in progress, so the save normalizes the rest.
 * That is the list's own rule, not a change made here. A link that had the status the save was given takes the stored status, so the next
 * push sends nothing for it; a link with another status keeps it, so a local change not yet sent still reaches the service. Only the first
 * task of a text that is not abandoned counts, as in the push, which sends no abandoned task.
 */
function alignLinkStatuses(file: LinkFile, saved: TaskListItem[], sessionId: string, env: NodeJS.ProcessEnv): void {
  const given = new Map<string, string>();
  for (const item of saved) {
    if (item.status === 'abandoned') continue;
    const key = contentKey(item.content);
    if (!given.has(key)) given.set(key, item.status);
  }
  const seen = new Set<string>();
  for (const item of readList(sessionId, MAIN, env)?.items ?? []) {
    if (item.status === 'abandoned') continue;
    const key = contentKey(item.content);
    if (seen.has(key)) continue;
    seen.add(key);
    const link = file.links[key];
    if (link === undefined || link.status !== given.get(key)) continue;
    link.status = item.status as LocalStatus;
  }
}

/**
 * A title the service cut from a longer task text links that task only when the work item's description is the task's own text. The title
 * alone is no proof, so a foreign work item with the same cut title never takes the status of the task. A text that is not cut keeps
 * the link by its title, as before.
 */
const titleLinks = (work: WorkItemData, content: string): boolean =>
  titleOf(content) === work.title && (titleOf(content) === content || sameDescription(work.description, content));

export interface PushOptions {
  dryRun: boolean;
}

export type Preference = 'newer' | 'local' | 'ado';

export interface PullFilters {
  areaPath?: string;
  iterationPath?: string;
  types: string[];
  states: string[];
}

export interface PullOptions {
  dryRun: boolean;
  prefer: Preference;
  filters: PullFilters;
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
 * not its state, it is moved there.
 * Each write is one request, never retried; a link is saved as soon as its work item exists, so a later failure cannot create it twice.
 * A linked task is moved only when its status differs from the status its link keeps (the one it had at the last sync), never because the
 * state of the service differs: a status the list normalized is no change. A task whose text is reworded is another task: links are by
 * the text, so the work item of the old text stays open.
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
        // the status the initial state stands for; the state write below stores the task's own status
        file.links[key] = { id: work.id, rev: work.rev, status: 'pending', state: initial };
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
      if (link.status === item.status) {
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

// WIQL escapes only the apostrophe (doubled); a backslash is an ordinary path separator in area and iteration paths.
const escapeWiql = (value: string): string => value.replace(/'/g, "''");
const quoteList = (values: string[]): string => values.map((value) => `'${escapeWiql(value)}'`).join(', ');

/**
 * The organization, the projects and the filters of a pull as one key: an incremental pull is only made with the query of the sync that set
 * last_sync, so a change of any of them reads the whole query.
 */
const filtersKey = (baseUrl: string, projects: string[], filters: PullFilters): string =>
  JSON.stringify([baseUrl, projects, filters.areaPath ?? null, filters.iterationPath ?? null, filters.types, filters.states]);

/** The WIQL query of a pull: the projects, the filters, and from `since` (a UTC day) on when it is given. */
export function buildWiql(projects: string[], since: string | null, filters: PullFilters): string {
  const clauses = [
    projects.length === 1 ? `[System.TeamProject] = '${escapeWiql(projects[0])}'` : `[System.TeamProject] IN (${quoteList(projects)})`,
    '[System.IsDeleted] = false',
  ];
  if (since !== null) clauses.push(`[System.ChangedDate] >= '${since}'`);
  if (filters.areaPath !== undefined) clauses.push(`[System.AreaPath] UNDER '${escapeWiql(filters.areaPath)}'`);
  if (filters.iterationPath !== undefined) clauses.push(`[System.IterationPath] UNDER '${escapeWiql(filters.iterationPath)}'`);
  if (filters.types.length > 0) clauses.push(`[System.WorkItemType] IN (${quoteList(filters.types)})`);
  if (filters.states.length > 0) clauses.push(`[System.State] IN (${quoteList(filters.states)})`);
  return `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(' AND ')} ORDER BY [System.ChangedDate] ASC`;
}

/** The filter flags as the query takes them; a value with a character outside the allowed set is a reason to refuse. */
export function parseFilters(flags: {
  areaPath?: string;
  iterationPath?: string;
  types?: string;
  states?: string;
}): Resolved<PullFilters> {
  const list = (value: string | undefined): string[] => (value ?? '').split(',').map((part) => part.trim()).filter((part) => part !== '');
  const types = list(flags.types);
  const states = list(flags.states);
  const paths = [flags.areaPath, flags.iterationPath].filter((value): value is string => value !== undefined);
  for (const value of [...paths, ...types]) {
    if (!PATH_VALUE.test(value)) return { ok: false, reason: `invalid filter value: ${value}` };
  }
  for (const value of states) {
    if (!STATE_VALUE.test(value)) return { ok: false, reason: `invalid state filter: ${value}` };
  }
  return { ok: true, value: { areaPath: flags.areaPath, iterationPath: flags.iterationPath, types, states } };
}

/**
 * Brings the work items of the query into the main list. A new work item becomes a task of the list and is linked; a work item whose title is
 * the cut of the text of one task of the list, and whose description is that text, is linked to that task instead. A linked task that
 * changed only on the service takes the status of its state; one that changed only here waits for the next push. A change on both sides
 * is a conflict: with `prefer` 'ado' the service wins, with 'local' this list wins, with 'newer' the later change wins (the list's time
 * of its last call against the service's ChangedDate). A linked task whose text the list no longer has is not brought back.
 * The list is saved in one call of the user, so the agent is told of the change once.
 */
export async function pullList(
  connection: AdoConnection,
  projects: string[],
  sessionId: string,
  env: NodeJS.ProcessEnv,
  options: PullOptions,
): Promise<SyncResult> {
  if (hasHostTasks(readList(sessionId, MAIN, env)?.items ?? [])) {
    return { code: 1, stdout: 'Not applied: the main list holds host tasks (with an id), and a pull would replace the list' };
  }
  const path = linksPath(sessionId, env);
  const read = readLinks(path);
  if (!read.ok) return { code: 1, stdout: read.reason };
  const file: LinkFile = read.value;
  const filterKey = filtersKey(connection.baseUrl, projects, options.filters);
  // A pull with other filters than the last sync reads the whole query. With the same filters it reads from the UTC day of the last
  // sync less one day: the margin covers a time zone the service may compare dates in, and a repeated item sends nothing.
  const lastDay = file.last_sync === undefined || file.last_sync_filters !== filterKey ? NaN : Date.parse(file.last_sync);
  const since = Number.isNaN(lastDay) ? null : new Date(lastDay - ONE_DAY_MS).toISOString().slice(0, 10);

  const client = new AdoClient(connection);
  const project = projects[0];
  const ids = await client.wiql(project, buildWiql(projects, since, options.filters));
  const works = await client.workItems(project, ids);

  // The list is read once the service has answered, so an edit made while the pull waited is the list the pull works on.
  const record = readList(sessionId, MAIN, env);
  const items: TaskListItem[] = record?.items ?? [];
  if (hasHostTasks(items)) {
    return { code: 1, stdout: 'Not applied: the main list holds host tasks (with an id), and a pull would replace the list' };
  }

  const next: TaskListItem[] = items.map((item) => ({ ...item }));
  const indexByKey = new Map<string, number>();
  next.forEach((item, index) => {
    const key = contentKey(item.content);
    if (!indexByKey.has(key)) indexByKey.set(key, index);
  });
  const keyById = new Map<number, string>();
  for (const [key, link] of Object.entries(file.links)) keyById.set(link.id, key);

  const verb = (done: string, planned: string): string => (options.dryRun ? planned : done);
  const localUpdated = record?.updated ?? '';
  const adoWins = (changed: string): boolean =>
    options.prefer === 'ado' || (options.prefer === 'newer' && Date.parse(changed) > Date.parse(localUpdated));
  const lines: string[] = [];
  let added = 0;
  let updated = 0;
  let conflicts = 0;

  for (const work of works) {
    const status = statusOfState(work.state, connection.stateMap);
    const key = keyById.get(work.id);
    if (key === undefined) {
      // the text the list keeps for the title: the link is keyed by it, so the push finds the task the list saves, and creates no second one
      const text = listTextOf(work.title);
      if (text === '') {
        lines.push(`skipped #${work.id}: no title`);
        continue;
      }
      let textKey = contentKey(text);
      if (file.links[textKey] !== undefined) {
        lines.push(`skipped #${work.id}: "${work.title}" is linked to another work item`);
        continue;
      }
      let at = indexByKey.get(textKey);
      if (at === undefined) {
        // a longer text is created with its title cut (titleOf): the task of the list with this title and this description is the one the work item was made from
        const sameTitle = [...indexByKey.values()].filter((index) => titleLinks(work, next[index].content));
        if (sameTitle.length > 1) {
          lines.push(`skipped #${work.id}: "${work.title}" matches ${sameTitle.length} tasks of the list, so it is linked to none`);
          continue;
        }
        if (sameTitle.length === 1) {
          textKey = contentKey(next[sameTitle[0]].content);
          if (file.links[textKey] !== undefined) {
            lines.push(`skipped #${work.id}: "${work.title}" is linked to another work item`);
            continue;
          }
          at = sameTitle[0];
        }
      }
      const linked = { id: work.id, rev: work.rev, status, state: work.state };
      if (at === undefined) {
        next.push({ content: text, status });
        indexByKey.set(textKey, next.length - 1);
        file.links[textKey] = linked;
        lines.push(`${verb('added', 'would add')} #${work.id} "${work.title}" as ${status}`);
        added += 1;
        continue;
      }
      const local = next[at];
      if (local.status === status) {
        file.links[textKey] = linked;
        lines.push(`${verb('linked', 'would link')} #${work.id} "${work.title}" to the task of the same text, as ${status}`);
        updated += 1;
        continue;
      }
      conflicts += 1;
      if (adoWins(work.changed)) {
        local.status = status;
        file.links[textKey] = linked;
        updated += 1;
        lines.push(`conflict #${work.id} "${work.title}": took the service state ${work.state}`);
      } else {
        // the local status is kept and differs from the status of the service, so the next push sends it
        file.links[textKey] = linked;
        lines.push(`conflict #${work.id} "${work.title}": kept the local status ${local.status}`);
      }
      continue;
    }
    const at = indexByKey.get(key);
    if (at === undefined) continue;
    const link = file.links[key];
    const local = next[at];
    // a change of the service is a change of its state: a comment or an assignment moves the revision only, and keeps the local change
    if (work.state.toLowerCase() === link.state.toLowerCase()) {
      file.links[key] = { ...link, rev: work.rev };
      continue;
    }
    const localChanged = local.status !== link.status;
    if (!localChanged || local.status === status) {
      if (local.status !== status) {
        local.status = status;
        lines.push(`${verb('updated', 'would update')} #${work.id} "${work.title}" to ${status}`);
        updated += 1;
      }
      file.links[key] = { id: work.id, rev: work.rev, status, state: work.state };
      continue;
    }
    conflicts += 1;
    if (adoWins(work.changed)) {
      local.status = status;
      file.links[key] = { id: work.id, rev: work.rev, status, state: work.state };
      lines.push(`conflict #${work.id} "${work.title}": took the service state ${work.state}`);
    } else {
      // the link keeps the status it had, so the local change stays a change for the next push
      file.links[key] = { id: work.id, rev: work.rev, status: link.status, state: work.state };
      lines.push(`conflict #${work.id} "${work.title}": kept the local status ${local.status}`);
    }
  }

  if (JSON.stringify(next) !== JSON.stringify(items)) {
    if (next.length > ITEMS_MAX) {
      return {
        code: 1,
        stdout: `Not applied: the list would have ${next.length} tasks (at most ${ITEMS_MAX}); narrow the pull with --states, --types, --area-path or --iteration-path`,
      };
    }
    const reason = updateRejection(items, { items: next });
    if (reason !== null) return { code: 1, stdout: `Not applied: ${reason}` };
    // An edit that landed after the read above is not overwritten: the list is read again just before it is saved.
    if (readList(sessionId, MAIN, env)?.updated !== record?.updated) {
      return { code: 1, stdout: 'Not applied: the list changed while the pull ran; run the pull again' };
    }
    if (!options.dryRun && !recordListCall({ session_id: sessionId, tool_name: LIST_TOOL, tool_input: { items: next }, edited_by: 'user' }, env)) {
      return { code: 1, stdout: 'Not applied: the list could not be saved' };
    }
  }
  if (!options.dryRun) {
    alignLinkStatuses(file, next, sessionId, env);
    file.last_sync = new Date().toISOString();
    file.last_sync_filters = filterKey;
    writeLinks(path, file);
  }
  const summary = `${options.dryRun ? 'Dry run: ' : ''}Pulled: ${works.length} work items, ${added} added, ${updated} updated, ${conflicts} conflicts`;
  return { code: 0, stdout: [...lines, summary].join('\n') };
}

/**
 * One sync's turn of the reconciliation scan: every linked work item is read. A 404 drops the link and makes the task abandoned only when
 * the token can list the project: the service also answers 404 to a token without access, so an unconfirmed 404 is a warning and the
 * link stays. One the token cannot read (403) is reported and kept. The scan runs when `force` is set or when the syncs since the last
 * scan reach the interval (the counter is kept in the link file). A dry run neither counts nor scans.
 */
export async function reconcileLinks(
  connection: AdoConnection,
  project: string,
  sessionId: string,
  env: NodeJS.ProcessEnv,
  options: { dryRun: boolean; force: boolean },
): Promise<SyncResult> {
  if (options.dryRun) return { code: 0, stdout: '' };
  const path = linksPath(sessionId, env);
  const read = readLinks(path);
  if (!read.ok) return { code: 1, stdout: read.reason };
  const file: LinkFile = read.value;
  const count = file.syncs_since_reconcile + 1;
  if (!options.force && count < connection.reconcileInterval) {
    file.syncs_since_reconcile = count;
    writeLinks(path, file);
    return { code: 0, stdout: '' };
  }

  const client = new AdoClient(connection);
  const lines: string[] = [];
  const gone = new Set<string>();
  let scanned = 0;
  let unreadable = 0;
  let unconfirmed = 0;
  let failed = 0;
  // Asked once, on the first 404: a failed or refused listing counts as no access.
  let projectReadable: boolean | null = null;
  const canReadProject = async (): Promise<boolean> => {
    if (projectReadable === null) {
      try {
        projectReadable = (await client.projects()).includes(project);
      } catch {
        projectReadable = false;
      }
    }
    return projectReadable;
  };
  for (const [key, link] of Object.entries(file.links)) {
    try {
      await client.workItem(project, link.id);
      scanned += 1;
    } catch (error) {
      if (error instanceof AdoError && error.status === 404) {
        if (await canReadProject()) {
          delete file.links[key];
          gone.add(key);
          lines.push(`deleted #${link.id}: the service has no such work item, so its task is abandoned`);
        } else {
          unconfirmed += 1;
          lines.push(`warning #${link.id}: the service answered 404 and the access to project ${project} is not confirmed, so the link and the task are kept`);
        }
      } else if (error instanceof AdoError && error.status === 403) {
        unreadable += 1;
        lines.push(`unreadable #${link.id}: the service refused to return it`);
      } else {
        failed += 1;
        lines.push(`error #${link.id}: ${errorText(error)}`);
      }
    }
  }
  file.syncs_since_reconcile = 0;

  if (gone.size > 0) {
    const items: TaskListItem[] = readList(sessionId, MAIN, env)?.items ?? [];
    // Saving the list rewrites every item without its id: a host task would lose its id, so the scan stops here and the links stay.
    if (hasHostTasks(items)) {
      return { code: 1, stdout: 'Not applied: the main list holds host tasks (with an id), and a reconciliation would replace the list' };
    }
    const next: TaskListItem[] = items.map((item) => (gone.has(contentKey(item.content)) ? { ...item, status: 'abandoned' as const } : { ...item }));
    const reason = updateRejection(items, { items: next });
    if (reason !== null) return { code: 1, stdout: `Not applied: ${reason}` };
    // the list is saved before the links: a link dropped while its task is still open would create that work item a second time
    if (!recordListCall({ session_id: sessionId, tool_name: LIST_TOOL, tool_input: { items: next }, edited_by: 'user' }, env)) {
      return { code: 1, stdout: 'Not applied: the list could not be saved' };
    }
    alignLinkStatuses(file, next, sessionId, env);
  }
  writeLinks(path, file);
  const summary = `Reconciled ${scanned} linked work items: ${gone.size} deleted, ${unreadable} unreadable, ${unconfirmed} not confirmed`;
  return { code: failed > 0 ? 1 : 0, stdout: [...lines, summary].join('\n') };
}

export interface SyncOptions extends PullOptions {
  pushOnly: boolean;
  pullOnly: boolean;
  reconcile: boolean;
}

/**
 * `omc tasks ado sync`: pull, then the reconciliation turn, then push. A pull that is refused stops the sync, so no push runs on a list
 * the pull could not save. With --pull-only or --push-only one side runs, and no reconciliation turn runs.
 */
export async function syncMain(
  connection: AdoConnection,
  projects: string[],
  sessionId: string,
  env: NodeJS.ProcessEnv,
  options: SyncOptions,
): Promise<SyncResult> {
  const parts: string[] = [];
  let code = 0;
  if (!options.pushOnly) {
    const pulled = await pullList(connection, projects, sessionId, env, options);
    parts.push(pulled.stdout);
    if (pulled.code !== 0) return { code: pulled.code, stdout: parts.join('\n') };
  }
  // A one-sided sync runs no scan: the scan reads every link, which only the two-sided sync asks for.
  if (!options.pullOnly && !options.pushOnly) {
    const reconciled = await reconcileLinks(connection, projects[0], sessionId, env, { dryRun: options.dryRun, force: options.reconcile });
    if (reconciled.stdout !== '') parts.push(reconciled.stdout);
    if (reconciled.code !== 0) return { code: reconciled.code, stdout: parts.join('\n') };
  }
  if (!options.pullOnly) {
    const pushed = await pushList(connection, projects[0], sessionId, env, { dryRun: options.dryRun });
    parts.push(pushed.stdout);
    code = pushed.code;
  }
  return { code, stdout: parts.join('\n') };
}
