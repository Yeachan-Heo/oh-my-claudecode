/**
 * Pre-start checks for a team: problems the leader can see on its own host before any pane is created.
 *
 * The checks are pure over `PreflightInput`. Host facts (env, platform, uid) come in through `PreflightHost`, so the
 * caller and the tests decide them explicitly instead of reading the account they run under.
 */
import { getContract, type CliAgentType } from './model-contract.js';
import { resolveExecutionBackend } from './container-launch.js';
import { resolveWorkerPermission } from './worker-permissions.js';
import type { CanonicalTeamRole, CliHome } from '../shared/types.js';
import type { TeamStartupPlan } from './runtime-v2.js';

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

/** Codes an operator may list in OMC_TEAM_PREFLIGHT_SKIP. While the check is on, every other check blocks the start. */
const SKIPPABLE_CODES: readonly string[] = ['claude_root_bypass'];

/** Variables that tell Claude Code it runs inside a sandbox, where it accepts the bypass flag as root. */
const SANDBOX_VARIABLES = ['IS_SANDBOX', 'CLAUDE_CODE_BUBBLEWRAP'] as const;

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

  const passed = passthroughNames(env);
  const sandboxSet = SANDBOX_VARIABLES.filter((name) => isSet(env[name]));
  if (sandboxSet.some((name) => passed.includes(name))) return undefined;

  const hint =
    sandboxSet.length === 0
      ? ''
      : `${sandboxSet.join(' and ')} ${sandboxSet.length === 1 ? 'is' : 'are'} set here but workers do not receive ${
          sandboxSet.length === 1 ? 'it' : 'them'
        }: start with OMC_TEAM_WORKER_ENV_PASSTHROUGH=${[...passed, ...sandboxSet].join(',')}.`;
  return {
    level: 'problem',
    code: 'claude_root_bypass',
    message: `${refused.join(', ')}: Claude Code refuses --dangerously-skip-permissions when it runs as root.`,
    fix: [hint, CLAUDE_ROOT_FIX].filter((part) => part.length > 0).join(' '),
  };
}

function passthroughNames(env: NodeJS.ProcessEnv): string[] {
  return (env.OMC_TEAM_WORKER_ENV_PASSTHROUGH ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

function isSet(value: string | undefined): boolean {
  return value !== undefined && value.length > 0;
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

export async function runTeamStartPreflight(
  input: PreflightInput,
  host: PreflightHost = {},
): Promise<{ findings: PreflightFinding[] }> {
  return { findings: localFindings(input, host) };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** Problems first, then warnings. Without findings the check reads `Team check: N workers, ok`. */
export function formatPreflight(workerCount: number, findings: PreflightFinding[], env: NodeJS.ProcessEnv): string {
  if (findings.length === 0) return `Team check: ${plural(workerCount, 'worker')}, ok`;
  const problems = findings.filter((finding) => finding.level === 'problem');
  const warnings = findings.filter((finding) => finding.level === 'warning');
  const counts = [plural(workerCount, 'worker')];
  if (problems.length > 0) counts.push(plural(problems.length, 'problem'));
  if (warnings.length > 0) counts.push(plural(warnings.length, 'warning'));
  const lines = [`Team check: ${counts.join(', ')}`];
  for (const finding of [...problems, ...warnings]) {
    lines.push(`${finding.level}: ${finding.message}`, `  fix: ${finding.fix}`);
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
): void {
  if (!findings.some((finding) => finding.level === 'problem')) return;
  throw new TeamPreflightError(formatPreflight(input.workers.length, findings, env));
}
