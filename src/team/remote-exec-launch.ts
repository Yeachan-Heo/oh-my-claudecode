/**
 * The launch of one remote worker's agent on this host: program, arguments, environment and working directory. The leader
 * names the agent, model, effort and role; the host builds everything else from its own spec and start records. The agent
 * runs in the worker home, keeps its team state under that home, and has no path to the leader's state directory.
 */
import { type Dirent, existsSync, readdirSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { OmcPaths } from '../lib/worktree-paths.js';
import { WORKER_NAME_SAFE_PATTERN } from './contracts.js';
import { installExternalPushGuard } from './external-push-guard.js';
import {
  buildValidatedWorkerLaunchDescriptor,
  type CliAgentType,
  getPromptModeArgs,
  getWorkerEnv,
  resolveValidatedBinaryPath,
  type WorkerLaunchConfig,
} from './model-contract.js';
import type { RemoteStart, RemoteWorkerSpec } from './remote-protocol.js';
import { validateTeamName } from './team-name.js';
import { withConversationResume } from './worker-conversation.js';

export interface RemoteAgentLaunch {
  binary: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** True when no conversation could be resumed, so the agent starts a new one. */
  fresh: boolean;
}

/** The host services a launch uses. The defaults are the real ones; a test replaces them. */
export interface RemoteAgentLaunchDeps {
  resolveBinary: (agentType: CliAgentType) => string;
  installPushGuard: typeof installExternalPushGuard;
}

export interface RemoteAgentLaunchInput {
  home: string;
  spec: RemoteWorkerSpec;
  start: RemoteStart;
  env: NodeJS.ProcessEnv;
  deps?: Partial<RemoteAgentLaunchDeps>;
}

export function buildRemoteAgentLaunch(input: RemoteAgentLaunchInput): RemoteAgentLaunch {
  const { home, spec, start, env } = input;
  validateTeamName(spec.team);
  if (!WORKER_NAME_SAFE_PATTERN.test(spec.worker)) {
    throw new Error(`Remote worker name '${spec.worker}' is not a safe worker name`);
  }
  const resolveBinary = input.deps?.resolveBinary ?? resolveValidatedBinaryPath;
  const installPushGuard = input.deps?.installPushGuard ?? installExternalPushGuard;

  const stateRoot = join(home, OmcPaths.STATE, 'team', spec.team);
  const worktree = join(home, 'worktree');
  const binary = resolveBinary(spec.agent);
  const workerEnv = getWorkerEnv(spec.team, spec.worker, spec.agent, env, spec.role ?? undefined);
  // The push guard is for agents whose tool calls bypass the Claude PreToolUse guard. A Claude worker has none here.
  const guardEnv = spec.agent === 'claude'
    ? {}
    : installPushGuard({
      worktree,
      guardDir: join(stateRoot, 'external-push-guard', spec.worker),
      inherited: env,
    });

  const launchEnv: NodeJS.ProcessEnv = {
    ...env,
    ...workerEnv,
    ...guardEnv,
    PATH: [join(home, 'bin'), env.PATH].filter(Boolean).join(delimiter),
    OMC_TEAM_EXECUTION_BACKEND: 'host',
    OMC_TEAM_STATE_ROOT: stateRoot,
    OMC_TEAM_WORKTREE_PATH: worktree,
    OMC_TEAM_WORKER_CWD: worktree,
    OMC_WORKER_LAUNCH_ATTEMPT_ID: start.launch_attempt_id,
    OMC_TEAM_REMOTE_HOME: home,
  };
  delete launchEnv.OMC_STATE_DIR;
  delete launchEnv.OMC_TEAM_LEADER_CWD;

  const config: WorkerLaunchConfig = {
    teamName: spec.team,
    workerName: spec.worker,
    cwd: worktree,
    stateRoot,
    resolvedBinaryPath: binary,
    model: spec.model ?? undefined,
    reasoningEffort: spec.effort ?? undefined,
    role: spec.role ?? undefined,
  };
  const descriptor = buildValidatedWorkerLaunchDescriptor(spec.agent, config, [], launchEnv);

  // Resume goes before the prompt: Codex takes `resume <id>` last among the launch arguments, and the prompt follows it.
  const resumed = resumeArgs(spec.agent, descriptor.args, start.resume_session_id, env, stateRoot, spec.worker);
  // A prompt flag exists only for one-shot agents; an interactive agent gets no prompt argument from here.
  const prompt = spec.initial_prompt?.replaceAll('$OMC_TEAM_STATE_ROOT', stateRoot);
  const promptArgs = prompt ? getPromptModeArgs(spec.agent, prompt) : [];

  return {
    binary: descriptor.binary,
    args: [...(resumed ?? descriptor.args), ...promptArgs],
    env: launchEnv,
    cwd: worktree,
    fresh: resumed === null,
  };
}

/**
 * The arguments that resume the conversation the leader names, or null when the host cannot show that it exists. A Claude
 * conversation needs the provider-session record of this worker to name it with a transcript that exists; a Codex
 * conversation needs exactly one rollout of its id under the host's Codex home.
 */
function resumeArgs(
  agentType: CliAgentType,
  args: readonly string[],
  sessionId: string | undefined,
  env: NodeJS.ProcessEnv,
  stateRoot: string,
  workerName: string,
): string[] | null {
  if (sessionId === undefined) return null;
  const resumed = withConversationResume(agentType, args, sessionId);
  if (resumed === null) return null;
  return conversationOnHost(agentType, sessionId, env, join(stateRoot, 'workers', workerName)) ? resumed : null;
}

function conversationOnHost(agentType: CliAgentType, sessionId: string, env: NodeJS.ProcessEnv, workerDir: string): boolean {
  if (agentType === 'claude') return claudeTranscriptExists(join(workerDir, 'provider-session.json'), sessionId);
  if (agentType === 'codex') {
    const codexHome = env.CODEX_HOME?.trim() || join(homedir(), '.codex');
    return countRollouts(join(codexHome, 'sessions'), `-${sessionId}.jsonl`) === 1;
  }
  return false;
}

function claudeTranscriptExists(recordPath: string, sessionId: string): boolean {
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as {
      provider?: unknown;
      session_id?: unknown;
      transcript_path?: unknown;
    };
    return record.provider === 'claude'
      && record.session_id === sessionId
      && typeof record.transcript_path === 'string'
      && existsSync(record.transcript_path);
  } catch {
    return false;
  }
}

/** Rollout files under dir, recursively, whose name starts with `rollout-` and ends with suffix. Symbolic links are not followed. */
function countRollouts(dir: string, suffix: string): number {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) count += countRollouts(join(dir, entry.name), suffix);
    else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) count += 1;
  }
  return count;
}
