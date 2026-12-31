/**
 * Pre-start checks for a team: problems the leader can see on its own host before any pane is created.
 *
 * The checks are pure over `PreflightInput`. Host facts (env, platform, uid) come in through `PreflightHost`, so the
 * caller and the tests decide them explicitly instead of reading the account they run under.
 */
import { homedir } from 'os';
import { join } from 'path';
import { getContract, getWorkerEnv, launchSelection, type CliAgentType } from './model-contract.js';
import { resolveExecutionBackend, WORKER_ENV_NAMES, type ExecutionBackend } from './container-launch.js';
import { resolveWorkerPermission } from './worker-permissions.js';
import { cliHomeEnv } from './stage-router.js';
import { workerRoleOf } from './track-record.js';
import { parseEnvPassthrough, workerReceivesEnvName } from './worker-launch-ack.js';
import { WORKER_LAUNCH_ENV_NAME_PATTERN } from './types.js';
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
}

/** Codes an operator may list in OMC_TEAM_PREFLIGHT_SKIP. While the check is on, every other check blocks the start. */
const SKIPPABLE_CODES: readonly string[] = [
  'claude_root_bypass',
  'env_missing',
  'env_not_passed',
  'bin_missing',
  'requires_invalid',
  'project_config_unreadable',
];

/** Variables that tell Claude Code it runs inside a sandbox, where it accepts the bypass flag as root. */
const SANDBOX_VARIABLES = ['IS_SANDBOX', 'CLAUDE_CODE_BUBBLEWRAP'] as const;

/** Levels Claude Code accepts in CLAUDE_CODE_EFFORT_LEVEL. `auto` and `unset` mean that no level is sent. */
const CLAUDE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Settings sources a container worker gets from the host: the project file, and the local one when there is no worktree. */
const CONTAINER_SETTINGS_LABELS = ['settings.project', 'settings.local'];

/** Names a container worker has whatever the leader holds: PATH from its image, the HOME the launch sets, and the team identity. */
const CONTAINER_OWN_ENV_NAMES: readonly string[] = ['PATH', 'HOME', 'OMC_TEAM_IN_CONTAINER', ...WORKER_ENV_NAMES];

const CLAUDE_ROOT_FIX =
  'Start omc team as a regular user, or set OMC_TEAM_WORKER_PERMISSIONS=guarded (calls outside the profile are refused; allow more with team.workerAllow). If your claude command already handles root, set OMC_TEAM_PREFLIGHT_SKIP=claude_root_bypass.';

/**
 * The start check runs only when OMC_TEAM_PREFLIGHT is exactly '1'. Unset, '0', or any other value leaves the start
 * as it was before the check existed.
 */
export function preflightEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_TEAM_PREFLIGHT === '1';
}

export function preflightInput(plan: TeamStartupPlan): PreflightInput {
  return {
    teamName: plan.sanitizedTeamName,
    cwd: plan.leaderCwd,
    worktrees: plan.workspaceMode === 'worktree',
    workers: [...plan.startupAssignments].map(([name, assignment]) => ({
      name,
      agentType: assignment.agentType,
      permissionRole: assignment.permissionRole,
      cliHome: assignment.cliHome,
    })),
    missingBinaries: plan.missingBinaryReasons,
  };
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
  return applySkips(findings, env);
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

function applySkips(findings: PreflightFinding[], env: NodeJS.ProcessEnv): PreflightFinding[] {
  const entries = (env.OMC_TEAM_PREFLIGHT_SKIP ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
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
  if (!container) {
    for (const name of missingBin(requirements.bin, env, platform)) {
      findings.push({ level: 'problem', code: 'bin_missing', message: `${name} is not on PATH.`, fix: 'Install it or add its folder to PATH.' });
    }
  }
  return findings;
}

export async function runTeamStartPreflight(
  input: PreflightInput,
  host: PreflightHost = {},
): Promise<{ findings: PreflightFinding[] }> {
  return { findings: localFindings(input, host) };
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
  return plan.workerNames.map((worker, index): PreflightWorker => {
    const assignment = plan.startupAssignments.get(worker)!;
    const selection = launchSelection(assignment.agentType, assignment.model, assignment.reasoningEffort);
    const variable =
      assignment.agentType === 'claude'
        ? effortLevelVariable(input, input.workers.find((entry) => entry.name === worker)!, host)
        : undefined;
    return {
      name: worker,
      agent_type: assignment.agentType,
      role: workerRoleOf(assignment.role, config.workerRoles?.[index], assignment.agentType),
      model: selection.model,
      ...effortOf(variable, selection.effort),
    };
  });
}

function workerLine(worker: PreflightWorker): string {
  return `  ${worker.name}: ${worker.agent_type} ${worker.role}, model ${worker.model ?? 'default of the CLI'}, effort ${effortText(worker)}`;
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
 * `Team check: N workers, ok`.
 */
export function formatPreflight(
  workerCount: number,
  findings: PreflightFinding[],
  env: NodeJS.ProcessEnv,
  workers: PreflightWorker[] = [],
): string {
  const problems = findings.filter((finding) => finding.level === 'problem');
  const warnings = findings.filter((finding) => finding.level === 'warning');
  const counts = [plural(workerCount, 'worker')];
  if (problems.length > 0) counts.push(plural(problems.length, 'problem'));
  if (warnings.length > 0) counts.push(plural(warnings.length, 'warning'));
  const header = findings.length === 0 ? `Team check: ${plural(workerCount, 'worker')}, ok` : `Team check: ${counts.join(', ')}`;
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
