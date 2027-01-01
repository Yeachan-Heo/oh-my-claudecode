/**
 * The transport a team worker runs over. OMC_TEAM_ACP names the providers whose workers run over an ACP session of the
 * runtime. Unset or 0 keeps every worker in its own screen (native), as before.
 */
import { loadAcpConfig } from '../acp/config.js';
import { ACP_WORKER_PROVIDERS, type AcpWorkerProvider } from './acp-worker.js';
import { isWorkerBinaryAttestEnabled } from './binary-attestation.js';
import { resolveExecutionBackend } from './container-launch.js';
import { isPromptModeAgent, type CliAgentType } from './model-contract.js';
import type { WorkerTransport } from './types.js';
import { parseWorkerPermissionSwitch } from './worker-permissions.js';

function isAcpWorkerProvider(value: string): value is AcpWorkerProvider {
  return (ACP_WORKER_PROVIDERS as readonly string[]).includes(value);
}

/** The providers OMC_TEAM_ACP names. An unknown name throws before a team's panel is created. */
export function parseTeamAcpSwitch(value: string | undefined): ReadonlySet<AcpWorkerProvider> {
  const trimmed = value?.trim() ?? '';
  const providers = new Set<AcpWorkerProvider>();
  if (trimmed === '' || trimmed === '0') return providers;
  for (const entry of trimmed.split(',')) {
    const name = entry.trim();
    const provider = name.toLowerCase();
    if (!isAcpWorkerProvider(provider)) {
      throw new Error(`Invalid OMC_TEAM_ACP value "${name}": use 0 or a comma-separated list of gemini, opencode, codex`);
    }
    providers.add(provider);
  }
  return providers;
}

/** Why this launch cannot run `provider` over ACP, or undefined when it can. */
function acpRefusal(provider: AcpWorkerProvider, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const backend = resolveExecutionBackend(env);
  if (backend !== 'host') return `the ${backend} execution backend runs the worker in a container`;
  if ((env.OMC_SANDBOX_MODE ?? '').trim() !== '') return 'OMC_SANDBOX_MODE is set';
  if (isWorkerBinaryAttestEnabled(env)) return 'OMC_WORKER_BINARY_ATTEST=1 is set';
  if (provider === 'codex' && parseWorkerPermissionSwitch(env.OMC_TEAM_WORKER_PERMISSIONS) !== 'bypass') {
    return 'OMC_TEAM_WORKER_PERMISSIONS selects a Codex permission profile';
  }
  try {
    loadAcpConfig(cwd);
  } catch (error) {
    return `the ACP config cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

/**
 * The transport of a worker of `agentType`. A worker runs over ACP only when OMC_TEAM_ACP names its provider and this launch
 * needs none of what only the worker's own screen provides. A refused ACP worker is native and carries the reason. `cwd` is the
 * leader's directory, where the project's ACP config is read.
 */
export function resolveWorkerTransport(
  agentType: CliAgentType,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { transport: WorkerTransport; reason?: string } {
  const requested = parseTeamAcpSwitch(env.OMC_TEAM_ACP);
  if (!isAcpWorkerProvider(agentType) || !requested.has(agentType)) return { transport: 'native' };
  const reason = acpRefusal(agentType, env, cwd);
  return reason === undefined ? { transport: 'acp' } : { transport: 'native', reason };
}

/** Whether a worker takes its instruction as a prompt flag. An ACP worker receives its task over the session instead. */
export function usesPromptMode(agentType: CliAgentType, transport: WorkerTransport | undefined): boolean {
  return transport !== 'acp' && isPromptModeAgent(agentType);
}
