/**
 * Permission profiles of team workers, selected by OMC_TEAM_WORKER_PERMISSIONS.
 *
 * `bypass` (the default, and the value when the variable is unset) keeps each provider's own approval-bypass
 * flag, so existing launches are unchanged. `guarded` and `probe` replace that flag with a profile that never
 * waits for a human answer and refuses what the profile does not allow.
 */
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
  const switchValue = readWorkerPermissionSwitch(request.env ?? process.env);
  if (switchValue === 'bypass') {
    return { mode: 'bypass', flags: [], reason: 'OMC_TEAM_WORKER_PERMISSIONS is unset or bypass' };
  }
  throw new Error(`OMC_TEAM_WORKER_PERMISSIONS=${switchValue} is not implemented for ${request.agentType} workers`);
}
