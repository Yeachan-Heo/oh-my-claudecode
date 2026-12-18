/**
 * `omc tasks ado status|projects|pull|push|sync`: the task list of a session synced with Azure DevOps work items. Opt-in: nothing
 * runs unless OMC_TASK_ADO is 1 (and the list itself needs OMC_TASK_LIST=1, as every list command does).
 */
import { AdoClient } from './client.js';
import { resolveConnection, resolveProjects } from './config.js';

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
  cwd: string;
  env: NodeJS.ProcessEnv;
  flags: AdoFlags;
}

const USAGE = 'Usage: omc tasks ado status|projects|pull|push|sync [--dry-run] [--pull-only|--push-only] [--reconcile] '
  + '[--prefer-ado|--prefer-local|--prefer-newer] [--area-path <path>] [--iteration-path <path>] [--types <list>] [--states <list>]';
const OFF = 'ADO sync is off: OMC_TASK_ADO is not 1';

export async function adoCommand(words: string[], input: AdoCommandInput): Promise<AdoResult> {
  if (input.env.OMC_TASK_ADO !== '1') return { code: 1, stdout: OFF };
  const [action] = words;
  if (action === 'status') return status(input.env);
  if (action === 'projects') return listProjects(input.env);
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
