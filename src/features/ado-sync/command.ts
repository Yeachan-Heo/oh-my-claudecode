/**
 * `omc tasks ado status|projects|push|pull|sync`: the main list of a session synced with Azure DevOps work items. Opt-in: nothing runs
 * unless OMC_TASK_ADO is 1, and a sync of the list needs OMC_TASK_LIST=1, as every list command does.
 */
import { AdoClient } from './client.js';
import { type AdoConnection, resolveConnection, resolveProjects } from './config.js';
import { parseFilters, pullList, pushList, syncMain, type Preference, type PullFilters } from './sync.js';

const PREFERENCES = ['newer', 'local', 'ado'];

export interface AdoResult {
  code: number;
  stdout: string;
}

export interface AdoFlags {
  dryRun?: boolean;
  pullOnly?: boolean;
  pushOnly?: boolean;
  reconcile?: boolean;
  /** The conflict rules named by --prefer-ado, --prefer-local and --prefer-newer; at most one. */
  prefer?: string[];
  areaPath?: string;
  iterationPath?: string;
  /** Comma-separated lists, as the flags take them. */
  types?: string;
  states?: string;
}

export interface AdoCommandInput {
  env: NodeJS.ProcessEnv;
  flags: AdoFlags;
  /** The agent named with --agent; the sync works on the main list only. */
  agent?: string;
  /** The session the command works on, or the refusal to print when there is none. */
  session: () => string | AdoResult;
}

const USAGE = 'Usage: omc tasks ado status|projects|pull|push|sync [--dry-run] [--pull-only|--push-only] [--reconcile] '
  + '[--prefer-ado|--prefer-local|--prefer-newer] [--area-path <path>] [--iteration-path <path>] [--types <list>] [--states <list>]';
const OFF = 'ADO sync is off: OMC_TASK_ADO is not 1';

function adoSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_TASK_ADO === '1';
}

export async function adoCommand(words: string[], input: AdoCommandInput): Promise<AdoResult> {
  if (!adoSwitchOn(input.env)) return { code: 1, stdout: OFF };
  if ((input.flags.prefer ?? []).length > 1) return { code: 1, stdout: 'Only one of --prefer-ado, --prefer-local, --prefer-newer' };
  const [action] = words;
  if (action === 'status') return status(input.env);
  if (action === 'projects') return listProjects(input.env);
  if (action === 'push') return push(input);
  if (action === 'pull') return pull(input);
  if (action === 'sync') return sync(input);
  return { code: 1, stdout: USAGE };
}

function status(env: NodeJS.ProcessEnv): AdoResult {
  const connection = resolveConnection(env);
  if (!connection.ok) return { code: 1, stdout: connection.reason };
  const projects = resolveProjects(env);
  if (!projects.ok) return { code: 1, stdout: projects.reason };
  return {
    code: 0,
    stdout: [
      `URL: ${connection.value.baseUrl}`,
      `Projects: ${projects.value.join(', ')}`,
      'PAT: set',
      `Reconcile every ${connection.value.reconcileInterval} syncs`,
    ].join('\n'),
  };
}

async function listProjects(env: NodeJS.ProcessEnv): Promise<AdoResult> {
  const connection = resolveConnection(env);
  if (!connection.ok) return { code: 1, stdout: connection.reason };
  try {
    const names = await new AdoClient(connection.value).projects();
    return { code: 0, stdout: names.length > 0 ? names.join('\n') : '(no projects)' };
  } catch (error) {
    return { code: 1, stdout: `Not listed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

interface SyncPreconditions {
  connection: AdoConnection;
  projects: string[];
  session: string;
}

/** The checks every sync shares: the main list only, the list switch, the connection, the project and the session. */
function syncPreconditions(input: AdoCommandInput): SyncPreconditions | AdoResult {
  if (input.agent !== undefined) return { code: 1, stdout: 'Only the main list can be synced' };
  if (input.env.OMC_TASK_LIST !== '1') return { code: 1, stdout: 'Not synced: OMC_TASK_LIST is not 1' };
  const connection = resolveConnection(input.env);
  if (!connection.ok) return { code: 1, stdout: connection.reason };
  const projects = resolveProjects(input.env);
  if (!projects.ok) return { code: 1, stdout: projects.reason };
  const session = input.session();
  if (typeof session !== 'string') return session;
  return { connection: connection.value, projects: projects.value, session };
}

async function push(input: AdoCommandInput): Promise<AdoResult> {
  const { flags } = input;
  if (flags.pullOnly || flags.reconcile || flags.areaPath || flags.iterationPath || flags.types || flags.states || (flags.prefer ?? []).length > 0) {
    return { code: 1, stdout: 'Not applied: --pull-only, --reconcile, --prefer-* and the filters do not apply to push' };
  }
  const pre = syncPreconditions(input);
  if ('code' in pre) return pre;
  return pushList(pre.connection, pre.projects[0], pre.session, input.env, { dryRun: flags.dryRun === true });
}

/** The preference and the filters of a pull, read from the flags; a refusal is the result of the command. */
function pullOptions(flags: AdoFlags): { prefer: Preference; filters: PullFilters } | AdoResult {
  const preference = flags.prefer?.[0] ?? 'newer';
  if (!PREFERENCES.includes(preference)) return { code: 1, stdout: USAGE };
  const filters = parseFilters(flags);
  if (!filters.ok) return { code: 1, stdout: `Not applied: ${filters.reason}` };
  return { prefer: preference as Preference, filters: filters.value };
}

async function sync(input: AdoCommandInput): Promise<AdoResult> {
  const { flags } = input;
  if (flags.pullOnly && flags.pushOnly) return { code: 1, stdout: 'Not applied: --pull-only and --push-only cannot be given together' };
  if ((flags.pullOnly || flags.pushOnly) && flags.reconcile) {
    return { code: 1, stdout: 'Not applied: --reconcile does not apply with --pull-only or --push-only' };
  }
  const options = pullOptions(flags);
  if ('code' in options) return options;
  const pre = syncPreconditions(input);
  if ('code' in pre) return pre;
  try {
    return await syncMain(pre.connection, pre.projects, pre.session, input.env, {
      dryRun: flags.dryRun === true,
      pullOnly: flags.pullOnly === true,
      pushOnly: flags.pushOnly === true,
      reconcile: flags.reconcile === true,
      ...options,
    });
  } catch (error) {
    return { code: 1, stdout: `Not synced: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function pull(input: AdoCommandInput): Promise<AdoResult> {
  const { flags } = input;
  if (flags.pushOnly || flags.reconcile) {
    return { code: 1, stdout: 'Not applied: --push-only and --reconcile do not apply to pull' };
  }
  const options = pullOptions(flags);
  if ('code' in options) return options;
  const pre = syncPreconditions(input);
  if ('code' in pre) return pre;
  try {
    return await pullList(pre.connection, pre.projects, pre.session, input.env, { dryRun: flags.dryRun === true, ...options });
  } catch (error) {
    return { code: 1, stdout: `Not pulled: ${error instanceof Error ? error.message : String(error)}` };
  }
}
