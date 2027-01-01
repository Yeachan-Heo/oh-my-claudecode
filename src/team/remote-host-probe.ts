/**
 * The worker_probe operation of the remote host. It checks that this host can run a remote worker for one agent in one
 * repository, and answers with the host identity and the first commit of the leader's list that this repository has.
 * The only file it writes is the host identity, once. It never creates a worker directory, so a refused probe leaves no
 * worker behind.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'fs';
import { isAbsolute, join } from 'path';
import { GRANT_PATTERN, RemoteError, isTrustedWorkspace, remoteRoot } from '../../scripts/lib/remote-runs.mjs';
import { loadConfig } from '../config/loader.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import type { PluginConfig } from '../shared/types.js';
import { resolvePreflightBinaryPath } from './cli-detection.js';
import { resolveLeaderBranch } from './git-worktree.js';
import { resolveCliBinaryPath, type CliAgentType } from './model-contract.js';
import { isKnownProvider } from './providers.js';
import { requireWorkerCeiling } from './remote-host-store.js';
import { loadTeamRoutingState, type TeamRoutingState } from './routing-state.js';
import { localFindings, preflightEnabled, preflightInput, type PreflightFinding } from './start-preflight.js';
import { resolveTeamStartupPlan, type StartTeamV2Config, type TeamStartupPlan } from './runtime-v2.js';

const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HOST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_COMMITS = 500;
const DIR_MODE = 0o700;
/** The team the probe plans for. The request names no team, and the startup plan needs one. */
const PROBE_TEAM = 'remote-probe';

interface WorkerProbeCheck {
  agent: CliAgentType;
  model: string | null;
  effort: string | null;
  role: string | null;
}

interface WorkerProbeRequest {
  grant: string;
  workspace: string;
  commits: string[];
  check: WorkerProbeCheck;
}

export interface WorkerProbeResult {
  event: 'worker_probe';
  /** The worker protocol of this answer. A leader refuses a host that answers another one. */
  protocol: 2;
  omc_version: string;
  host_id: string;
  base: string | null;
  warnings: PreflightFinding[];
}

/** The host facts and the startup inputs the probe reads. Tests pass fakes; the defaults are the real ones. */
export interface WorkerProbeDeps {
  env: NodeJS.ProcessEnv;
  /** Whether a program is on the PATH of this host. */
  hasBinary: (binary: string) => boolean;
  /** The path the agent CLI runs from. Throws when the CLI is missing or cannot be used on this host. */
  resolveBinaryPath: (agentType: CliAgentType) => string;
  /** The plugin config of the workspace. */
  loadPluginConfig: (workspace: string) => PluginConfig;
  /** The routing state of the workspace, or undefined when routing is off. */
  loadRouting: (workspace: string) => Promise<TeamRoutingState | undefined>;
  resolveLeaderBranch: (cwd: string) => string;
}

function realWorkerProbeDeps(env: NodeJS.ProcessEnv = process.env): WorkerProbeDeps {
  return {
    env,
    hasBinary: (binary) => {
      try {
        resolveCliBinaryPath(binary);
        return true;
      } catch {
        return false;
      }
    },
    resolveBinaryPath: (agentType) => resolvePreflightBinaryPath(agentType).path,
    loadPluginConfig: (workspace) => loadConfig(workspace),
    loadRouting: (workspace) => loadTeamRoutingState(workspace, env),
    resolveLeaderBranch,
  };
}

function bad(message: string): RemoteError {
  return new RemoteError('bad_request', message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function requestOf(value: unknown): WorkerProbeRequest {
  if (!isPlainObject(value)) throw bad('the request must be an object');
  const { grant, workspace, commits, check } = value;
  if (typeof grant !== 'string' || !GRANT_PATTERN.test(grant)) throw bad('grant must be a grant name');
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) throw bad('workspace must be an absolute path');
  if (!Array.isArray(commits) || commits.length === 0 || commits.length > MAX_COMMITS) {
    throw bad(`commits must be a list of 1 to ${MAX_COMMITS} commits`);
  }
  if (!commits.every((commit): commit is string => typeof commit === 'string' && COMMIT_PATTERN.test(commit))) {
    throw bad('each commit must be a full lower-case commit hash');
  }
  if (!isPlainObject(check)) throw bad('check must be an object');
  const { agent, model, effort, role } = check;
  if (!isKnownProvider(agent)) throw bad('check.agent must name a known agent');
  if (!isNullableString(model) || !isNullableString(effort) || !isNullableString(role)) {
    throw bad('check.model, check.effort and check.role must be strings or null');
  }
  return { grant, workspace, commits, check: { agent, model, effort, role } };
}

function gitOrNull(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return null;
  }
}

function requireRepoRoot(workspace: string): void {
  const top = gitOrNull(workspace, ['rev-parse', '--show-toplevel']);
  if (top === null || realpathSync(top.trim()) !== realpathSync(workspace)) {
    throw new RemoteError('not_a_git_repository', 'the workspace is not the root of a git repository');
  }
}

/** The startup plan of one worker that runs the check's agent on the workspace, the way the leader's startup plans it. */
async function startupPlanOf(workspace: string, check: WorkerProbeCheck, deps: WorkerProbeDeps): Promise<TeamStartupPlan> {
  const loaded = deps.loadPluginConfig(workspace);
  // The leader already chose the agent, so a role routing in the config must not pick another one.
  const pluginConfig: PluginConfig = { ...loaded, team: { ...loaded.team, roleRouting: undefined } };
  const config: StartTeamV2Config = {
    teamName: PROBE_TEAM,
    workerCount: 1,
    agentTypes: [check.agent],
    tasks: [{ subject: 'Remote worker probe', description: 'Checks that this host can start the worker.' }],
    cwd: workspace,
    workerRoles: [check.role ?? check.agent],
  };
  return resolveTeamStartupPlan(config, {
    pluginConfig,
    env: deps.env,
    resolveBinaryPath: deps.resolveBinaryPath,
    resolveLeaderBranch: deps.resolveLeaderBranch,
    routing: await deps.loadRouting(workspace),
  });
}

/** When OMC_TEAM_PREFLIGHT is 1, the start check of the host: problems refuse the probe, warnings are returned. */
function preflightWarnings(plan: TeamStartupPlan, env: NodeJS.ProcessEnv): PreflightFinding[] {
  if (!preflightEnabled(env)) return [];
  const findings = localFindings({ ...preflightInput(plan), worktrees: true }, { env });
  const problems = findings.filter((finding) => finding.level === 'problem');
  if (problems.length > 0) {
    throw new RemoteError(
      'worker_preflight_failed',
      problems.map((finding) => `${finding.message}\n  fix: ${finding.fix}`).join('\n'),
    );
  }
  return findings.filter((finding) => finding.level === 'warning');
}

/** The first commit of the list that this repository has, or null when none is. One git call answers for all of them. */
function baseOf(workspace: string, commits: string[]): string | null {
  const out = execFileSync('git', ['cat-file', '--batch-check'], {
    cwd: workspace,
    input: `${commits.join('\n')}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  // One line per input, in input order: `<commit> <type> <size>`, or `<commit> missing`.
  const lines = out.split('\n');
  const present = commits.find((_, index) => lines[index]?.split(' ')[1] === 'commit');
  return present ?? null;
}

/**
 * The host identity: a UUID in remote-host-id, created once. The same host answers with the same identity afterwards. The file
 * appears with its full content in one link, so a concurrent probe never reads an empty identity.
 */
function hostIdOf(): string {
  const dir = remoteRoot();
  const path = join(dir, 'remote-host-id');
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const staging = `${path}.${randomUUID()}.tmp`;
  writeFileSync(staging, `${randomUUID()}\n`, { mode: 0o600 });
  try {
    linkSync(staging, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    unlinkSync(staging);
  }
  const stored = readFileSync(path, 'utf8').trim();
  if (!HOST_ID_PATTERN.test(stored)) throw new RemoteError('host_id_invalid', 'remote-host-id does not hold a host id');
  return stored;
}

/**
 * Checks that this host can run a remote worker for the check's agent in the workspace, and answers for it. Refusals are
 * RemoteError with the code the caller sees. The request and the answer are plain JSON values.
 */
export async function workerProbe(request: unknown, deps: WorkerProbeDeps = realWorkerProbeDeps()): Promise<WorkerProbeResult> {
  const { workspace, commits, check } = requestOf(request);
  requireWorkerCeiling();
  const missing = ['git', 'tmux'].filter((binary) => !deps.hasBinary(binary));
  if (missing.length > 0) throw new RemoteError('capability_unsupported', `this host lacks ${missing.join(', ')}`);
  if (!isTrustedWorkspace(workspace)) {
    throw new RemoteError('workspace_not_trusted', 'the workspace is not on the trusted list of this host');
  }
  requireRepoRoot(workspace);
  const plan = await startupPlanOf(workspace, check, deps);
  const warnings = preflightWarnings(plan, deps.env);
  if (plan.missingBinaryReasons.length > 0) {
    throw new RemoteError(
      'agent_unavailable',
      plan.missingBinaryReasons.map(({ agentType, reason }) => `${agentType}: ${reason}`).join('; '),
    );
  }
  const base = baseOf(workspace, commits);
  return {
    event: 'worker_probe',
    protocol: 2,
    omc_version: getRuntimePackageVersion(),
    host_id: hostIdOf(),
    base,
    warnings,
  };
}
