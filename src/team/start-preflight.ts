/**
 * Pre-start checks for a team: problems the leader can see on its own host before any pane is created.
 *
 * The checks are pure over `PreflightInput`. Host facts (env, platform, uid) come in through `PreflightHost`, so the
 * caller and the tests decide them explicitly instead of reading the account they run under.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../config/models.js';
import { codexModelListed, type CodexModelDiscovery } from '../lib/codex-model-discovery.js';
import { readCodexAccount } from './codex-account-check.js';
import { getContract, getWorkerEnv, launchSelection, type CliAgentType } from './model-contract.js';
import { resolveExecutionBackend, WORKER_ENV_NAMES, type ExecutionBackend } from './container-launch.js';
import { codexWorkerHome, resolveWorkerPermission } from './worker-permissions.js';
import { cliHomeEnv } from './stage-router.js';
import { workerRoleOf } from './track-record.js';
import { parseEnvPassthrough, workerReceivesEnvName } from './worker-launch-ack.js';
import { resolveWorkerTransport } from './worker-transport.js';
import { WORKER_LAUNCH_ENV_NAME_PATTERN, type WorkerTransport } from './types.js';
import { agentCliUpdateCheckEnabled } from '../features/agent-cli-updates/check.js';
import { AGENT_CLI_UPDATING_LINES, agentCliUpdateRunning } from '../features/agent-cli-updates/install.js';
import { readAgentCliUpdateState, type AgentCliUpdateState } from '../features/agent-cli-updates/state.js';
import { updatesLine } from '../hud/elements/update-hint.js';
import { collectEvidence, type SettingsSource } from '../policy/evidence.js';
import { readProjectRequirements } from '../../scripts/lib/project-requirements.mjs';
import { missingBin } from '../../scripts/lib/requirement-names.mjs';
import type { CanonicalTeamRole, CliHome } from '../shared/types.js';
import type { StartTeamV2Config, TeamStartupPlan } from './runtime-v2.js';

export interface PreflightFinding {
  level: 'problem' | 'warning';
  code: string;
  message: string;
  fix: string;
}

export interface PreflightInputWorker {
  name: string;
  agentType: CliAgentType;
  permissionRole?: CanonicalTeamRole;
  cliHome?: CliHome;
  /** The model and effort the worker's assignment asks for, before the transport decides what reaches its CLI. */
  model?: string;
  reasoningEffort?: string;
}

export interface PreflightInput {
  teamName: string;
  cwd: string;
  worktrees: boolean;
  workers: PreflightInputWorker[];
  missingBinaries: Array<{ agentType: CliAgentType; reason: string }>;
}

export interface PreflightHost {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  uid?: number;
  /** Whether an agent CLI update holds its lock; read from the lock when absent. */
  agentCliUpdating?: boolean;
  /** The agent CLI versions the check recorded; read from the state file when absent. Only read when OMC_AGENT_CLI_UPDATE_CHECK is 1. */
  agentCliState?: AgentCliUpdateState;
}

/** A worker as its launch passes it to its CLI. The start check prints one line per worker. */
export interface PreflightWorker {
  name: string;
  agent_type: string;
  role: string;
  /** Null when the CLI's own default applies. */
  model: string | null;
  /** Null when the CLI's own default applies, when CLAUDE_CODE_EFFORT_LEVEL holds a value that is not printed, or when the value's reach is unknown. */
  effort: string | null;
  /** 'unknown' when OMC_TEAM_EXECUTION_BACKEND is invalid: the start refuses that, so the check cannot tell what the worker gets. */
  effort_source: 'role' | 'CLAUDE_CODE_EFFORT_LEVEL' | 'unknown' | null;
  /** The remote host the worker runs on. Absent for a local worker. */
  host?: string;
}

/** Warnings from the Codex account. They never block the start. */
const CODEX_CODES: readonly string[] = ['codex_model_not_listed', 'codex_limit_low'];

/** Codes an operator may list in OMC_TEAM_PREFLIGHT_SKIP. While the check is on, every other check blocks the start. */
const SKIPPABLE_CODES: readonly string[] = [
  'claude_root_bypass',
  'env_missing',
  'env_not_passed',
  'bin_missing',
  'requires_invalid',
  'project_config_unreadable',
  'agent_cli_updating',
  'agent_cli_outdated',
  'push_unavailable',
  'push_refused_by_guard',
  ...CODEX_CODES,
];

/** A usage window at or above this share of its limit is reported. */
const CODEX_LIMIT_WARN_PERCENT = 90;

/** The most model names a warning lists. */
const CODEX_LISTED_MODELS_SHOWN = 10;

/** Variables that tell Claude Code it runs inside a sandbox, where it accepts the bypass flag as root. */
const SANDBOX_VARIABLES = ['IS_SANDBOX', 'CLAUDE_CODE_BUBBLEWRAP'] as const;

/** Levels Claude Code accepts in CLAUDE_CODE_EFFORT_LEVEL. `auto` and `unset` mean that no level is sent. */
const CLAUDE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Settings sources a container worker gets from the host: the project file, and the local one when there is no worktree. */
const CONTAINER_SETTINGS_LABELS = ['settings.project', 'settings.local'];

/** Names a container worker has whatever the leader holds: PATH from its image, the HOME the launch sets, and the team identity. */
const CONTAINER_OWN_ENV_NAMES: readonly string[] = ['PATH', 'HOME', 'OMC_TEAM_IN_CONTAINER', ...WORKER_ENV_NAMES];

/** The longest the start waits for the push check; git and gh share this one deadline. */
const PUSH_CHECK_TIMEOUT_MS = 5000;

/** The prefix every line of the push check carries. It is not part of a finding's message. */
const PUSH_CHECK_PREFIX = 'Push check: ';

/** The advice for a push check line that has no second sentence, such as a missing reply. */
const PUSH_RECHECK_FIX = 'Run omc doctor push to check it again.';

const PUSH_GUARD_FIX =
  'Push from the leader session at the end, or start the team with OMC_TEAM_PR_FLOW=1 so that each worker opens its own pull request.';

const CLAUDE_ROOT_FIX =
  'Start omc team as a regular user, or set OMC_TEAM_WORKER_PERMISSIONS=guarded (calls outside the profile are refused; allow more with team.workerAllow). If your claude command already handles root, set OMC_TEAM_PREFLIGHT_SKIP=claude_root_bypass.';

/**
 * The start check runs only when OMC_TEAM_PREFLIGHT is exactly '1'. Unset, '0', or any other value leaves the start
 * as it was before the check existed.
 */
export function preflightEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_TEAM_PREFLIGHT === '1';
}

/** The workers of the plan that run on this host. A remote worker is left out: its checks run on its own host. */
export function preflightInput(plan: TeamStartupPlan): PreflightInput {
  const remote = remoteHostNames(plan);
  return {
    teamName: plan.sanitizedTeamName,
    cwd: plan.leaderCwd,
    worktrees: plan.workspaceMode === 'worktree',
    workers: [...plan.startupAssignments]
      .filter(([name]) => !remote.has(name))
      .map(([name, assignment]) => ({
        name,
        agentType: assignment.agentType,
        permissionRole: assignment.permissionRole,
        cliHome: assignment.cliHome,
        model: assignment.model,
        reasoningEffort: assignment.reasoningEffort,
      })),
    missingBinaries: plan.missingBinaryReasons,
  };
}

/** The host of each remote worker of the plan, by worker name. A local worker has no entry. */
function remoteHostNames(plan: TeamStartupPlan): Map<string, string> {
  const hosts = new Map<string, string>();
  plan.workerNames.forEach((worker, index) => {
    const remote = plan.workerHosts?.[index];
    if (remote !== undefined) hosts.set(worker, remote.name);
  });
  return hosts;
}

/**
 * Findings of the checks that run on this host. Codes listed in OMC_TEAM_PREFLIGHT_SKIP are removed.
 * Callers run this only when preflightEnabled is true.
 */
export function localFindings(input: PreflightInput, host: PreflightHost = {}): PreflightFinding[] {
  const env = host.env ?? process.env;
  const platform = host.platform ?? process.platform;
  const uid = host.uid ?? process.getuid?.();
  const findings: PreflightFinding[] = input.missingBinaries.map(
    ({ agentType, reason }): PreflightFinding => ({
      level: 'problem',
      code: 'cli_missing',
      message: `${agentType}: ${reason}`,
      fix: getContract(agentType).installInstructions,
    }),
  );
  const rootBypass = claudeRootBypassFinding(input, env, platform, uid);
  if (rootBypass) findings.push(rootBypass);
  findings.push(...requirementFindings(input, host));
  findings.push(...acpEffortFindings(input, env));
  findings.push(...agentCliOutdatedFindings(input, env, host));
  if (host.agentCliUpdating ?? agentCliUpdateRunning()) {
    findings.push({
      level: 'warning',
      code: 'agent_cli_updating',
      message: AGENT_CLI_UPDATING_LINES[0],
      fix: AGENT_CLI_UPDATING_LINES[1],
    });
  }
  return applySkips(findings, env);
}

/**
 * Warning for an agent of this team that is behind its latest version, as the agent CLI check recorded it. Read only: nothing
 * is queried, and nothing is read while OMC_AGENT_CLI_UPDATE_CHECK is not 1.
 */
function agentCliOutdatedFindings(input: PreflightInput, env: NodeJS.ProcessEnv, host: PreflightHost): PreflightFinding[] {
  if (!agentCliUpdateCheckEnabled(env)) return [];
  const state = host.agentCliState ?? readAgentCliUpdateState();
  const teamAgents = new Set<string>(input.workers.map((worker) => worker.agentType));
  const agents = Object.fromEntries(Object.entries(state.agents).filter(([agent]) => teamAgents.has(agent)));
  const line = updatesLine({ ...state, agents });
  if (line === null) return [];
  return [{ level: 'warning', code: 'agent_cli_outdated', message: line, fix: 'Run omc update --agents.' }];
}

function claudeRootBypassFinding(
  input: PreflightInput,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  uid: number | undefined,
): PreflightFinding | undefined {
  if (platform === 'win32' || uid !== 0 || resolveExecutionBackend(env) !== 'host') return undefined;
  const refused = input.workers
    .filter(
      (worker) =>
        worker.agentType === 'claude' &&
        resolveWorkerPermission({
          agentType: 'claude',
          role: worker.permissionRole,
          workerName: worker.name,
          cwd: input.cwd,
          cliHome: worker.cliHome,
          env,
        }).mode === 'bypass',
    )
    .map((worker) => worker.name);
  if (refused.length === 0) return undefined;

  const passed = parseEnvPassthrough(env.OMC_TEAM_WORKER_ENV_PASSTHROUGH);
  const sandboxSet = SANDBOX_VARIABLES.filter((name) => isSet(env[name]));
  if (sandboxSet.some((name) => passed.includes(name))) return undefined;

  const hint =
    sandboxSet.length === 0
      ? ''
      : `${sandboxSet.join(' and ')} ${sandboxSet.length === 1 ? 'is' : 'are'} set here but workers do not receive ${
          sandboxSet.length === 1 ? 'it' : 'them'
        }: start with OMC_TEAM_WORKER_ENV_PASSTHROUGH=${[...adviceNames(passed), ...sandboxSet].join(',')}.`;
  return {
    level: 'problem',
    code: 'claude_root_bypass',
    message: `${refused.join(', ')}: Claude Code refuses --dangerously-skip-permissions when it runs as root.`,
    fix: [hint, CLAUDE_ROOT_FIX].filter((part) => part.length > 0).join(' '),
  };
}

function isSet(value: string | undefined): boolean {
  return value !== undefined && value.length > 0;
}

/** The backend a launch uses, or undefined when OMC_TEAM_EXECUTION_BACKEND is invalid. The start refuses that value; a check reports what it cannot know. */
function backendOf(env: NodeJS.ProcessEnv): ExecutionBackend | undefined {
  try {
    return resolveExecutionBackend(env);
  } catch {
    return undefined;
  }
}

/** The entries of an OMC_TEAM_*_ENV list that are variable names. An entry written as NAME=value is left out of the advice. */
function adviceNames(names: string[]): string[] {
  return names.filter((name) => WORKER_LAUNCH_ENV_NAME_PATTERN.test(name));
}

/** The entries of OMC_TEAM_PREFLIGHT_SKIP, trimmed, without the empty ones. */
function skipEntries(env: NodeJS.ProcessEnv): string[] {
  return (env.OMC_TEAM_PREFLIGHT_SKIP ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * The model and effort a worker's launch passes to its CLI, by its transport. An ACP launch names no model for the built-in Codex
 * default, as acpLaunchModel in model-contract does, and carries the effort only on a model name.
 */
function passedByTransport(
  agentType: CliAgentType,
  model: string | undefined,
  effort: string | undefined,
  transport: WorkerTransport,
): { model: string | undefined; effort: string | undefined } {
  if (transport !== 'acp') return { model, effort };
  const acpModel = agentType === 'codex' && model === BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel ? undefined : model;
  return { model: acpModel, effort: acpModel === undefined ? undefined : effort };
}

/**
 * The transport a worker's launch uses. An invalid OMC_TEAM_ACP throws at the start, which refuses it; a check reports the native
 * launch and does not throw.
 */
function transportOf(agentType: CliAgentType, env: NodeJS.ProcessEnv, cwd: string): WorkerTransport {
  try {
    return resolveWorkerTransport(agentType, env, cwd).transport;
  } catch {
    return 'native';
  }
}

/**
 * Warnings for the efforts an ACP launch drops: the role asks for an effort the contract passes, but the worker has no model name to
 * carry it. The worker still starts, on the agent's own model.
 */
function acpEffortFindings(input: PreflightInput, env: NodeJS.ProcessEnv): PreflightFinding[] {
  return input.workers.flatMap((worker): PreflightFinding[] => {
    if (worker.reasoningEffort === undefined) return [];
    if (launchSelection(worker.agentType, worker.model, worker.reasoningEffort).effort === null) return [];
    const transport = transportOf(worker.agentType, env, input.cwd);
    if (passedByTransport(worker.agentType, worker.model, worker.reasoningEffort, transport).effort !== undefined) return [];
    return [
      {
        level: 'warning',
        code: 'acp_effort_not_passed',
        message: `${worker.name}: the ${worker.agentType} ACP launch passes no effort (${worker.reasoningEffort}) without a model name to carry it.`,
        fix: `Name a model other than the built-in default for this worker, or leave ${worker.agentType} out of OMC_TEAM_ACP to pass the effort.`,
      },
    ];
  });
}

function applySkips(findings: PreflightFinding[], env: NodeJS.ProcessEnv): PreflightFinding[] {
  const entries = skipEntries(env);
  const skipped = new Set(entries.filter((entry) => SKIPPABLE_CODES.includes(entry)));
  const unknown: PreflightFinding[] = [];
  entries.forEach((entry, index) => {
    if (SKIPPABLE_CODES.includes(entry)) return;
    unknown.push({
      level: 'warning',
      code: 'preflight_skip_unknown',
      message: `Entry ${index + 1} of OMC_TEAM_PREFLIGHT_SKIP is not a check that can be skipped.`,
      fix: `Use one of: ${SKIPPABLE_CODES.join(', ')}.`,
    });
  });
  return [...findings.filter((finding) => !skipped.has(finding.code)), ...unknown];
}

/**
 * The variables the `env` block of the Claude settings that a worker reads gives it, by name only. Null when a settings file
 * cannot be read, so what the worker gets is not known. Sources follow collectEvidence's order; the first non-empty value wins.
 */
function claudeSettingsEnv(input: PreflightInput, worker: PreflightInputWorker, host: PreflightHost): Map<string, string> | null {
  const env = host.env ?? process.env;
  const container = resolveExecutionBackend(env) !== 'host';
  const claudeConfigDir =
    worker.cliHome?.variable === 'CLAUDE_CONFIG_DIR' ? worker.cliHome.dir : claudeConfigDirOf(env, host.platform ?? process.platform);
  let sources: SettingsSource[];
  try {
    sources = collectEvidence({ cwd: input.cwd, claudeConfigDir }).settings;
  } catch {
    return null;
  }
  const values = new Map<string, string>();
  for (const source of sources) {
    if (source.label === 'settings.local' && input.worktrees) continue;
    if (container && !CONTAINER_SETTINGS_LABELS.includes(source.label)) continue;
    const block = source.data.env;
    if (block === null || typeof block !== 'object' || Array.isArray(block)) continue;
    for (const [name, value] of Object.entries(block)) {
      if (typeof value === 'string' && value.length > 0 && !values.has(name)) values.set(name, value);
    }
  }
  return values;
}

/**
 * The Claude config dir the leader names in CLAUDE_CONFIG_DIR, with a leading ~ expanded to the home of the account the worker
 * runs under, as getClaudeConfigDir does. Undefined when the variable is unset or empty.
 */
function claudeConfigDirOf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  if (!configured) return undefined;
  if (configured !== '~' && !configured.startsWith('~/') && !configured.startsWith('~\\')) return configured;
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
  return configured === '~' ? home : join(home, configured.slice(2));
}

/**
 * Findings of the requires section of .claude/omc.jsonc: the variables and programs the project declares. Only names are
 * reported, never values. A worker that may get a variable only through Claude settings it could not read makes the finding
 * a warning, not a problem, when no other worker is known to lack it.
 */
function requirementFindings(input: PreflightInput, host: PreflightHost): PreflightFinding[] {
  const requirements = readProjectRequirements(input.cwd);
  if (requirements.state === 'unreadable') {
    return [{
      level: 'warning',
      code: 'project_config_unreadable',
      message: `${requirements.path} is not a valid JSON object, so its requires list was not checked.`,
      fix: 'Correct the file.',
    }];
  }
  if (requirements.state === 'invalid') {
    return [{
      level: 'problem',
      code: 'requires_invalid',
      message: `${requirements.path}: ${requirements.problems.join('; ')}.`,
      fix: 'Correct the requires section.',
    }];
  }
  if (requirements.state !== 'ok') return [];

  const env = host.env ?? process.env;
  const platform = host.platform ?? process.platform;
  const container = resolveExecutionBackend(env) !== 'host';
  // A container worker gets the names of OMC_TEAM_CONTAINER_ENV from the leader, and the names its image and the launch set.
  // A host worker gets the baseline, its identity and OMC_TEAM_WORKER_ENV_PASSTHROUGH from the leader, and its own provider
  // environment whether or not the leader sets the variable.
  const listVar = container ? 'OMC_TEAM_CONTAINER_ENV' : 'OMC_TEAM_WORKER_ENV_PASSTHROUGH';
  const current = parseEnvPassthrough(env[listVar]);
  const sameName = (a: string, b: string): boolean => (platform === 'win32' ? a.toUpperCase() === b.toUpperCase() : a === b);
  const views = requirements.env.length === 0 ? [] : input.workers.map((worker) => ({
    name: worker.name,
    providerEnv: container
      ? {}
      : { ...getWorkerEnv(input.teamName, worker.name, worker.agentType, env, worker.permissionRole), ...cliHomeEnv(worker.cliHome) },
    settings: worker.agentType === 'claude' ? claudeSettingsEnv(input, worker, host) : undefined,
  }));

  const gaps = requirements.env.flatMap((name) => {
    const leaderHas = isSet(env[name]);
    // Reaches the workers from the leader only when the leader sets it.
    const fromLeader =
      leaderHas &&
      (container
        ? current.some((listed) => sameName(listed, name))
        : workerReceivesEnvName(name, {}, env, platform) || (platform === 'win32' && sameName(name, 'SystemRoot')));
    const ownEnv = container && CONTAINER_OWN_ENV_NAMES.some((own) => sameName(own, name));
    const sure: string[] = [];
    const unsure: string[] = [];
    for (const view of views) {
      const fromProvider = Object.keys(view.providerEnv).some((key) => sameName(key, name));
      if (ownEnv || fromLeader || fromProvider || view.settings?.has(name)) continue;
      if (view.settings === null) unsure.push(view.name);
      else sure.push(view.name);
    }
    return sure.length + unsure.length > 0 ? [{ name, leaderHas, sure, unsure }] : [];
  });

  // One list to paste: the names already in the variable, then every name that is missing.
  const list = [...new Set([...adviceNames(current), ...gaps.map((gap) => gap.name)])].join(',');
  const findings: PreflightFinding[] = [];
  for (const gap of gaps) {
    const certain = gap.sure.length > 0;
    const level = certain ? 'problem' : 'warning';
    const suffix = certain ? '' : ' Claude settings could not be read, so this is not certain.';
    if (!gap.leaderHas) {
      findings.push({
        level,
        code: 'env_missing',
        message: `${gap.name} is not set.${suffix}`,
        fix: current.includes(gap.name)
          ? 'Set it in the shell that starts omc team.'
          : `Set it in the shell that starts omc team, with ${listVar}=${list}.`,
      });
    } else {
      const who = certain ? gap.sure : gap.unsure;
      findings.push({
        level,
        code: 'env_not_passed',
        message: `${gap.name} is set here, but these workers do not receive it: ${who.join(', ')}.${suffix}`,
        fix: `Start with ${listVar}=${list}.`,
      });
    }
  }
  // A team whose workers all run on remote hosts runs no program on this host; those hosts check their own programs.
  if (!container && input.workers.length > 0) {
    for (const name of missingBin(requirements.bin, env, platform)) {
      findings.push({ level: 'problem', code: 'bin_missing', message: `${name} is not on PATH.`, fix: 'Install it or add its folder to PATH.' });
    }
  }
  return findings;
}

/**
 * What the Codex account question needs from the launch: the workers as their launch passes them, and the binaries the start resolved.
 * What the push check needs: the leader's folder, whether the run opens pull requests, and whether the goal needs a push.
 */
export interface PreflightExtra {
  selections?: PreflightWorker[];
  binaries?: ReadonlyMap<CliAgentType, string>;
  push?: { cwd: string; prFlow: boolean; needed: boolean };
}

export async function runTeamStartPreflight(
  input: PreflightInput,
  host: PreflightHost = {},
  extra: PreflightExtra = {},
): Promise<{ findings: PreflightFinding[] }> {
  const findings = localFindings(input, host);
  const [codex, push] = await Promise.all([
    codexAccountFindings(input, host, extra, findings),
    pushFindings(input, host, extra, findings),
  ]);
  return { findings: [...findings, ...codex, ...push] };
}

/**
 * Warnings from the push check: whether the branch can be pushed and a pull request opened, and whether git refuses the pushes of
 * the workers. Asked only when OMC_PUSH_CHECK is 1, when the goal needs a push, and when the local checks found no problem. Nothing is
 * pushed: checkPush dry-runs the push. A warning never blocks the start.
 */
async function pushFindings(
  input: PreflightInput,
  host: PreflightHost,
  extra: PreflightExtra,
  findings: PreflightFinding[],
): Promise<PreflightFinding[]> {
  const env = host.env ?? process.env;
  const push = extra.push;
  if (push === undefined || !push.needed || env.OMC_PUSH_CHECK !== '1') return [];
  if (findings.some((finding) => finding.level === 'problem')) return [];

  const skipped = skipEntries(env);
  const unavailable: PreflightFinding[] = [];
  if (!skipped.includes('push_unavailable')) {
    // Loaded only when the check runs, so a start that asks no push question never loads it.
    const { checkPush, pushCheckWarnings } = await import('../../scripts/lib/push-check.mjs');
    const check = await checkPush({ cwd: push.cwd, pr: true, env, timeoutMs: PUSH_CHECK_TIMEOUT_MS });
    unavailable.push(...pushCheckWarnings(check).map(pushUnavailableFinding));
  }
  // git refuses the pushes of these workers through its pre-push hook, whatever the push check answers.
  const refused = input.workers.filter((worker) => worker.agentType !== 'claude').map((worker) => worker.name);
  const guard: PreflightFinding[] =
    !push.prFlow && refused.length > 0 && backendOf(env) === 'host'
      ? [
          {
            level: 'warning',
            code: 'push_refused_by_guard',
            message: `${refused.join(', ')}: git refuses git push from these workers.`,
            fix: PUSH_GUARD_FIX,
          },
        ]
      : [];
  return [...unavailable, ...guard].filter((finding) => !skipped.includes(finding.code));
}

/** A push check line as a finding: its first sentence, without the prefix, is the message, and the rest is the fix. */
function pushUnavailableFinding(line: string): PreflightFinding {
  const text = line.replace(PUSH_CHECK_PREFIX, '');
  const end = text.indexOf('. ');
  return {
    level: 'warning',
    code: 'push_unavailable',
    message: end === -1 ? text : text.slice(0, end + 1),
    fix: end === -1 ? PUSH_RECHECK_FIX : text.slice(end + 2),
  };
}

/**
 * Warnings from the Codex account that the Codex workers use: the model a worker names and the usage windows of the account.
 * Asked only when OMC_CODEX_DISCOVERY is 1, on a host backend, when the local checks found no problem, and when the start
 * resolved a Codex binary. Nothing is asked when both codes are skipped. Each Codex home is asked once, and the homes in parallel.
 */
async function codexAccountFindings(
  input: PreflightInput,
  host: PreflightHost,
  extra: PreflightExtra,
  findings: PreflightFinding[],
): Promise<PreflightFinding[]> {
  const env = host.env ?? process.env;
  const binary = extra.binaries?.get('codex');
  const skipped = skipEntries(env);
  if (CODEX_CODES.every((code) => skipped.includes(code))) return [];
  if (env.OMC_CODEX_DISCOVERY !== '1' || extra.selections === undefined || binary === undefined) return [];
  if (backendOf(env) !== 'host' || findings.some((finding) => finding.level === 'problem')) return [];

  const perHome = await Promise.all(
    codexHomeGroups(input, env, extra.selections).map(async (group) =>
      codexGroupFindings(group, await readCodexAccount({ binary, home: group.home, env: group.env })),
    ),
  );
  return perHome.flat().filter((finding) => !skipped.includes(finding.code));
}

interface CodexHomeGroup {
  home: string;
  env: NodeJS.ProcessEnv;
  /** Each Codex worker of this home, with the model its launch passes; null when none is passed. */
  workers: Array<{ name: string; model: string | null }>;
}

/** The Codex workers grouped by the Codex home their account uses, the same directory the worker permission check reads. */
function codexHomeGroups(input: PreflightInput, env: NodeJS.ProcessEnv, selections: PreflightWorker[]): CodexHomeGroup[] {
  const groups = new Map<string, CodexHomeGroup>();
  for (const selection of selections) {
    // A remote worker's account is on its host, so the leader does not ask for it.
    if (selection.agent_type !== 'codex' || selection.host !== undefined) continue;
    const cliHome = input.workers.find((worker) => worker.name === selection.name)?.cliHome;
    const home = codexWorkerHome(env, cliHome);
    if ('unknown' in home) continue;
    const dir = home.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
    const group = groups.get(dir) ?? { home: dir, env: home.env, workers: [] };
    group.workers.push({ name: selection.name, model: selection.model });
    groups.set(dir, group);
  }
  return [...groups.values()];
}

function codexGroupFindings(group: CodexHomeGroup, answer: CodexModelDiscovery): PreflightFinding[] {
  const findings: PreflightFinding[] = [];
  const modelWorkers = new Map<string, string[]>();
  for (const worker of group.workers) {
    if (worker.model === null || codexModelListed(answer, worker.model) !== false) continue;
    modelWorkers.set(worker.model, [...(modelWorkers.get(worker.model) ?? []), worker.name]);
  }
  for (const [model, names] of modelWorkers) {
    findings.push({
      level: 'warning',
      code: 'codex_model_not_listed',
      message: `${names.join(', ')}: codex does not list the model ${model}.`,
      fix: `Listed models: ${listedModelsText(answer)}. Change it in team.roleRouting or externalModels.defaults.codexModel.`,
    });
  }
  const names = group.workers.map((worker) => worker.name).join(', ');
  for (const limit of answer.rateLimits ?? []) {
    if (limit.usedPercent < CODEX_LIMIT_WARN_PERCENT) continue;
    // A window whose reset time has passed is no longer in force.
    if (limit.resetsAt !== null && limit.resetsAt * 1000 <= Date.now()) continue;
    const state = limit.usedPercent >= 100 ? 'is used up' : `is ${limit.usedPercent}% used`;
    const reset = limit.resetsAt === null ? '' : ` and resets at ${localStamp(limit.resetsAt)}`;
    findings.push({
      level: 'warning',
      code: 'codex_limit_low',
      message: `${names}: the codex ${windowName(limit.minutes)} limit ${state}${reset}.`,
      fix: 'Wait for the reset or give these tasks to another agent.',
    });
  }
  return findings;
}

function listedModelsText(answer: CodexModelDiscovery): string {
  if (answer.models.length === 0) return 'none';
  const shown = answer.models.slice(0, CODEX_LISTED_MODELS_SHOWN).map((entry) => entry.id);
  const more = answer.models.length - shown.length;
  return [shown.join(', '), ...(more > 0 ? [`and ${more} more`] : [])].join(', ');
}

function windowName(minutes: number | null): string {
  if (minutes === 300) return '5 hour';
  if (minutes === 10080) return 'weekly';
  return 'usage';
}

/** A Unix time in seconds as local `YYYY-MM-DD HH:MM`. */
function localStamp(seconds: number): string {
  const date = new Date(seconds * 1000);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The variable's level for a Claude worker: the Claude settings first, then the leader's environment when the worker gets it there.
 * Undefined when neither sets it; null when the backend is invalid, so the level the worker gets is not known.
 * Values from the settings are read here and never printed.
 */
function effortLevelVariable(input: PreflightInput, worker: PreflightInputWorker, host: PreflightHost): string | undefined | null {
  const env = host.env ?? process.env;
  const backend = backendOf(env);
  if (backend === undefined) return null;
  const fromSettings = claudeSettingsEnv(input, worker, host)?.get('CLAUDE_CODE_EFFORT_LEVEL');
  if (fromSettings !== undefined) return fromSettings;
  // A host worker gets the leader's value; a container worker gets it only when OMC_TEAM_CONTAINER_ENV names it.
  if (backend !== 'host' && !parseEnvPassthrough(env.OMC_TEAM_CONTAINER_ENV).includes('CLAUDE_CODE_EFFORT_LEVEL')) return undefined;
  const value = env.CLAUDE_CODE_EFFORT_LEVEL;
  return isSet(value) ? value : undefined;
}

/**
 * The effort a worker launches with. A null variable means its level is not known (invalid backend). A value that is not a level gives
 * a null effort, so the value is never printed.
 */
function effortOf(variable: string | undefined | null, roleEffort: string | null): Pick<PreflightWorker, 'effort' | 'effort_source'> {
  if (variable === null) return { effort: null, effort_source: 'unknown' };
  if (variable === undefined) return { effort: roleEffort, effort_source: roleEffort === null ? null : 'role' };
  if (CLAUDE_EFFORT_LEVELS.includes(variable)) return { effort: variable, effort_source: 'CLAUDE_CODE_EFFORT_LEVEL' };
  if (variable === 'auto' || variable === 'unset') return { effort: 'auto', effort_source: 'CLAUDE_CODE_EFFORT_LEVEL' };
  return { effort: null, effort_source: 'CLAUDE_CODE_EFFORT_LEVEL' };
}

/**
 * The role, model and effort each worker of the plan launches with. Pass the result as the `workers` argument of formatPreflight or
 * assertNoPreflightProblems. Callers without a plan, such as a wake-up, leave that argument out and print no worker lines.
 */
export function preflightWorkers(config: StartTeamV2Config, plan: TeamStartupPlan, host: PreflightHost = {}): PreflightWorker[] {
  const input = preflightInput(plan);
  const env = host.env ?? process.env;
  const remote = remoteHostNames(plan);
  return plan.workerNames.map((worker, index): PreflightWorker => {
    const assignment = plan.startupAssignments.get(worker)!;
    const workerHost = remote.get(worker);
    // The leader's transport setting does not reach another host: a remote worker starts natively there.
    const transport = workerHost === undefined ? transportOf(assignment.agentType, env, input.cwd) : 'native';
    const passed = passedByTransport(assignment.agentType, assignment.model, assignment.reasoningEffort, transport);
    const selection = launchSelection(assignment.agentType, passed.model, passed.effort);
    // A remote worker's effort comes from its role only: the leader's level and Claude settings do not reach its host.
    const variable =
      assignment.agentType === 'claude' && workerHost === undefined
        ? effortLevelVariable(input, input.workers.find((entry) => entry.name === worker)!, host)
        : undefined;
    return {
      name: worker,
      agent_type: assignment.agentType,
      role: workerRoleOf(assignment.role, config.workerRoles?.[index], assignment.agentType),
      model: selection.model,
      ...effortOf(variable, selection.effort),
      ...(workerHost === undefined ? {} : { host: workerHost }),
    };
  });
}

function workerLine(worker: PreflightWorker): string {
  const where = worker.host === undefined ? '' : ` @${worker.host}`;
  return `  ${worker.name}: ${worker.agent_type} ${worker.role}${where}, model ${worker.model ?? 'default of the CLI'}, effort ${effortText(worker)}`;
}

function effortText(worker: PreflightWorker): string {
  if (worker.effort_source === 'unknown') return 'unknown, because OMC_TEAM_EXECUTION_BACKEND is invalid';
  if (worker.effort_source !== 'CLAUDE_CODE_EFFORT_LEVEL') return worker.effort ?? 'default of the CLI';
  if (worker.effort === null) return 'unknown value in CLAUDE_CODE_EFFORT_LEVEL';
  if (worker.effort === 'auto') return 'API default (CLAUDE_CODE_EFFORT_LEVEL)';
  return `${worker.effort} (CLAUDE_CODE_EFFORT_LEVEL)`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * Header, one line per worker when `workers` is given, then problems and warnings. Without findings the header reads
 * `Team check: N workers, ok`. N is the length of `workers` when it is given, because that list holds the remote workers
 * too, which the local input leaves out. Without it, N is `workerCount`.
 */
export function formatPreflight(
  workerCount: number,
  findings: PreflightFinding[],
  env: NodeJS.ProcessEnv,
  workers: PreflightWorker[] = [],
): string {
  const total = workers.length > 0 ? workers.length : workerCount;
  const problems = findings.filter((finding) => finding.level === 'problem');
  const warnings = findings.filter((finding) => finding.level === 'warning');
  const counts = [plural(total, 'worker')];
  if (problems.length > 0) counts.push(plural(problems.length, 'problem'));
  if (warnings.length > 0) counts.push(plural(warnings.length, 'warning'));
  const header = findings.length === 0 ? `Team check: ${plural(total, 'worker')}, ok` : `Team check: ${counts.join(', ')}`;
  const lines = [header, ...workers.map(workerLine)];
  for (const finding of [...problems, ...warnings]) {
    lines.push(`${finding.level}: ${finding.message}`, `  fix: ${finding.fix}`);
  }
  const requiresCodes = ['env_missing', 'env_not_passed', 'bin_missing'].filter((code) => findings.some((finding) => finding.code === code));
  if (requiresCodes.length > 0) {
    lines.push(`The list is the requires section of .claude/omc.jsonc. To skip one check, set OMC_TEAM_PREFLIGHT_SKIP to its code: ${requiresCodes.join(', ')}.`);
  }
  if (warnings.length > 0 && env.CLAUDECODE === '1') lines.push('Tell the user about these warnings.');
  return lines.join('\n');
}

export class TeamPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamPreflightError';
  }
}

/** Throws when any finding is a problem; the message is the whole formatted check. Warnings alone do not throw. */
export function assertNoPreflightProblems(
  input: PreflightInput,
  findings: PreflightFinding[],
  env: NodeJS.ProcessEnv,
  workers: PreflightWorker[] = [],
): void {
  if (!findings.some((finding) => finding.level === 'problem')) return;
  throw new TeamPreflightError(formatPreflight(input.workers.length, findings, env, workers));
}
