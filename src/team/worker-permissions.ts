/**
 * Permission profiles of team workers, selected by OMC_TEAM_WORKER_PERMISSIONS.
 *
 * `bypass` (the default, and the value when the variable is unset) keeps each provider's own approval-bypass
 * flag, so existing launches are unchanged. `guarded` and `probe` replace that flag with a profile that never
 * waits for a human answer and refuses what the profile does not allow. Only Claude and Codex have profiles;
 * the other providers keep their bypass.
 */
import { resolve } from 'path';
import { loadConfig } from '../config/loader.js';
import { listAgentNames, parseDisallowedTools } from '../agents/utils.js';
import { resolveOmcCliPrefix } from '../utils/omc-cli-rendering.js';
import { CONTRACT_ROLES } from './cli-worker-contract.js';
import type { CliAgentType } from './model-contract.js';

export type WorkerPermissionSwitch = 'bypass' | 'guarded' | 'probe';

export interface WorkerPermissionRequest {
  agentType: CliAgentType;
  role?: string;
  cwd?: string;
  stateRoot?: string;
  outputFile?: string;
  env?: NodeJS.ProcessEnv;
  omcAvailable?: boolean;
}

/** `bypass` keeps the provider's bypass flag. `profile` and `native` drop it and launch with `flags`. */
export interface WorkerPermission {
  mode: 'bypass' | 'profile' | 'native';
  flags: string[];
  reason: string;
}

/**
 * Claude asks for consent in the pane unless denyInsteadOfPrompting is set. The auto mode is not used here: it
 * is only available when the host probe confirms it (the probe is run by the owner), so guarded Claude workers
 * use acceptEdits and the allowed tools.
 */
const DENY_INSTEAD_OF_PROMPTING_SETTINGS = '{"permissions":{"denyInsteadOfPrompting":true}}';

/** The CLI name that `resolveOmcCliPrefix` returns when the `omc` binary is the team API command. */
const OMC_CLI_BINARY = 'omc';

let readOnlyRoles: ReadonlySet<string> | undefined;

/**
 * Roles whose agent definition denies both Write and Edit, counted from the agent files on first use. A role
 * outside this set is not read-only, so it keeps the guarded profile.
 */
export function readOnlyAgentRoles(): ReadonlySet<string> {
  if (!readOnlyRoles) {
    readOnlyRoles = new Set(
      listAgentNames().filter((name) => {
        const denied = parseDisallowedTools(name) ?? [];
        return denied.includes('Write') && denied.includes('Edit');
      }),
    );
  }
  return readOnlyRoles;
}

export function parseWorkerPermissionSwitch(value: string | undefined): WorkerPermissionSwitch {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '' || trimmed === 'bypass') return 'bypass';
  if (trimmed === 'guarded' || trimmed === 'probe') return trimmed;
  throw new Error(`Invalid OMC_TEAM_WORKER_PERMISSIONS value "${trimmed}": use bypass, guarded or probe`);
}

function readWorkerPermissionSwitch(env: NodeJS.ProcessEnv): WorkerPermissionSwitch {
  return parseWorkerPermissionSwitch(env.OMC_TEAM_WORKER_PERMISSIONS);
}

export function resolveWorkerPermission(request: WorkerPermissionRequest): WorkerPermission {
  const env = request.env ?? process.env;
  const switchValue = readWorkerPermissionSwitch(env);
  if (switchValue === 'bypass' || (request.agentType !== 'claude' && request.agentType !== 'codex')) {
    return { mode: 'bypass', flags: [], reason: 'provider bypass (OMC_TEAM_WORKER_PERMISSIONS is unset, bypass, or the provider has no profile)' };
  }
  if (switchValue === 'probe') {
    throw new Error(`OMC_TEAM_WORKER_PERMISSIONS=probe is not implemented for ${request.agentType} workers`);
  }
  return guardedProfile(request, env);
}

function guardedProfile(request: WorkerPermissionRequest, env: NodeJS.ProcessEnv): WorkerPermission {
  const addDir = request.stateRoot ? ['--add-dir', request.stateRoot] : [];
  if (request.agentType === 'codex') {
    return {
      mode: 'profile',
      flags: ['-s', 'workspace-write', '-a', 'never', ...addDir],
      reason: 'guarded codex worker: workspace-write, approval never asked',
    };
  }
  const prefix = resolveOmcCliPrefix({ env, omcAvailable: request.omcAvailable });
  if (request.role !== undefined && readOnlyAgentRoles().has(request.role)) {
    if (prefix === OMC_CLI_BINARY) return readOnlyClaudeProfile(request, addDir);
    // Without omc on the PATH the team API runs through the plugin bridge, which the read profile does not allow.
  }
  const allowed = [`Bash(${prefix} team api:*)`, ...readWorkerAllow(request.cwd)];
  return {
    mode: 'profile',
    flags: [
      '--permission-mode',
      'acceptEdits',
      '--settings',
      DENY_INSTEAD_OF_PROMPTING_SETTINGS,
      ...addDir,
      '--allowedTools',
      ...allowed,
    ],
    reason: 'guarded claude worker: acceptEdits, denied instead of prompted, team api and team.workerAllow tools',
  };
}

function readOnlyClaudeProfile(request: WorkerPermissionRequest, addDir: string[]): WorkerPermission {
  const allowed = ['Read', 'Grep', 'Glob', `Bash(${OMC_CLI_BINARY} team api:*)`];
  // A contract role writes its verdict to one file and may edit that file only.
  if (request.outputFile && (CONTRACT_ROLES as ReadonlySet<string>).has(request.role ?? '')) {
    allowed.push(`Edit(/${resolve(request.outputFile)})`);
  }
  return {
    mode: 'profile',
    flags: ['--permission-mode', 'dontAsk', '--allowedTools', ...allowed, ...addDir],
    reason: 'read profile claude worker: dontAsk, read tools and team api only',
  };
}

function readWorkerAllow(cwd: string | undefined): string[] {
  const configured: unknown[] = loadConfig(cwd).team?.workerAllow ?? [];
  return configured
    .filter((rule): rule is string => typeof rule === 'string')
    .map((rule) => rule.trim())
    .filter((rule) => rule.length > 0);
}
