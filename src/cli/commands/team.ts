/**
 * omc team CLI subcommand
 *
 * Full team lifecycle for `omc team`:
 *   omc team [N:agent-type] "task"          Start team (spawns tmux worker panes)
 *   omc team status <team-name>             Monitor team status
 *   omc team shutdown <team-name> [--force] Shutdown team
 *   omc team release <team-name> <worker> [--force] Release one worker
 *   omc team api <operation> --input '...'  Worker CLI API
 */

import {
  TEAM_API_OPERATIONS,
  resolveTeamApiOperation,
  executeTeamApiOperation,
  type TeamApiEnvelope,
  type TeamApiOperation,
} from '../../team/api-interop.js';
import { teamApiNextStep } from '../../team/api-next-step.js';
import { TASK_ID_SAFE_PATTERN } from '../../team/contracts.js';
import { inferDelegationPlanForTeamTask } from '../../team/delegation-evidence.js';
import type { MailboxRedriveResult } from '../../team/mailbox-redrive.js';
import type { CliAgentType } from '../../team/model-contract.js';
import type { CodexHooksResult } from '../../team/provider-hooks.js';
import type { TeamStartupPlan } from '../../team/runtime-v2.js';
import type { PreflightExtra, PreflightFinding, PreflightWorker } from '../../team/start-preflight.js';
import type { WakeReport, WakeReportWorker, WakeWorkerOutcome } from '../../team/team-wake.js';
import type { TeamWaitQuestion, TeamWaitResult } from '../../team/team-wait.js';
import type { WorkerReadEntry, WorkerReadResult } from '../../team/worker-read.js';
import { isValidTeamInstanceId, type TeamConfig, type TeamTaskDelegationPlan, type WorkerInfo } from '../../team/types.js';
import { loadConfig } from '../../config/loader.js';
import { isKnownProvider, listKnownProviders } from '../../team/providers.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { isatty } from 'node:tty';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { quoteShellArg, tmuxExec } from '../tmux-utils.js';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { formatOmcTeamApiCommand } from '../../utils/omc-cli-rendering.js';
import { createSwallowedErrorLogger } from '../../lib/swallowed-error.js';
import { canonicalTeamOmcRoot, canonicalTeamStateRoot, teamOmcRoot, teamStateRoot } from '../../team/state-paths.js';
import { replanStateAnchor } from '../../features/replan-hints/config.js';
import { terminalText } from '../../lib/terminal-text.js';
import { safeRealpath } from '../../lib/safe-realpath.js';
import type { LocalTeam } from '../../team/local-teams.js';
import type { ScaleDownKeptWorktree, ScaleError } from '../../team/scaling.js';
import { retryTeamTask } from '../../team/task-retry.js';
import { teamCommandErrorText, type TeamCommandErrorContext } from '../../team/team-command-errors.js';
import type { TeamClosedBy, TeamHistoryRecord } from '../../team/team-history.js';
import type { TakeoverTeamResult } from '../../team/team-takeover.js';
import { resolveHostBashSessionId } from '../../lib/session-id.js';
import { sanitizeTeamName } from '../../team/team-name.js';

const HELP_TOKENS = new Set(['--help', '-h', 'help']);
const RESERVED_TEAM_SUBCOMMANDS = new Set(['resume', 'logs', 'attach']);
// Every word teamCommand takes as a subcommand; a start that would take one of them for a task is refused.
const TEAM_SUBCOMMANDS = new Set([
  'api', 'list', 'ls', 'show', 'read', 'status', 'wait', 'sleep', 'wake', 'wake-run', 'takeover', 'shutdown', 'release', 'retry', 'hooks',
  'remote-exec',
  ...RESERVED_TEAM_SUBCOMMANDS,
]);
// Start flags that take a value, so the word after one is not a subcommand.
const TEAM_START_VALUE_FLAGS = new Set(['--task', '--repos']);
const CLOSED_LIST_LIMIT = 10;
const MIN_WORKER_COUNT = 1;
const MAX_WORKER_COUNT = 20;
const DEFAULT_TEAM_CLI_AGENT_TYPE: CliAgentType = 'claude';

// Each hint names the team. The login comes first and does not touch the team's tasks; the shutdown after it removes them.
const PROVIDER_ERROR_HINTS: Record<string, (team: string) => string> = {
  grok_not_signed_in: (team) =>
    'The grok CLI is not signed in for the worker shell. Run `grok login` (or set XAI_API_KEY in your login shell). '
    + `Then run omc team shutdown ${team} --force, which stops every worker of this start and removes the team's tasks. Then run omc team.`,
  grok_model_unavailable: () =>
    'The grok CLI rejected the worker model. List valid ids with `grok models`, then fix the grok model '
    + '(team.roleRouting, externalModels.defaults.grokModel, OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL, or OMC_GROK_DEFAULT_MODEL).',
};

function printProviderErrorHints(team: string, codes: Array<string | undefined>): void {
  for (const code of new Set(codes)) {
    const hint = code ? PROVIDER_ERROR_HINTS[code] : undefined;
    if (hint) console.error(hint(team));
  }
}

const TEAM_HELP = `
Usage: omc team [N:agent-type[:role]] [--new-window] [--auto-merge] [--no-decompose] [--dry-run] [--repos <dir,dir>] "<task description>"
       omc team [N:agent-type[:role]] --task "<task description>"
       omc team status <team-name>
       omc team read <team-name> <worker> [--cursor <value>] [--limit <1-200>] [--json]
       omc team wait <team-name> [--timeout <minutes>] [--silence <minutes>] [--json]
       omc team sleep <team-name> [--json]
       omc team wake <team-name> [--wait <seconds>] [--report] [--json]
       omc team takeover <team-name> [--confirm <id>] [--json]
       omc team shutdown <team-name> [--force]
       omc team release <team-name> <worker> [--force]
       omc team retry <team-name> <task-id> [--worker <name>] [--model <id>] [--effort <level>] [--override "<reason>"]
       omc team list|ls [--all] [--json]
       omc team show <team-name|instance-id> [--json]
       omc team hooks status [--codex-home <dir>]
       omc team hooks install codex [--codex-home <dir>] [--yes]
       omc team hooks install cursor [--yes]
       omc team hooks remove codex [--codex-home <dir>]
       omc team hooks remove cursor
       omc team api <operation> [--input <json>] [--json]
       omc team api --help

Examples:
  omc team 3:claude "fix failing tests"
  omc team --task "review auth flow"
  omc team 2:codex:architect "design auth system"
  omc team 1:gemini:executor "implement feature"
  omc team 1:codex,1:gemini "compare approaches"
  omc team 1:claude,1:codex@build "fix the login tests"
  omc team 1:cursor:executor "apply the implementation"
  omc team 1:antigravity:executor "apply the implementation"
  omc team 1:openhands:executor "apply the implementation"
  omc team 2:codex "review auth flow" --new-window
  omc team status fix-failing-tests
  omc team list
  omc team show fix-failing-tests
  omc team shutdown fix-failing-tests
  omc team api send-message --input '{"team_name":"my-team","from_worker":"worker-1","to_worker":"leader-fixed","body":"ACK"}' --json

Without a worker spec, quote a multi-word positional task as one shell argument. Use --task for single-word tasks.

Sleep: omc team sleep <team-name> stops every worker and keeps tasks, reports and worktrees; the workers' conversations stay resumable.
  Exit 0 asleep, 2 refused, 4 partly asleep.

Wake: omc team wake <team-name> returns each stopped worker to its conversation, one at a time, and waits up to 100 seconds for the report.
  The wake goes on when this command ends. --report reads the last report, or waits for the report of a wake that is running; --wait <seconds> (0-100) sets that wait.
  Exit 0 all workers back, 2 refused, 4 some workers not back or still waking.

Takeover: omc team takeover <team-name> makes this session the team's leader. Its worker panes move into this session's window. When the team is asleep, only the leader is recorded, and the next step is omc team wake.
  When the team's tmux server is gone, it started on an earlier boot or a helper's earlier cleanup is pending, only the leader is recorded, and the next step is omc team wake, which moves the team and returns its workers.
  Exit 0 taken over, 2 refused, 3 the leader that is alive or unknown must be confirmed with --confirm <first 8 characters of its session id>, 4 some panes could not go back.
  A session that was replaced cannot sleep, wake or shut down the team any more; wake --report still reads the report.

omc team wait without --timeout ends after 90 minutes with reason timeout; run it again while tasks remain open.

Worktrees (opt-in): set team.ops.worktreeMode or OMC_TEAM_WORKTREE_MODE=detached|branch to launch workers from .omc/team/<team>/worktrees/<worker>. Status includes workspace/worktree metadata.

Auto-merge (v2-only):
  --no-decompose       Treat the launch text as pre-authored/fixed worker scope; do not split by commas/lists.
  --auto-merge          Enable per-commit auto-merge to leader and auto-rebase fanout.
                        Each worker runs in a dedicated git worktree on omc-team/{team}/{worker}.
                        Bursts of rapid worker commits coalesce to a single merge of HEAD.
                        Leader branch must not be 'main' or 'master'.
                        The merge service runs in a detached process; the command returns at once.
                        Stop it with: omc team shutdown <team-name>.
                        Equivalent to OMC_TEAMS_AUTO_MERGE=1.

Release one worker (the other workers keep running):
  omc team release <team-name> <worker> [--force]
                       Stops that worker and returns its tasks to the queue. A worktree with
                       unsaved work is kept, and its path is printed. Without --force the
                       worker gets up to 30 seconds to finish, then it is stopped anyway.

Startup preview:
  --dry-run            Print the startup preview as JSON (trust, roles, task assignments, future gates); starts nothing.

Repositories (opt-in):
  --repos <dir,dir>  In an .omc-workspace folder, give each worker a copy of each repository.

Runtime safety:
  Instance-bound team startup and shutdown require runtime v2. Setting
  OMC_RUNTIME_V2=0|false|no|off is rejected before any native effects.
  This command reports only the tmux runtime-v2 outcome. An implicit team
  finishing does not make it succeed, and it does not finish an implicit team.
  --force skips the task-status gate, the graceful waits, and the ownership checks of a worker with no recorded pane or with a pane whose ownership cannot be confirmed; the other cleanup verification still applies. After a successful shutdown the team's state is removed, tasks and messages included, unless the result is preserved.
  A starting worker that an interrupted scale-up left with no recorded pane keeps the team state even with --force, since its pane may
  still be alive; the shutdown error names the manual steps.
  A remote worker's work is fetched back before its copy on the host is removed. If the host does not answer, the shutdown fails and
  keeps the team state; with --force it goes on and names the host to revoke.
  Unverified worker/provider cleanup preserves worktrees and team state. Errors report the outcome and reason/detail; preserved outcomes name affected workers.
  Some failures also write details to stderr.
  Retained paths need later operator or janitor cleanup.

Teams on this computer:
  list [--all]              Open teams of every project, then the closed teams of this project (10 newest; --all shows all).
  show <team-name|id>       The status command of an open team, or the record of a closed team.
  Closed-team records are written only when OMC_TEAM_HISTORY=1 is set when the team closes. Without it
  nothing is recorded at close, and the closed section of list stays empty.

Roles (optional): architect, executor, planner, analyst, critic, debugger, verifier,
  code-reviewer, security-reviewer, test-engineer, designer, writer, scientist
`;

const TEAM_API_HELP = `
Usage: omc team api <operation> [--input <json>|--input -] [--text-stdin <field>] [--json]
       omc team api <operation> --help

Supported operations:
  ${TEAM_API_OPERATIONS.join('\n  ')}

Examples:
  omc team api list-tasks --input '{"team_name":"my-team"}' --json
  omc team api claim-task --input '{"team_name":"my-team","task_id":"1","worker":"worker-1","expected_version":1}' --json

--input - reads the JSON object from standard input.
--text-stdin <field> reads the field's text from standard input; only one final newline is removed.
Use --text-stdin with a quoted here-document for free text or code.
Standard input here-documents must use the quoted delimiter <<'OMC_TEXT'; guarded worker roles accept only that form.
`;

const TEAM_API_OPERATION_REQUIRED_FIELDS: Record<TeamApiOperation, string[]> = {
  'send-message': ['team_name', 'from_worker', 'to_worker', 'body'],
  'broadcast': ['team_name', 'from_worker', 'body'],
  'mailbox-list': ['team_name', 'worker'],
  'mailbox-mark-delivered': ['team_name', 'worker', 'message_id'],
  'mailbox-mark-notified': ['team_name', 'worker', 'message_id'],
  'create-task': ['team_name', 'subject', 'description'],
  'read-task': ['team_name', 'task_id'],
  'list-tasks': ['team_name'],
  'update-task': ['team_name', 'task_id'],
  'claim-task': ['team_name', 'task_id', 'worker'],
  'transition-task-status': ['team_name', 'task_id', 'from', 'to', 'claim_token'],
  'release-task-claim': ['team_name', 'task_id', 'claim_token', 'worker'],
  'renew-task-claim': ['team_name', 'task_id', 'claim_token', 'worker'],
  'read-config': ['team_name'],
  'read-manifest': ['team_name'],
  'read-worker-status': ['team_name', 'worker'],
  'read-worker-heartbeat': ['team_name', 'worker'],
  'update-worker-heartbeat': ['team_name', 'worker', 'pid', 'turn_count', 'alive'],
  'write-worker-inbox': ['team_name', 'worker', 'content'],
  'write-worker-identity': ['team_name', 'worker', 'index', 'role'],
  'append-event': ['team_name', 'type', 'worker'],
  'get-summary': ['team_name'],
  'cleanup': ['team_name'],
  'orphan-cleanup': ['team_name'],
  'write-shutdown-request': ['team_name', 'worker', 'requested_by'],
  'read-shutdown-ack': ['team_name', 'worker'],
  'read-monitor-snapshot': ['team_name'],
  'write-monitor-snapshot': ['team_name', 'snapshot'],
  'read-task-approval': ['team_name', 'task_id'],
  'write-task-approval': ['team_name', 'task_id', 'status', 'reviewer', 'decision_reason'],
  'recover-worker': ['team_name', 'worker'],
  'write-task-checkpoint': ['team_name', 'task_id', 'worker', 'claim_token', 'task_version', 'sequence', 'resume_payload'],
  'read-recovery-result': ['team_name', 'request_id'],
  'retry-task': ['team_name', 'task_id'],
};

const TEAM_API_OPERATION_OPTIONAL_FIELDS: Partial<Record<TeamApiOperation, string[]>> = {
  'create-task': ['owner', 'blocked_by', 'requires_code_change', 'delegation', 'depends_on', 'base_task_id'],
  'update-task': ['subject', 'description', 'blocked_by', 'requires_code_change', 'delegation'],
  'claim-task': ['expected_version'],
  'send-message': ['kind'],
  'mailbox-list': ['include_delivered'],
  'read-shutdown-ack': ['min_updated_at'],
  'write-worker-identity': [
    'assigned_tasks', 'pid', 'pane_id', 'working_dir',
    'worktree_repo_root', 'worktree_path', 'worktree_branch', 'worktree_detached', 'worktree_created', 'team_state_root',
  ],
  'append-event': ['task_id', 'message_id', 'reason'],
  'write-task-approval': ['required'],
  'recover-worker': ['request_id', 'timeout_ms'],
  'retry-task': ['worker', 'model', 'reasoning_effort', 'override_reason'],
};

const TEAM_API_OPERATION_NOTES: Partial<Record<TeamApiOperation, string>> = {
  'update-task': 'Only non-lifecycle task metadata can be updated.',
  'release-task-claim': 'Use this only for rollback/requeue to pending (not for completion).',
  'renew-task-claim': 'Extends a live claim\'s 15-minute lease for long-running tasks. Call it again well before the lease lapses; once the lease is expired the API returns lease_expired and only dead-worker recovery may reclaim the task.',
  'transition-task-status': 'Lifecycle flow is claim-safe and typically transitions in_progress -> completed|failed.',
  'recover-worker': 'v2 live-session recovery only: it proceeds only after confirmed worker death, refuses unknown liveness, and replays idempotently by request_id. A timeout may return before the durable result is final; use read-recovery-result to look it up. For a remote worker the client waits 480 s; timeout_ms is checked but does not change that wait. In-progress tasks require a checkpoint; idle dead workers recover without one.',
  'write-task-checkpoint': 'Authenticated worker checkpoint producer. The resume_payload must be JSON and no larger than 64 KiB; repeat the same sequence and payload to replay safely.',
  'read-recovery-result': 'Looks up the durable pending, succeeded, failed, or commit_unknown recovery outcome by request_id in the canonical team workspace state.',
  'retry-task': 'Runs a failed task again under the same task_id, on its owner or on worker. Use it instead of creating a replacement task: a replacement loses the failure count and does not unblock tasks waiting on this one. Past the failure limit it needs override_reason.',
};

function shouldPrintTeamHelpForError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^Usage:\s+omc team\b/.test(message);
}

/** The subcommand that follows leading flags, as in `omc team --json show x`. Null when no flag leads or the first word is not one. */
function subcommandAfterLeadingFlags(args: string[]): string | null {
  let index = 0;
  while (index < args.length && args[index].startsWith('--')) {
    index += TEAM_START_VALUE_FLAGS.has(args[index]) ? 2 : 1;
  }
  const word = (args[index] ?? '').toLowerCase();
  return index > 0 && TEAM_SUBCOMMANDS.has(word) ? word : null;
}

// ---------------------------------------------------------------------------
// Task decomposition helpers
// ---------------------------------------------------------------------------

export type DecompositionStrategy = 'numbered' | 'bulleted' | 'conjunction' | 'atomic';

export interface DecompositionPlan {
  strategy: DecompositionStrategy;
  subtasks: Array<{ subject: string; description: string }>;
}

const NUMBERED_LINE_RE = /^\s*\d+[.)]\s+(.+)$/;
const BULLETED_LINE_RE = /^\s*[-*•]\s+(.+)$/;
// Conjunction split: "fix auth AND fix login AND fix logout" or "fix auth, fix login, and fix logout"
const CONJUNCTION_SPLIT_RE = /\s+(?:and|,\s*and|,)\s+/i;

/**
 * Resolve the effective worker count fanout limit for decomposed tasks.
 * Caps worker count to the number of discovered subtasks when decomposition produces fewer items.
 */
export function resolveTeamFanoutLimit(
  requestedWorkerCount: number,
  _explicitAgentType: string | undefined,
  explicitWorkerCount: number | undefined,
  plan: DecompositionPlan,
  noDecompose = false,
): number {
  if (explicitWorkerCount !== undefined || noDecompose) return requestedWorkerCount;
  if (plan.strategy === 'atomic') return requestedWorkerCount;
  const subtaskCount = plan.subtasks.length;
  if (subtaskCount > 0 && subtaskCount < requestedWorkerCount) {
    return subtaskCount;
  }
  return requestedWorkerCount;
}

/**
 * Decompose a task string into a structured plan.
 *
 * Detects:
 * - Numbered list: "1. fix auth\n2. fix login"
 * - Bulleted list: "- fix auth\n- fix login"
 * - Conjunction: "fix auth and fix login and fix logout"
 * - Atomic: single task, no decomposition
 */
export function splitTaskString(task: string): DecompositionPlan {
  const lines = task.split('\n').map(l => l.trim()).filter(Boolean);

  // Check numbered list
  if (lines.length >= 2 && lines.every(l => NUMBERED_LINE_RE.test(l))) {
    return {
      strategy: 'numbered',
      subtasks: lines.map(l => {
        const m = l.match(NUMBERED_LINE_RE)!;
        const subject = m[1].trim();
        return { subject: subject.slice(0, 80), description: subject };
      }),
    };
  }

  // Check bulleted list
  if (lines.length >= 2 && lines.every(l => BULLETED_LINE_RE.test(l))) {
    return {
      strategy: 'bulleted',
      subtasks: lines.map(l => {
        const m = l.match(BULLETED_LINE_RE)!;
        const subject = m[1].trim();
        return { subject: subject.slice(0, 80), description: subject };
      }),
    };
  }

  // Check conjunction split (single line with "and" or commas)
  if (lines.length === 1) {
    const parts = lines[0].split(CONJUNCTION_SPLIT_RE).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return {
        strategy: 'conjunction',
        subtasks: parts.map(p => ({ subject: p.slice(0, 80), description: p })),
      };
    }
  }

  // Atomic: no decomposition
  return {
    strategy: 'atomic',
    subtasks: [{ subject: task.slice(0, 80), description: task }],
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The team name as the runtime stores it, so every command finds the state the start wrote (see sanitizeTeamName).
 * A typed name with no letter or digit names no team and stays as typed, so the command reports it as it did before.
 */
function teamNameOf(typed: string): string {
  return /[A-Za-z0-9]/.test(typed) ? sanitizeTeamName(typed) : typed;
}

/** The longest team name the runtime stores; a longer name is cut to it (see sanitizeTeamName). */
const TEAM_NAME_STORED_MAX = 30;

/** Says under which name a team is stored when the typed name differs from it; shutdown and release call it so they never act on another team unannounced. */
function warnIfStoredAs(typed: string, stored: string): void {
  if (stored !== typed) console.error(`Team "${typed}" is stored as "${stored}".`);
}

/**
 * Refuses --force on a name cut to the stored length: that name may belong to another team, so --force does not act on it.
 * `operands` follow the name in the command the message tells the user to run. Returns true when it refused.
 */
function refuseForceOnCutName(command: 'shutdown' | 'release', typed: string, name: string, force: boolean, operands: string[] = []): boolean {
  if (!force || name.length !== TEAM_NAME_STORED_MAX || typed.length <= TEAM_NAME_STORED_MAX) return false;
  const rerun = [name, ...operands].join(' ');
  // A shutdown with --force removes the team's tasks; a release with --force only stops that worker.
  const consequence = command === 'shutdown' ? ", which removes the team's tasks" : '';
  console.error(`Team "${typed}" is stored as "${name}": a name longer than ${TEAM_NAME_STORED_MAX} characters is cut to that length. ${command} --force refuses it; run: omc team ${command} ${rerun} --force${consequence}`);
  process.exitCode = 1;
  return true;
}

function slugifyTask(task: string): string {
  const compact = task
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return compact.slice(0, 30).replace(/^-|-$/g, '') || 'team-task';
}

export function resolveAvailableTeamName(baseName: string, cwd: string): string {
  const sanitizedBase = slugifyTask(baseName);
  const stateRoot = join(teamOmcRoot(cwd), 'state', 'team');
  const teamDir = (name: string) => join(stateRoot, name);
  if (!existsSync(teamDir(sanitizedBase))) return sanitizedBase;

  for (let suffix = 2; suffix <= 99; suffix++) {
    const suffixText = `-${suffix}`;
    const candidate = `${sanitizedBase.slice(0, 30 - suffixText.length).replace(/-$/g, '')}${suffixText}`;
    if (!existsSync(teamDir(candidate))) return candidate;
  }

  throw new Error(`Unable to allocate a fresh team name for ${sanitizedBase}; remove stale .omc/state/team entries or choose a more specific launch task.`);
}

export interface ParsedWorkerSpec {
  agentType: string;
  role?: string;
  /** The SSH host the worker runs on, from `@host[:/abs/path]`. Absent for a local worker. */
  host?: { name: string; workspace?: string };
}

export interface ParsedTeamArgs {
  workerCount: number;
  agentTypes: string[];
  workerSpecs: ParsedWorkerSpec[];
  role?: string;
  task: string;
  teamName: string;
  json: boolean;
  newWindow: boolean;
  autoMerge: boolean;
  explicitWorkerSpec: boolean;
  noDecompose: boolean;
  /** Print the startup preview without starting workers or writing team state. */
  dryRun: boolean;
  /** Folder names of the repositories each worker gets a copy of. Set only when --repos is given. */
  repos?: string[];
}

interface NormalizedWorkerSpecSegment {
  count: number;
  agentType: string;
  role?: string;
  host?: ParsedWorkerSpec['host'];
}

function isTeamStateLive(config: { tmux_session?: string } | null): boolean {
  const target = typeof config?.tmux_session === 'string' ? config.tmux_session.trim() : '';
  if (!target) return false;
  try {
    tmuxExec(['has-session', '-t', target], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function getTeamWorkerIdentityFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const omc = typeof env.OMC_TEAM_WORKER === 'string' ? env.OMC_TEAM_WORKER.trim() : '';
  if (omc) return omc;
  const omx = typeof env.OMX_TEAM_WORKER === 'string' ? env.OMX_TEAM_WORKER.trim() : '';
  return omx || null;
}

export async function assertTeamSpawnAllowed(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const workerIdentity = getTeamWorkerIdentityFromEnv(env);
  const { teamReadConfig, teamReadManifest } = await import('../../team/team-ops.js');
  const { findActiveTeamsV2 } = await import('../../team/runtime-v2.js');
  const { DEFAULT_TEAM_GOVERNANCE, normalizeTeamGovernance } = await import('../../team/governance.js');

  if (workerIdentity) {
    const [parentTeamName] = workerIdentity.split('/');
    const parentManifest = parentTeamName ? await teamReadManifest(parentTeamName, cwd) : null;
    const governance = normalizeTeamGovernance(parentManifest?.governance, parentManifest?.policy);
    if (!governance.nested_teams_allowed) {
      throw new Error(
        `Worker context (${workerIdentity}) cannot start nested teams because nested_teams_allowed is false.`,
      );
    }
    if (!governance.delegation_only) {
      throw new Error(
        `Worker context (${workerIdentity}) cannot start nested teams because delegation_only is false.`,
      );
    }
    return;
  }

  const activeTeams = await findActiveTeamsV2(cwd);
  for (const activeTeam of activeTeams) {
    const config = await teamReadConfig(activeTeam, cwd);
    if (!isTeamStateLive(config) || config?.sleep?.phase === 'asleep') continue;
    const manifest = await teamReadManifest(activeTeam, cwd);
    const governance = normalizeTeamGovernance(manifest?.governance, manifest?.policy);
    if (governance.one_team_per_leader_session ?? DEFAULT_TEAM_GOVERNANCE.one_team_per_leader_session) {
      throw new Error(
        `Leader session already owns active team "${activeTeam}" and one_team_per_leader_session is enabled.`,
      );
    }
  }
}

/**
 * The worker ceiling for `omc team`: `team.ops.maxAgents` when it is an integer from 1 to MAX_WORKER_COUNT. Any other value
 * keeps MAX_WORKER_COUNT and returns a warning for stderr, so a bad setting never blocks a start.
 */
export function resolveTeamWorkerLimit(maxAgents: unknown): { limit: number; warning?: string } {
  if (maxAgents === undefined) return { limit: MAX_WORKER_COUNT };
  if (
    typeof maxAgents === 'number' &&
    Number.isInteger(maxAgents) &&
    maxAgents >= MIN_WORKER_COUNT &&
    maxAgents <= MAX_WORKER_COUNT
  ) {
    return { limit: maxAgents };
  }
  return {
    limit: MAX_WORKER_COUNT,
    warning: `[OMC] team.ops.maxAgents: invalid value ${JSON.stringify(maxAgents)}; expected an integer from ${MIN_WORKER_COUNT} to ${MAX_WORKER_COUNT}. Using ${MAX_WORKER_COUNT}.`,
  };
}

function workerLimitHint(maxWorkers: number): string {
  return maxWorkers < MAX_WORKER_COUNT ? ' The maximum is set by team.ops.maxAgents.' : '';
}

/** Regex for a single worker spec segment: N[:type[:role]][@host[:/abs/path]] */
const SINGLE_SPEC_RE = /^(\d+)(?::([a-z][a-z0-9-]*)(?::([a-z][a-z0-9-]*))?)?(?:@([A-Za-z0-9_-]{1,64})(?::(\/[^\s,]+))?)?$/i;

/**
 * A first argument that reads like a worker spec with a host but does not parse, for one or a comma-separated list of counts.
 * Every segment before the last may name a host too. The last host is either the last word of the argument or is followed by
 * ":/", so a task that mentions an e-mail address stays task text.
 */
const HOST_SPEC_LOOKALIKE_RE = /^(?:\d+(?::[a-z0-9-]*){0,2}(?:@[^\s,]*)?,)*\d+(?::[a-z0-9-]*){0,2}@(?:\S*$|[A-Za-z0-9_-]+:\/)/i;

/** The host named by the `@host[:/abs/path]` part of a worker spec segment, if any. */
function workerHostOf(match: RegExpMatchArray): ParsedWorkerSpec['host'] {
  if (match[4] === undefined) return undefined;
  return { name: match[4], ...(match[5] !== undefined ? { workspace: match[5] } : {}) };
}

function normalizeWorkerSpecSegment(
  match: RegExpMatchArray,
  maxWorkers: number,
  defaultAgentType: string,
): NormalizedWorkerSpecSegment {
  const count = Number.parseInt(match[1], 10);
  if (!Number.isFinite(count) || count < MIN_WORKER_COUNT || count > maxWorkers) {
    const hint = count > maxWorkers ? workerLimitHint(maxWorkers) : '';
    throw new Error(`Invalid worker count "${match[1]}". Expected ${MIN_WORKER_COUNT}-${maxWorkers}.${hint}`);
  }

  const host = workerHostOf(match);
  const token = match[2]?.toLowerCase();
  const explicitRole = match[3]?.toLowerCase();
  if (!token) {
    return { count, agentType: defaultAgentType, host };
  }

  if (explicitRole) {
    if (!isKnownProvider(token)) {
      throw new Error(
        `Invalid agent type "${token}" in worker spec "${match[0]}". ` +
        `Expected one of: ${listKnownProviders().join(', ')}. ` +
        `For a role-only shorthand on the default agent, use "${count}:${explicitRole}".`,
      );
    }
    return { count, agentType: token, role: explicitRole, host };
  }

  if (isKnownProvider(token)) {
    return { count, agentType: token, host };
  }

  return { count, agentType: defaultAgentType, role: token, host };
}

const TEAM_REPOS_USAGE = 'Usage: omc team --repos <dir,dir> [N:agent-type[:role]] "<task description>"';

/** @internal Exported for testing */
export function parseTeamArgs(
  tokens: string[],
  defaultAgentType: string = 'claude',
  maxWorkers: number = MAX_WORKER_COUNT,
): ParsedTeamArgs {
  const args = [...tokens];
  let workerCount = Math.min(3, maxWorkers);
  let agentTypes: string[] = [];
  let workerSpecs: ParsedWorkerSpec[] = [];
  let json = false;
  let newWindow = false;
  let autoMerge: boolean = process.env.OMC_TEAMS_AUTO_MERGE === '1';
  let noDecompose = false;
  let dryRun = false;
  let taskFromFlag: string | undefined;
  let repos: string[] | undefined;
  const normalizedDefaultAgentType = isKnownProvider(defaultAgentType)
    ? defaultAgentType
    : DEFAULT_TEAM_CLI_AGENT_TYPE;

  // Extract supported flags before parsing positional args
  const filteredArgs: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--new-window') {
      newWindow = true;
    } else if (arg === '--auto-merge') {
      autoMerge = true;
    } else if (arg === '--no-decompose' || arg === '--fixed-workers' || arg === '--preformed-plan') {
      noDecompose = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--task') {
      if (taskFromFlag !== undefined || args[index + 1] === undefined) {
        throw new Error('Usage: omc team [N:agent-type[:role]] --task "<task description>"');
      }
      taskFromFlag = args[++index];
    } else if (arg === '--repos') {
      const value = args[index + 1];
      if (repos !== undefined || value === undefined || value.startsWith('--')) throw new Error(TEAM_REPOS_USAGE);
      repos = value.split(',').map((name) => name.trim()).filter((name) => name !== '');
      if (repos.length === 0) throw new Error(TEAM_REPOS_USAGE);
      index++;
    } else {
      filteredArgs.push(arg);
    }
  }

  const first = filteredArgs[0] || '';

  // Try comma-separated multi-type spec first (e.g. "1:codex,1:gemini" or "2:claude,1:codex:architect")
  let role: string | undefined;
  let specMatched = false;
  let explicitWorkerSpec = false;

  if (first.includes(',')) {
    const segments = first.split(',');
    const parsedSegments: NormalizedWorkerSpecSegment[] = [];
    let allValid = true;

    for (const seg of segments) {
      const m = seg.match(SINGLE_SPEC_RE);
      if (!m) { allValid = false; break; }
      parsedSegments.push(normalizeWorkerSpecSegment(m, maxWorkers, normalizedDefaultAgentType));
    }

    if (allValid && parsedSegments.length > 0) {
      workerCount = 0;
      for (const seg of parsedSegments) {
        workerCount += seg.count;
        for (let i = 0; i < seg.count; i++) {
          agentTypes.push(seg.agentType);
          workerSpecs.push({
            agentType: seg.agentType,
            ...(seg.role ? { role: seg.role } : {}),
            ...(seg.host ? { host: seg.host } : {}),
          });
        }
      }
      // If every segment specifies the same role, use it; otherwise leave undefined
      const roles = parsedSegments.map(s => s.role);
      const uniqueRoles = [...new Set(roles)];
      if (uniqueRoles.length === 1 && uniqueRoles[0]) role = uniqueRoles[0];
      specMatched = true;
      explicitWorkerSpec = true;
      filteredArgs.shift();
    }
  }

  // Fall back to single spec (e.g. "3:codex" or "2:codex:architect")
  if (!specMatched) {
    const match = first.match(SINGLE_SPEC_RE);
    if (match) {
      const normalized = normalizeWorkerSpecSegment(match, maxWorkers, normalizedDefaultAgentType);
      workerCount = normalized.count;
      role = normalized.role;
      agentTypes = Array.from({ length: workerCount }, () => normalized.agentType);
      workerSpecs = Array.from({ length: workerCount }, () => ({
        agentType: normalized.agentType,
        ...(role ? { role } : {}),
        ...(normalized.host ? { host: normalized.host } : {}),
      }));
      explicitWorkerSpec = true;
      filteredArgs.shift();
    }
  }

  // A spec with a host that did not parse ("1@build:", "1:codex@") fails loudly as well, never as task text.
  if (!explicitWorkerSpec && HOST_SPEC_LOOKALIKE_RE.test(first)) {
    throw new Error(
      `Invalid worker spec "${first}". Expected "N[:agent-type[:role]]@host[:/abs/path]" ` +
      `(e.g. "1:codex@build" or "1:codex@build:/srv/app"). The host is 1-64 letters, digits, "_" or "-"; ` +
      `the path is absolute and has no spaces or commas.`,
    );
  }

  // A token that clearly looks like a worker spec ("N:<word>...") but failed to
  // fully parse must fail loudly rather than being silently swallowed into the
  // task text, which would default the team to claude workers (see #3224).
  if (!explicitWorkerSpec && /^\d+:[a-z]/i.test(first)) {
    throw new Error(
      `Invalid worker spec "${first}". Expected "N:agent-type[:role]" ` +
      `(e.g. "3:codex" or "2:codex:architect"), optionally comma-separated ` +
      `(e.g. "1:codex,1:gemini"). Agent type must be one of: ${listKnownProviders().join(', ')}.`,
    );
  }

  // Default: 3 workers with configured default agent type (falls back to claude)
  if (agentTypes.length === 0) {
    agentTypes = Array.from({ length: workerCount }, () => normalizedDefaultAgentType);
    workerSpecs = Array.from({ length: workerCount }, () => ({ agentType: normalizedDefaultAgentType }));
  }

  if (workerCount > maxWorkers) {
    throw new Error(`Total worker count ${workerCount} exceeds maximum ${maxWorkers}.${workerLimitHint(maxWorkers)}`);
  }

  let task: string;
  if (taskFromFlag !== undefined) {
    if (filteredArgs.length > 0) {
      throw new Error('Usage: omc team [N:agent-type[:role]] --task "<task description>"');
    }
    task = taskFromFlag.trim();
  } else {
    const positionalTask = filteredArgs[0] || '';
    if (!explicitWorkerSpec && filteredArgs.length === 1 && !/\s/.test(positionalTask)) {
      throw new Error(
        'Usage: omc team [N:agent-type[:role]] "<task description>" (or use --task "<task description>")',
      );
    }
    task = filteredArgs.join(' ').trim();
  }

  if (!task) {
    throw new Error('Usage: omc team [N:agent-type[:role]] "<task description>" (or use --task "<task description>")');
  }

  const teamName = slugifyTask(task);
  return {
    workerCount, agentTypes, workerSpecs, role, task, teamName, json, newWindow, autoMerge, explicitWorkerSpec, noDecompose, dryRun,
    ...(repos !== undefined ? { repos } : {}),
  };
}

/** The host of each worker by worker index, for the first `workerCount` workers; undefined when every one of them is local. */
function workerHostsOf(parsed: ParsedTeamArgs, workerCount: number): Array<ParsedWorkerSpec['host']> | undefined {
  const hosts = parsed.workerSpecs.slice(0, workerCount).map((spec) => spec.host);
  return hosts.some((host) => host !== undefined) ? hosts : undefined;
}

export interface TeamLaunchTask {
  subject: string;
  description: string;
  owner?: string;
  role?: string;
  delegation?: TeamTaskDelegationPlan;
}

export function buildTeamLaunchTasks(
  parsed: ParsedTeamArgs,
  decomposition: DecompositionPlan,
  effectiveWorkerCount: number,
): TeamLaunchTask[] {
  const tasks: TeamLaunchTask[] = [];

  // Numbered/bulleted lists are explicit pre-authored scopes the user typed out,
  // so they must line up with an explicit worker count. A `conjunction` split is
  // only a heuristic guess at parallelism inside free-form prose (e.g.
  // "Read X and execute it then commit"), so it must never reject or reshape an
  // explicit worker spec — every worker just receives the full launch text. (#3267)
  const isPreauthoredScopeList = decomposition.strategy === 'numbered'
    || decomposition.strategy === 'bulleted';

  if (parsed.explicitWorkerSpec
    && !parsed.noDecompose
    && isPreauthoredScopeList
    && decomposition.subtasks.length > 1
    && decomposition.subtasks.length !== effectiveWorkerCount) {
    throw new Error(
      `Pre-authored task scope count (${decomposition.subtasks.length}) must match explicit worker count (${effectiveWorkerCount}); use --no-decompose to give every worker the full launch text.`,
    );
  }

  // A numbered or bulleted list longer than the worker count would lose its later scopes: refuse instead.
  if (!parsed.explicitWorkerSpec
    && !parsed.noDecompose
    && isPreauthoredScopeList
    && decomposition.subtasks.length > effectiveWorkerCount) {
    throw new Error(
      `Pre-authored task scope count (${decomposition.subtasks.length}) is larger than worker count (${effectiveWorkerCount}); raise the worker count to match, or use --no-decompose to give every worker the full launch text.`,
    );
  }

  const canUseDecomposition = !parsed.noDecompose
    && decomposition.strategy !== 'atomic'
    && decomposition.subtasks.length > 1
    // A conjunction with more parts than workers would lose the later parts: every worker gets the full text instead.
    && (isPreauthoredScopeList || decomposition.subtasks.length <= effectiveWorkerCount)
    && (!parsed.explicitWorkerSpec
      || (isPreauthoredScopeList && decomposition.subtasks.length === effectiveWorkerCount));

  for (let i = 0; i < effectiveWorkerCount; i++) {
    const workerSpec = parsed.workerSpecs[i];
    const roleLabel = workerSpec?.role ? ` (${workerSpec.role})` : '';
    const source = canUseDecomposition
      ? decomposition.subtasks[i]
      : undefined;
    const description = source?.description ?? parsed.task;
    const subject = source?.subject
      ?? (effectiveWorkerCount === 1
        ? parsed.task.slice(0, 80)
        : `Worker ${i + 1}${roleLabel}: ${parsed.task}`.slice(0, 80));
    const delegation = inferDelegationPlanForTeamTask(description);
    tasks.push({
      subject,
      description,
      owner: `worker-${i + 1}`,
      ...(workerSpec?.role ? { role: workerSpec.role } : {}),
      ...(delegation ? { delegation } : {}),
    });
  }

  return tasks;
}


function sampleValueForField(field: string): unknown {
  switch (field) {
    case 'team_name': return 'my-team';
    case 'from_worker': return 'worker-1';
    case 'to_worker': return 'leader-fixed';
    case 'worker': return 'worker-1';
    case 'body': return 'ACK';
    case 'subject': return 'Demo task';
    case 'description': return 'Created through CLI interop';
    case 'task_id': return '1';
    case 'message_id': return 'msg-123';
    case 'from': return 'in_progress';
    case 'to': return 'completed';
    case 'claim_token': return 'claim-token';
    case 'expected_version': return 1;
    case 'pid': return 12345;
    case 'turn_count': return 12;
    case 'alive': return true;
    case 'content': return '# Inbox update\nProceed with task 2.';
    case 'index': return 1;
    case 'role': return 'executor';
    case 'assigned_tasks': return ['1', '2'];
    case 'type': return 'task_completed';
    case 'requested_by': return 'leader-fixed';
    case 'min_updated_at': return '2026-03-04T00:00:00.000Z';
    case 'snapshot':
      return {
        taskStatusById: { '1': 'completed' },
        workerAliveByName: { 'worker-1': true },
        workerStateByName: { 'worker-1': 'idle' },
        workerTurnCountByName: { 'worker-1': 12 },
        workerTaskIdByName: { 'worker-1': '1' },
        mailboxNotifiedByMessageId: {},
        completedEventTaskIds: { '1': true },
      };
    case 'status': return 'approved';
    case 'reviewer': return 'leader-fixed';
    case 'decision_reason': return 'approved in demo';
    case 'required': return true;
    case 'task_version': return 1;
    case 'sequence': return 1;
    case 'resume_payload': return { cursor: 'safe-boundary' };
    case 'request_id': return 'recovery-request-123';
    case 'timeout_ms': return 30000;
    default: return `<${field}>`;
  }
}

function buildOperationHelp(operation: TeamApiOperation): string {
  const requiredFields = TEAM_API_OPERATION_REQUIRED_FIELDS[operation] ?? [];
  const optionalFields = TEAM_API_OPERATION_OPTIONAL_FIELDS[operation] ?? [];
  const sampleInput: Record<string, unknown> = {};

  for (const field of requiredFields) {
    sampleInput[field] = sampleValueForField(field);
  }
  const sampleInputJson = JSON.stringify(sampleInput);
  const required = requiredFields.length > 0
    ? requiredFields.map((field) => `  - ${field}`).join('\n')
    : '  (none)';
  const optional = optionalFields.length > 0
    ? `\nOptional input fields:\n${optionalFields.map((field) => `  - ${field}`).join('\n')}\n`
    : '\n';
  const note = TEAM_API_OPERATION_NOTES[operation]
    ? `\nNote:\n  ${TEAM_API_OPERATION_NOTES[operation]}\n`
    : '';

  return `
Usage: omc team api ${operation} --input <json> [--json]

Required input fields:
${required}${optional}${note}Example:
  omc team api ${operation} --input '${sampleInputJson}' --json
`.trim();
}

// Operations whose free text may come from standard input through --text-stdin, and the field each one fills.
const TEAM_API_TEXT_FIELDS: Partial<Record<TeamApiOperation, readonly string[]>> = {
  'send-message': ['body'],
  'broadcast': ['body'],
  'transition-task-status': ['result', 'error'],
};

async function readTeamApiStdin(): Promise<string> {
  if (isatty(0)) {
    throw new Error('standard input is a terminal; pass the text through a here-document');
  }
  // Not readFileSync(0): any module that imports node:process creates process.stdin, which makes a pipe non-blocking, and
  // reading it before the writer is done then fails with EAGAIN.
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  // A leading byte order mark (U+FEFF) is not JSON whitespace, so JSON.parse would reject the input that carries it.
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
}

function parseTeamApiInputJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('input must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Invalid --input JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function parseTeamApiArgs(args: string[]): Promise<{
  operation: TeamApiOperation;
  input: Record<string, unknown>;
  json: boolean;
}> {
  const operation = resolveTeamApiOperation(args[0] || '');
  if (!operation) {
    throw new Error(`Usage: omc team api <operation> [--input <json>|--input -] [--text-stdin <field>] [--json]\nSupported operations: ${TEAM_API_OPERATIONS.join(', ')}`);
  }
  let input: Record<string, unknown> = {};
  let json = false;
  // A call takes its input once: `--input -` takes the whole JSON object, `--text-stdin` one field's text.
  let inputGiven = false;
  let stdinSource: { kind: 'json' } | { kind: 'text'; field: string } | undefined;
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--input') {
      const next = args[i + 1];
      if (!next) throw new Error('Missing value after --input');
      if (next === '-') {
        if (stdinSource) throw new Error('standard input can be used only once');
        if (inputGiven) throw new Error('--input can be given only once');
        inputGiven = true;
        stdinSource = { kind: 'json' };
      } else {
        if (inputGiven) throw new Error('--input can be given only once');
        inputGiven = true;
        input = parseTeamApiInputJson(next);
      }
      i += 1;
      continue;
    }
    if (token.startsWith('--input=')) {
      if (inputGiven) throw new Error('--input can be given only once');
      inputGiven = true;
      input = parseTeamApiInputJson(token.slice('--input='.length));
      continue;
    }
    if (token === '--text-stdin') {
      const field = args[i + 1];
      if (!field) throw new Error('Missing value after --text-stdin');
      if (!(TEAM_API_TEXT_FIELDS[operation] ?? []).includes(field)) {
        throw new Error(`--text-stdin ${field} is not supported for ${operation}`);
      }
      if (stdinSource) throw new Error('standard input can be used only once');
      stdinSource = { kind: 'text', field };
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument for "omc team api": ${token}`);
  }
  // Standard input is read after the arguments are checked, so a bad argument never reaches a write.
  if (stdinSource?.kind === 'json') {
    input = parseTeamApiInputJson(await readTeamApiStdin());
  } else if (stdinSource?.kind === 'text') {
    const field = stdinSource.field;
    // Checked before reading, so a duplicate field never waits on a slow or open-ended pipe.
    if (Object.hasOwn(input, field)) throw new Error(`${field} is given twice: in --input and on standard input`);
    const text = (await readTeamApiStdin()).replace(/\r?\n$/, '');
    if (text === '') throw new Error('--text-stdin: standard input is empty');
    input[field] = text;
  }
  return { operation, input, json };
}

// ---------------------------------------------------------------------------
// Team start (spawns tmux workers)
// ---------------------------------------------------------------------------

async function collectStartRolePromptOptions(parsed: ParsedTeamArgs): Promise<{
  roleName?: string;
  rolePrompt?: string;
  rolePromptByRole?: Record<string, string>;
}> {
  const rolePromptByRole: Record<string, string> = {};
  const roles = parsed.workerSpecs.flatMap((spec) => spec.role ? [spec.role] : []);
  if (roles.length === 0) return {};
  const { loadAgentPrompt } = await import('../../agents/utils.js');
  for (const role of roles) {
    if (Object.hasOwn(rolePromptByRole, role)) continue;
    rolePromptByRole[role] = loadAgentPrompt(role);
  }
  return {
    ...(parsed.role ? { roleName: parsed.role, rolePrompt: rolePromptByRole[parsed.role] } : {}),
    rolePromptByRole,
  };
}

/** Print the startup preview for `--dry-run`; starts nothing and writes no team state. */
async function printTeamStartupDryRun(
  parsed: ParsedTeamArgs,
  tasks: TeamLaunchTask[],
  workerCount: number,
  teamName: string,
  cwd: string,
): Promise<void> {
  const { buildTeamStartupPreview } = await import('../../team/startup-preview.js');
  const { config, plan } = await startupPlanOf(parsed, tasks, workerCount, teamName, cwd);
  const preview = buildTeamStartupPreview(config, plan);
  console.log(parsed.json ? JSON.stringify(preview) : JSON.stringify(preview, null, 2));
}

/**
 * The startup plan of a team, resolved the way the runtime resolves it (team.roleRouting included). The dry run prints it and
 * the spend admission counts the agent types it names, so both see the workers that actually start.
 */
async function startupPlanOf(parsed: ParsedTeamArgs, tasks: TeamLaunchTask[], workerCount: number, teamName: string, cwd: string) {
  const { resolveTeamStartupPlan, resolveLeaderBranch } = await import('../../team/runtime-v2.js');
  const { resolvePreflightBinaryPath } = await import('../../team/cli-detection.js');
  const { loadTeamRoutingState } = await import('../../team/routing-state.js');
  const workerHosts = workerHostsOf(parsed, workerCount);
  const config = {
    teamName,
    workerCount,
    agentTypes: parsed.agentTypes.slice(0, workerCount),
    tasks,
    cwd,
    workerRoles: parsed.workerSpecs.map((spec) => spec.role ?? spec.agentType),
    ...(parsed.autoMerge ? { autoMerge: true } : {}),
    ...(parsed.repos !== undefined ? { repos: parsed.repos } : {}),
    ...(workerHosts !== undefined ? { workerHosts } : {}),
  };
  const plan = resolveTeamStartupPlan(config, {
    pluginConfig: loadConfig(),
    env: process.env,
    resolveBinaryPath: (agentType) => resolvePreflightBinaryPath(agentType).path,
    resolveLeaderBranch,
    routing: await loadTeamRoutingState(cwd),
  });
  return { config, plan };
}

/**
 * The push question of the start preflight: the leader's folder, whether the run opens pull requests, and whether the goal asks
 * for a push (the topic or a task description). Called only with OMC_PUSH_CHECK=1, so the push check module loads only then.
 */
async function pushPreflightOf(
  parsed: ParsedTeamArgs,
  tasks: TeamLaunchTask[],
  plan: TeamStartupPlan,
): Promise<NonNullable<PreflightExtra['push']>> {
  const { wantsPush } = await import('../../../scripts/lib/push-check.mjs');
  const prFlow = plan.prFlowBaseBranch !== undefined;
  const needed = prFlow || wantsPush(parsed.task) || tasks.some((task) => wantsPush(task.description));
  return { cwd: plan.leaderCwd, prFlow, needed };
}

// The leader's ANTHROPIC_API_KEY reaches Claude workers only when it is named in
// OMC_TEAM_WORKER_ENV_PASSTHROUGH. The value is never printed. The hint is
// shown only when the team has a Claude worker.
function workerApiKeyHint(env: NodeJS.ProcessEnv, workerTypes: string[]): string | null {
  if (!workerTypes.includes('claude') || !env.ANTHROPIC_API_KEY) return null;
  const passthrough = (env.OMC_TEAM_WORKER_ENV_PASSTHROUGH ?? '').split(',').map(name => name.trim());
  if (passthrough.includes('ANTHROPIC_API_KEY')) return null;
  return 'Claude workers use their saved login: ANTHROPIC_API_KEY is set for the leader but is not passed to them. To pass it, add ANTHROPIC_API_KEY to OMC_TEAM_WORKER_ENV_PASSTHROUGH before starting the team; the value is not printed.';
}

type StartupFailureWorker = {
  name: string;
  working_dir?: string;
  remote?: { host: string; workspace: string };
  cli_home?: { dir: string };
};

// The folders the failing workers start in, each listed once.
function workerFolders(
  failures: Array<{ worker: string }>,
  workers: ReadonlyArray<StartupFailureWorker>,
): string[] {
  return [...new Set(failures.map((failure) => workers.find((worker) => worker.name === failure.worker)?.working_dir))]
    .filter((folder): folder is string => folder !== undefined);
}

// The folders the failing workers start in, named in a trust hint so the user knows which folder to trust.
function workerFolderSentence(
  failures: Array<{ worker: string }>,
  workers: ReadonlyArray<StartupFailureWorker>,
): string {
  const folders = workerFolders(failures, workers);
  if (folders.length === 0) return '';
  return `The worker ${folders.length === 1 ? 'folder is' : 'folders are'} ${folders.join(', ')}. `;
}

function isInsideFolder(folder: string, root: string): boolean {
  const rel = relative(root, folder);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The folder a trust question is accepted in, for a team with workspace copies: the folder with the workspace marker when every
 * worker folder sits inside it, otherwise the folder that holds the worker copies of every team.
 */
export function workspaceTrustRootOf(cwd: string, workers: ReadonlyArray<StartupFailureWorker>): string {
  const markerRoot = findWorkspaceRoot(cwd);
  return markerRoot !== null && workers.every((worker) => worker.working_dir === undefined || isInsideFolder(worker.working_dir, markerRoot))
    ? markerRoot
    : join(teamOmcRoot(cwd), 'team');
}

// The trust question of the local workers in a team with workspace copies. Claude accepts it in the one folder that holds every worker
// folder. Codex trusts only the exact folder or a repository root, never a folder above it, so it is asked in each worker folder.
// Undefined when the team has no workspace root or no worker folder to name: the hint then keeps the advice about the main folder.
function workspaceTrustSentence(
  failures: Array<{ worker: string }>,
  workers: ReadonlyArray<StartupFailureWorker>,
  workspaceTrustRoot: string | undefined,
  program: 'claude' | 'codex',
): string | undefined {
  const folders = workerFolders(failures, workers);
  if (workspaceTrustRoot === undefined || folders.length === 0) return undefined;
  const plural = folders.length > 1;
  const named = `${plural ? 'Worker folders' : 'Worker folder'}: ${folders.join(', ')}. \`git worktree list\` does not show ${plural ? 'them' : 'it'}. `;
  if (program === 'codex') return `${named}Run \`codex\` once in ${plural ? 'each of these folders' : 'this folder'}`;
  return `${named}Run \`claude\` once in ${workspaceTrustRoot}, which holds the worker folders of every team here, `;
}

// The failures of the workers that start on one remote host in one workspace.
function failuresAt<T extends { worker: string }>(
  failures: T[],
  workers: ReadonlyArray<StartupFailureWorker>,
  host: string,
  workspace: string,
): T[] {
  return failures.filter((failure) => {
    const remote = workers.find((worker) => worker.name === failure.worker)?.remote;
    return remote !== undefined && remote.host === host && remote.workspace === workspace;
  });
}

// The CODEX_HOME of the Codex workers in these failures. A worker with an account starts with its dir; one without an account uses the
// default home, unless a login shell or OMC_TEAM_WORKER_ENV_PASSTHROUGH sets it. Codex keeps its trust in that home, so the run that answers
// its question must use the same one. `run` goes before the comma of the run sentence, `note` is a sentence after it.
function codexHomeHintOf(
  failures: Array<{ worker: string }>,
  workers: ReadonlyArray<StartupFailureWorker>,
): { run: string; note: string } {
  const homes = failures.map((failure) => workers.find((worker) => worker.name === failure.worker)?.cli_home?.dir);
  const dirs = [...new Set(homes.filter((dir): dir is string => dir !== undefined))];
  return {
    run: dirs.map((dir) => ` with CODEX_HOME=${dir} set`).join(' and'),
    note: homes.includes(undefined)
      ? ' A worker without an account uses ~/.codex as CODEX_HOME, unless your login shell sets CODEX_HOME or OMC_TEAM_WORKER_ENV_PASSTHROUGH names it.'
      : '',
  };
}

// The host and workspace of each failing remote worker, each listed once: the place its first-run questions are answered.
function remoteStartsOf(
  failures: Array<{ worker: string }>,
  workers: ReadonlyArray<StartupFailureWorker>,
): Array<{ host: string; workspace: string }> {
  const starts = new Map<string, { host: string; workspace: string }>();
  for (const failure of failures) {
    const remote = workers.find(worker => worker.name === failure.worker)?.remote;
    if (remote !== undefined) starts.set(`${remote.host}\n${remote.workspace}`, { host: remote.host, workspace: remote.workspace });
  }
  return [...starts.values()];
}

// Each hint answers a trust or first-run question that omc team does not answer for the user. A remote worker answers its own on
// its host, in the workspace it starts in there. After those answers the last hint gives the shutdown that removes the team's tasks.
export function startupFailureHints(
  team: string,
  failures: Array<{ worker: string; reason: string }>,
  workers: ReadonlyArray<StartupFailureWorker>,
  workspaceTrustRoot?: string,
): string[] {
  const hints: string[] = [];
  const localFailures = (matching: Array<{ worker: string; reason: string }>) =>
    matching.filter(failure => workers.find(worker => worker.name === failure.worker)?.remote === undefined);

  const bypassFailures = failures.filter(failure => /(?:claude_bypass_permissions_consent_required|claude_onboarding_required)$/.test(failure.reason));
  if (localFailures(bypassFailures).length > 0) {
    hints.push(
      'Claude Code has first-run screens that omc team does not answer for you. '
      + 'Run `claude --dangerously-skip-permissions` once in a terminal with the same CLAUDE_CONFIG_DIR, '
      + 'finish Claude Code\'s first-run setup, choose "Yes, I accept" on the Bypass Permissions warning, '
      + 'exit Claude Code.',
    );
  }
  for (const { host, workspace } of remoteStartsOf(bypassFailures, workers)) {
    hints.push(
      'Claude Code has first-run screens that omc team does not answer for a remote worker. '
      + `On ${host}, run \`claude --dangerously-skip-permissions\` once in ${workspace}, `
      + 'finish Claude Code\'s first-run setup, choose "Yes, I accept" on the Bypass Permissions warning, '
      + 'exit Claude Code.',
    );
  }

  const claudeTrustFailures = failures.filter(failure => /claude_directory_consent_required$/.test(failure.reason));
  const localClaudeTrustFailures = localFailures(claudeTrustFailures);
  if (localClaudeTrustFailures.length > 0) {
    hints.push(
      'Claude Code asks whether to trust the folder a worker starts in, and omc team does not answer that question for you. '
      + (workspaceTrustSentence(localClaudeTrustFailures, workers, workspaceTrustRoot, 'claude')
        ?? (workerFolderSentence(localClaudeTrustFailures, workers)
          + 'Run `claude` once in the repository\'s main folder (a worktree uses the trust of the main checkout; `git worktree list` shows it first), '))
      + 'choose "Yes, I trust this folder", exit Claude Code. '
      + 'A submodule is a separate repository with its own trust: for a worker in one, run `claude` once in that submodule\'s folder the same way.',
    );
  }
  for (const { host, workspace } of remoteStartsOf(claudeTrustFailures, workers)) {
    hints.push(
      'Claude Code asks whether to trust the folder a remote worker starts in, and omc team does not answer that question for you. '
      + `On ${host}, run \`claude\` once in ${workspace}, `
      + 'choose "Yes, I trust this folder", exit Claude Code.',
    );
  }

  const codexTrustFailures = failures.filter(failure => /codex_workspace_untrusted$/.test(failure.reason));
  const localCodexTrustFailures = localFailures(codexTrustFailures);
  if (localCodexTrustFailures.length > 0) {
    const home = codexHomeHintOf(localCodexTrustFailures, workers);
    hints.push(
      'Codex asks whether to trust the folder a worker starts in, and omc team does not answer that question for you. '
      + (workspaceTrustSentence(localCodexTrustFailures, workers, workspaceTrustRoot, 'codex')
        ?? (workerFolderSentence(localCodexTrustFailures, workers)
          + 'Run `codex` once in the project folder (with worktrees on, also in the worker worktree listed by `git worktree list`)'))
      + `${home.run}, choose to trust it, exit Codex.`
      + home.note,
    );
  }
  for (const { host, workspace } of remoteStartsOf(codexTrustFailures, workers)) {
    const home = codexHomeHintOf(failuresAt(codexTrustFailures, workers, host, workspace), workers);
    hints.push(
      'Codex asks whether to trust the folder a remote worker starts in, and omc team does not answer that question for you. '
      + `On ${host}, run \`codex\` once in ${workspace}${home.run}, choose to trust it, exit Codex.`
      + home.note,
    );
  }
  if (hints.length > 0) {
    hints.push(`Once each answer above is given, run omc team shutdown ${team} --force, which stops every worker of this start and removes the team's tasks. Then run omc team.`);
  }
  return hints;
}

const CODEX_HOOK_SCRIPT_NAME = 'provider-state-hook.mjs';
const CODEX_HOOKS_HINT =
  'Codex permission questions are read from the screen. To report them exactly run: omc team hooks install codex';

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The command strings of the hooks in one group of a Codex hooks file. */
function hookCommands(group: unknown): string[] {
  if (!isJsonObject(group) || !Array.isArray(group.hooks)) return [];
  const hooks: unknown[] = group.hooks;
  return hooks.flatMap((hook) => (isJsonObject(hook) && typeof hook.command === 'string' ? [hook.command] : []));
}

/** True when the Codex home's hooks.json names our hook script in a command. A missing or unreadable file has none. */
function codexHooksInstalled(scriptPath: string): boolean {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(join(homedir(), '.codex', 'hooks.json'), 'utf8'));
  } catch {
    return false;
  }
  if (!isJsonObject(doc) || !isJsonObject(doc.hooks)) return false;
  return Object.values(doc.hooks).some((groups) =>
    Array.isArray(groups) && groups.some((group: unknown) => hookCommands(group).some((command) => command.includes(scriptPath))),
  );
}

/**
 * A start with a Codex or Cursor worker refreshes the installed hook script when there is one. It never changes the user's hooks files.
 * Once per project it says on stderr when no Codex OMC hooks are installed. Problems are warnings: the start goes on.
 */
async function prepareProviderHooks(agentTypes: readonly string[], cwd: string): Promise<void> {
  if (!agentTypes.includes('codex') && !agentTypes.includes('cursor')) return;
  try {
    const { refreshInstalledHookScript } = await import('../../team/provider-hooks-file.js');
    refreshInstalledHookScript();
  } catch (error) {
    console.error(`warning: the provider hook script was not refreshed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!agentTypes.includes('codex')) return;
  const scriptPath = getGlobalOmcStatePath('provider-hooks', CODEX_HOOK_SCRIPT_NAME);
  try {
    const hintPath = join(getOmcRoot(replanStateAnchor(cwd)), 'state', 'codex-hooks-hint.json');
    if (existsSync(hintPath) || codexHooksInstalled(scriptPath)) return;
    console.error(CODEX_HOOKS_HINT);
    atomicWriteJsonSync(hintPath, { shown_at: new Date().toISOString() });
  } catch (error) {
    console.error(`warning: the Codex hooks hint was not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function handleTeamStart(parsed: ParsedTeamArgs, cwd: string): Promise<void> {
  const { isRuntimeV2Enabled, startTeamV2, monitorTeamV2, handOffAutoMergeService } = await import('../../team/runtime-v2.js');
  if (!isRuntimeV2Enabled()) {
    throw new Error(
      'team_start_unsafe_runtime_v1: instance-bound provider cleanup requires runtime v2; set OMC_RUNTIME_V2=1',
    );
  }
  await assertTeamSpawnAllowed(cwd);

  // Decompose the task string into subtasks when possible
  const decomposition = splitTaskString(parsed.task);
  const effectiveWorkerCount = resolveTeamFanoutLimit(
    parsed.workerCount,
    parsed.agentTypes[0],
    parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
    decomposition,
    parsed.noDecompose,
  );

  const tasks = buildTeamLaunchTasks(parsed, decomposition, effectiveWorkerCount);
  const launchTeamName = resolveAvailableTeamName(parsed.teamName, cwd);

  if (parsed.dryRun) {
    await printTeamStartupDryRun(parsed, tasks, effectiveWorkerCount, launchTeamName, cwd);
    return;
  }

  const rolePromptOptions = await collectStartRolePromptOptions(parsed);

  // The spend ceiling (OMC_SPEND_CEILING_*) admits the start with one launch bound per worker, for the agent types the runtime
  // starts (team.roleRouting can send a worker to another CLI). The reservation is alive from its admission and is released when
  // the start fails or when the team is shut down (shutdownTeamV2).
  const { admitTeamStartOf, releaseTeamStartOf } = await import('../../features/usage-ledger/index.js');
  // The reservation lives in the pool of the repo root (the hook reads it there, as in the shutdown below), and it is keyed by the
  // team's own state root: the canonical OMC root of the directory the team state is written under, the same root the shutdown
  // computes. A directory with another state root never releases it.
  const stateRoot = getOmcRoot(replanStateAnchor(cwd));
  const launchStateRoot = canonicalTeamOmcRoot(cwd);
  const { config, plan } = await startupPlanOf(parsed, tasks, effectiveWorkerCount, launchTeamName, cwd);

  // Before the spend admission, so a refused start reserves nothing. Problems stop the start; the result goes to stderr,
  // which keeps stdout clean for --json.
  const { preflightEnabled, preflightInput, preflightWorkers, runTeamStartPreflight, assertNoPreflightProblems, formatPreflight } = await import('../../team/start-preflight.js');
  let preflightFindings: PreflightFinding[] = [];
  let preflightWorkerList: PreflightWorker[] = [];
  if (preflightEnabled(process.env)) {
    const input = preflightInput(plan);
    preflightWorkerList = preflightWorkers(config, plan);
    const push = process.env.OMC_PUSH_CHECK === '1' ? await pushPreflightOf(parsed, tasks, plan) : undefined;
    preflightFindings = (await runTeamStartPreflight(input, {}, {
      selections: preflightWorkerList,
      binaries: plan.resolvedBinaryPaths,
      ...(push === undefined ? {} : { push }),
    })).findings;
    assertNoPreflightProblems(input, preflightFindings, process.env, preflightWorkerList);
    console.error(formatPreflight(input.workers.length, preflightFindings, process.env, preflightWorkerList));
  }
  const agentTypes = [...plan.startupAssignments.values()].map((assignment) => assignment.agentType);
  // A remote worker's CLI and hooks are on its host, so the local hints below cover only the workers that run here.
  const localAgentTypes = plan.workerNames.flatMap((worker, index) =>
    plan.workerHosts?.[index] === undefined ? [plan.startupAssignments.get(worker)!.agentType] : [],
  );
  // Published pane rules are fetched only with OMC_PANE_RULES_UPDATE=1 and only for a team with a non-Claude agent. The fetch
  // ends within 3 seconds and never fails the start.
  if ([...plan.startupAssignments.values()].some((assignment) => assignment.agentType !== 'claude')) {
    const { refreshPaneRules } = await import('../../team/pane-rules-update.js');
    await refreshPaneRules();
  }
  const spend = await admitTeamStartOf(stateRoot, {
    agentTypes,
    teamName: launchTeamName,
    teamStateRoot: launchStateRoot,
  });
  if (!spend.ok) throw new Error(spend.reason);
  for (const warning of spend.warnings) console.error(warning);
  await prepareProviderHooks(localAgentTypes, cwd);

  const workerHosts = workerHostsOf(parsed, effectiveWorkerCount);
  let runtime: Awaited<ReturnType<typeof startTeamV2>>;
  try {
    runtime = await startTeamV2({
      teamName: launchTeamName,
      workerCount: effectiveWorkerCount,
      agentTypes: parsed.agentTypes.slice(0, effectiveWorkerCount),
      tasks,
      cwd,
      newWindow: parsed.newWindow,
      workerRoles: parsed.workerSpecs.map((spec) => spec.role ?? spec.agentType),
      ...rolePromptOptions,
      ...(parsed.autoMerge ? { autoMerge: true } : {}),
      ...(parsed.repos !== undefined ? { repos: parsed.repos } : {}),
      ...(workerHosts !== undefined ? { workerHosts } : {}),
    });
  } catch (error) {
    // Only this start's reservation: a parallel start of the same team name may be running.
    if (spend.startId) {
      await releaseTeamStartOf(stateRoot, { teamStateRoot: launchStateRoot, teamName: launchTeamName, startId: spend.startId });
    }
    // A provider that exits before it reports started aborts the start; its error names a fixed code.
    printProviderErrorHints(launchTeamName, [/\bprovider_error=([a-z0-9_]+)/.exec(String((error as Error)?.message ?? error))?.[1]]);
    throw error;
  }

  // The agents of a started team are recorded, and a detached version check may read them (only with OMC_AGENT_CLI_UPDATE_CHECK=1).
  // Best effort: a failed record or check never fails a team that has started.
  try {
    const { markAgentsUsed, scheduleAgentCliCheck } = await import('../../features/agent-cli-updates/check.js');
    markAgentsUsed([...plan.startupAssignments.values()].map((assignment) => assignment.agentType));
    scheduleAgentCliCheck();
  } catch {
    // Best effort, see above.
  }

  // Auto-merge outlives this command: a detached owner takes the service over, so the caller gets its shell back.
  let autoMergeError: string | undefined;
  let autoMergeWarning: string | undefined;
  if (parsed.autoMerge) {
    try {
      const handOff = await handOffAutoMergeService(runtime.teamName, cwd, runtime.instanceId);
      if (!handOff.ready) {
        // The owner keeps running; a warning, not a failed start.
        autoMergeWarning = handOff.reason;
        console.error(`warning: auto-merge ${handOff.reason}`);
      }
    } catch (error) {
      autoMergeError = error instanceof Error ? error.message : String(error);
      process.exitCode = 1;
      console.error(`auto-merge service not started: ${autoMergeError}; stop the team with: omc team shutdown ${runtime.teamName}`);
    }
  }

  const uniqueTypes = [...new Set(parsed.agentTypes)].join(',');
  const startupFailures = runtime.startupFailures ?? [];
  // A team with workspace copies accepts its trust questions in one folder, and the hints name it.
  const workspaceTrustRoot = runtime.config.workspace_repos !== undefined
    ? workspaceTrustRootOf(cwd, runtime.config.workers)
    : undefined;
  const hints = startupFailureHints(runtime.teamName, startupFailures, runtime.config.workers, workspaceTrustRoot);
  const ok = startupFailures.length === 0 && autoMergeError === undefined;
  if (!ok) process.exitCode = 1;
  const snapshot = await monitorTeamV2(runtime.teamName, cwd, runtime.instanceId);
  // The team is new, so the leader is told to wait for it, not to poll it.
  const { teamWaitGuidance } = await import('../../team/leader-nudge-guidance.js');
  const waitGuidance = teamWaitGuidance(runtime.teamName, false);

  const apiKeyHint = workerApiKeyHint(process.env, localAgentTypes);
  if (parsed.json) {
    if (apiKeyHint) console.error(apiKeyHint);
    console.log(JSON.stringify({
      teamName: runtime.teamName,
      sessionName: runtime.sessionName,
      instanceId: runtime.instanceId,
      workerCount: runtime.config.worker_count,
      agentType: uniqueTypes,
      tasks: snapshot ? snapshot.tasks : null,
      ok,
      startupFailures,
      ...(hints.length > 0 ? { hints } : {}),
      ...(ok ? { next: waitGuidance } : {}),
      ...(preflightEnabled(process.env) ? { preflight: { findings: preflightFindings }, workers: preflightWorkerList } : {}),
      ...(parsed.autoMerge
        ? {
          autoMerge: autoMergeError !== undefined
            ? { ready: false, error: autoMergeError }
            : autoMergeWarning !== undefined ? { ready: false, warning: autoMergeWarning } : { ready: true },
        }
        : {}),
    }));
    return;
  }

  if (apiKeyHint) console.log(apiKeyHint);
  if (parsed.autoMerge && autoMergeError === undefined && autoMergeWarning === undefined) console.log(`auto-merge: ready in a detached service; stop it with: omc team shutdown ${runtime.teamName}`);
  if (!ok) {
    console.error(`Team start incomplete: ${runtime.teamName}`);
    console.error(`tmux session: ${runtime.sessionName}`);
    console.error(`instance id: ${runtime.instanceId}`);
    console.error(`workers: ${runtime.config.worker_count}`);
    console.error(`agent_type: ${uniqueTypes}`);
    for (const failure of startupFailures) {
      const claimError = failure.claimError ? ` claim_error=${failure.claimError}` : '';
      const providerError = failure.providerError ? ` provider_error=${failure.providerError}` : '';
      console.error(`startup_failure worker=${failure.worker} reason=${failure.reason}${claimError}${providerError}`);
    }
    printProviderErrorHints(runtime.teamName, startupFailures.map(failure => failure.providerError));
    for (const hint of hints) console.error(hint);
    return;
  }

  console.log(`Team started: ${runtime.teamName}`);
  console.log(`tmux session: ${runtime.sessionName}`);
  console.log(`instance id: ${runtime.instanceId}`);
  console.log(`workers: ${runtime.config.worker_count}`);
  console.log(`agent_type: ${uniqueTypes}`);
  if (snapshot) {
    console.log(`tasks: total=${snapshot.tasks.total} pending=${snapshot.tasks.pending} in_progress=${snapshot.tasks.in_progress} completed=${snapshot.tasks.completed} failed=${snapshot.tasks.failed}`);
  }
  console.log('leader_next_action=wait-for-team');
  console.log(`leader_guidance=${waitGuidance}`);
}

// ---------------------------------------------------------------------------
// Team status
// ---------------------------------------------------------------------------

const logMailRetryFailure = createSwallowedErrorLogger('team.status mail retry failed');

/** Mail retry does nothing unless its switch is on. A failure is logged and leaves the status output as it is. */
async function redriveMailForStatus(teamName: string, cwd: string): Promise<MailboxRedriveResult> {
  try {
    const { redriveMailboxNotifications } = await import('../../team/mailbox-redrive.js');
    return await redriveMailboxNotifications(teamName, cwd);
  } catch (error: unknown) {
    logMailRetryFailure(error);
    return { attempted: 0, notified: 0 };
  }
}

const logUnreadMailFailure = createSwallowedErrorLogger('team.status unread mail failed');

/** Unread-mail lines are read-only. A failure is logged and leaves the status output as it is. */
async function describeUnreadMailForStatus(teamName: string, cwd: string, now: number): Promise<string[]> {
  try {
    const { describeUnreadMail } = await import('../../team/mailbox-unread.js');
    return await describeUnreadMail(teamName, cwd, now);
  } catch (error: unknown) {
    logUnreadMailFailure(error);
    return [];
  }
}

/** The local clock time of an ISO time, as HH:MM. */
function localClockOf(iso: string): string {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

async function handleTeamStatus(teamName: string, cwd: string): Promise<void> {
  const { isRuntimeV2Enabled } = await import('../../team/runtime-v2.js');
  if (isRuntimeV2Enabled()) {
    const { monitorTeamV2, describeAutoMergeService } = await import('../../team/runtime-v2.js');
    const { readRemoteLink } = await import('../../team/remote-link.js');
    const { buildTeamLeaderGuidanceInput, deriveTeamLeaderGuidance } = await import('../../team/leader-nudge-guidance.js');
    const { readTeamEventsByType } = await import('../../team/events.js');
    const { deriveWorkerAttention, formatWorkerAttention } = await import('../../team/worker-attention.js');
    const { isTeamWaitRunning } = await import('../../team/team-wait.js');
    const { renderTaskFailureLines, resolveTaskFailureLimit } = await import('../../team/state/task-failures.js');
    const snapshot = await monitorTeamV2(teamName, cwd);
    if (!snapshot) {
      console.log(`No team state found for ${teamName}`);
      return;
    }
    const mailRetry = await redriveMailForStatus(teamName, cwd);
    const now = Date.now();
    const attention = deriveWorkerAttention(snapshot, { now, stallGraceMs: 0 });
    const { readTeamConfig } = await import('../../team/monitor.js');
    const config = await readTeamConfig(teamName, cwd);
    const failureLimit = resolveTaskFailureLimit(config?.task_failure_limit);
    const workerNames = (config?.workers ?? []).map((worker) => worker.name);
    const leaderGuidance = deriveTeamLeaderGuidance({
      ...buildTeamLeaderGuidanceInput(snapshot, failureLimit),
      attention: attention.length,
      wait: { teamName, running: await isTeamWaitRunning(teamName, cwd) },
    });
    const latestLeaderNudge = (await readTeamEventsByType(teamName, 'team_leader_nudge', cwd)).at(-1);
    console.log(`team=${snapshot.teamName} instance_id=${config?.instance_id ?? 'n/a'} phase=${snapshot.phase}`);
    if (config?.sleep) console.log(`sleep=${config.sleep.phase}`);
    console.log(`workspace_mode=${config?.workspace_mode ?? 'single'} worktree_mode=${config?.worktree_mode ?? 'disabled'} team_state_root=${config?.team_state_root ?? 'n/a'}`);
    console.log(`workers: total=${snapshot.workers.length}`);
    const autoMerge = describeAutoMergeService(teamName, cwd);
    if (autoMerge) console.log(autoMerge);
    for (const worker of config?.workers ?? []) {
      console.log(`worker=${worker.name} working_dir=${worker.working_dir ?? 'n/a'} worktree_repo_root=${worker.worktree_repo_root ?? 'n/a'} worktree_path=${worker.worktree_path ?? 'n/a'} worktree_branch=${worker.worktree_branch ?? 'n/a'} worktree_detached=${String(worker.worktree_detached ?? false)} worktree_created=${String(worker.worktree_created ?? false)}${worker.parked === undefined ? '' : ' parked=true'}`);
      const providerState = snapshot.workers.find((entry) => entry.name === worker.name)?.providerState;
      if (providerState) {
        console.log(`provider_state worker=${worker.name} state=${providerState.state} source=${providerState.source} reason=${providerState.reason ?? 'n/a'} updated_at=${providerState.updated_at}`);
      }
      const link = await readRemoteLink(teamName, worker.name, cwd);
      if (link !== null) console.log(`${worker.name} @${link.host}: ${link.state} since ${localClockOf(link.since)}`);
    }
    console.log(`tasks: total=${snapshot.tasks.total} pending=${snapshot.tasks.pending} blocked=${snapshot.tasks.blocked} in_progress=${snapshot.tasks.in_progress} completed=${snapshot.tasks.completed} failed=${snapshot.tasks.failed}`);
    for (const line of renderTaskFailureLines(snapshot.tasks.items, failureLimit, teamName, workerNames)) {
      console.log(line);
    }
    for (const entry of attention) {
      console.log(formatWorkerAttention(entry, now));
    }
    if (mailRetry.attempted > 0) {
      console.log(`mail_retry attempted=${mailRetry.attempted} notified=${mailRetry.notified}`);
    }
    for (const line of await describeUnreadMailForStatus(teamName, cwd, now)) {
      console.log(line);
    }
    console.log(`leader_next_action=${leaderGuidance.nextAction}`);
    console.log(`leader_guidance=${leaderGuidance.message}`);
    if (latestLeaderNudge) {
      console.log(
        `latest_leader_nudge action=${latestLeaderNudge.next_action ?? 'unknown'} at=${latestLeaderNudge.created_at} reason=${latestLeaderNudge.reason ?? 'n/a'}`,
      );
    }
    return;
  }

  // Legacy status observation is read-only; startup and destruction are v2-only.
  const { monitorTeam } = await import('../../team/runtime.js');
  const snapshot = await monitorTeam(teamName, cwd, []);
  if (!snapshot) {
    console.log(`No team state found for ${teamName}`);
    return;
  }
  console.log(`team=${snapshot.teamName} phase=${snapshot.phase}`);
  console.log(`tasks: pending=${snapshot.taskCounts.pending} in_progress=${snapshot.taskCounts.inProgress} completed=${snapshot.taskCounts.completed} failed=${snapshot.taskCounts.failed}`);
}

// ---------------------------------------------------------------------------
// Team read
// ---------------------------------------------------------------------------

const TEAM_READ_USAGE = 'Usage: omc team read <team-name> <worker> [--cursor <value>] [--limit <1-200>] [--json]';
const TEAM_READ_MAX_LIMIT = 200;

interface TeamReadArgs {
  team: string;
  worker: string;
  cursor?: string;
  limit?: number;
  json: boolean;
}

function parseTeamReadArgs(args: string[]): TeamReadArgs {
  const positional: string[] = [];
  let cursor: string | undefined;
  let limit: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') json = true;
    else if (arg === '--cursor') {
      cursor = args[++index];
      if (cursor === undefined) throw new Error(TEAM_READ_USAGE);
    } else if (arg === '--limit') {
      const value = args[++index];
      limit = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!(limit >= 1 && limit <= TEAM_READ_MAX_LIMIT)) throw new Error(TEAM_READ_USAGE);
    } else if (!arg.startsWith('--')) positional.push(arg);
    else throw new Error(TEAM_READ_USAGE);
  }
  const [team, worker, ...extra] = positional;
  if (team === undefined || worker === undefined || extra.length > 0) throw new Error(TEAM_READ_USAGE);
  return { team: teamNameOf(team), worker, cursor, limit, json };
}

function sourceLineOf(result: WorkerReadResult): string {
  if (result.source === 'terminal') return `source: terminal panel (${result.source_note ?? 'n/a'})`;
  return `source: ${result.source} transcript (session ${result.session_id ?? 'n/a'})`;
}

/** HH:MM in local time; `--:--` for an entry without a usable timestamp. */
function clockOf(iso: string | null): string {
  if (iso === null) return '--:--';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Prints an entry: its first line after the time and kind; each further line of its text is indented under that. */
function printEntry(entry: WorkerReadEntry): void {
  const head = `${clockOf(entry.ts)} ${entry.kind.padEnd(Math.max(8, entry.kind.length + 1))}`;
  entry.text.split(/\r?\n/).forEach((line, index) => printSafe(`${index === 0 ? head : ' '.repeat(head.length)}${line}`));
}

async function handleTeamRead(args: string[], cwd: string): Promise<void> {
  const parsed = parseTeamReadArgs(args);
  const { readTeamConfig } = await import('../../team/monitor.js');
  const { readWorkerEntries } = await import('../../team/worker-read.js');
  const config = await readTeamConfig(parsed.team, cwd);
  if (!config) throw new Error(`No team state found for ${parsed.team}`);
  const worker = config.workers.find((entry) => entry.name === parsed.worker);
  if (!worker) {
    const names = config.workers.map((entry) => entry.name).join(', ');
    throw new Error(`No worker named ${parsed.worker} in team ${parsed.team}. Workers: ${names}`);
  }
  const result = await readWorkerEntries({ config, cwd, worker, cursor: parsed.cursor, limit: parsed.limit, discover: true });
  // A parked worker has no panel, so a read that falls back to one shows nothing and exits 1.
  const parkedPanel = worker.parked !== undefined && result.source === 'terminal';
  if (parkedPanel) process.exitCode = 1;
  if (parsed.json) {
    console.log(JSON.stringify(safeJson(result), null, 2));
    return;
  }
  if (worker.parked !== undefined) {
    const state = worker.parked.reason === 'sleep' ? 'is asleep' : 'was stopped by a restart';
    printSafe(`${worker.name} ${state}. Wake it: omc team wake ${parsed.team}`);
  }
  if (parkedPanel && result.session_id === null) {
    printSafe('No conversation is recorded.');
    return;
  }
  printSafe(sourceLineOf(result));
  for (const entry of result.entries) printEntry(entry);
  if (result.entries.length === 0) printSafe('(no new entries)');
  if (result.restarted) printSafe('The conversation changed since this cursor; showing the latest entries.');
  if (result.more) printSafe('more entries follow');
  printSafe(`next: omc team read ${parsed.team} ${worker.name} --cursor ${result.cursor}`);
}

// ---------------------------------------------------------------------------
// Team wait
// ---------------------------------------------------------------------------

const TEAM_WAIT_USAGE = 'Usage: omc team wait <team-name> [--timeout <minutes>] [--silence <minutes>] [--json]';
/** Time limit of `omc team wait` when --timeout is not given; kept under the 2 h after which the Stop hook treats an unrefreshed leader mode state as dead. */
const TEAM_WAIT_DEFAULT_TIMEOUT_MINUTES = 90;

interface TeamWaitArgs {
  team: string;
  timeoutMs: number;
  silenceMs?: number;
  json: boolean;
}

function parseTeamWaitMinutes(value: string | undefined, positive: boolean): number {
  const minutes = value !== undefined && /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(minutes) || (positive && minutes <= 0)) throw new Error(TEAM_WAIT_USAGE);
  return minutes;
}

function parseTeamWaitArgs(args: string[]): TeamWaitArgs {
  let team: string | undefined;
  let timeoutMs: number | undefined;
  let silenceMs: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') json = true;
    else if (arg === '--timeout') timeoutMs = parseTeamWaitMinutes(args[++index], true) * 60_000;
    else if (arg === '--silence') silenceMs = parseTeamWaitMinutes(args[++index], false) * 60_000;
    else if (team === undefined && !arg.startsWith('--')) team = arg;
    else throw new Error(TEAM_WAIT_USAGE);
  }
  if (team === undefined) throw new Error(TEAM_WAIT_USAGE);
  return { team: teamNameOf(team), timeoutMs: timeoutMs ?? TEAM_WAIT_DEFAULT_TIMEOUT_MINUTES * 60_000, silenceMs, json };
}

/** One line per open question of `omc team wait`; line breaks and quotes in the worker's text are flattened onto the line. */
function formatWaitQuestion(question: TeamWaitQuestion): string {
  const flat = (value: string): string => value.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return `question worker=${flat(question.worker)} message_id=${flat(question.message_id)} text="${flat(question.text).replace(/"/g, "'")}"`;
}

async function handleTeamWait(args: string[], cwd: string): Promise<void> {
  let parsed: TeamWaitArgs;
  try {
    parsed = parseTeamWaitArgs(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  let result: TeamWaitResult;
  try {
    const { waitForTeam } = await import('../../team/team-wait.js');
    result = await waitForTeam(parsed.team, cwd, { timeoutMs: parsed.timeoutMs, silenceMs: parsed.silenceMs });
  } catch (error: unknown) {
    // An unexpected error is reported like any other failure; no stack trace reaches the user.
    result = { ok: false, error: { code: 'wait_failed', message: error instanceof Error ? error.message : String(error) } };
  }
  const { formatWorkerAttention } = await import('../../team/worker-attention.js');
  if (!result.ok) {
    if (parsed.json) console.log(JSON.stringify({ schema_version: '1.0', ok: false, error: result.error }));
    else console.error(result.error.message);
    process.exitCode = 1;
    return;
  }
  if (parsed.json) {
    const workers = result.workers.map((entry) => ({
      worker: entry.worker,
      kind: entry.kind,
      reason: entry.reason,
      since: entry.since,
      task_ids: entry.task_ids,
      new: entry.new,
    }));
    console.log(JSON.stringify({
      schema_version: '1.0',
      ok: true,
      team: result.team,
      instance_id: result.instance_id,
      reason: result.reason,
      at: result.at,
      waited_ms: result.waited_ms,
      tasks: result.tasks,
      workers,
      questions: result.questions,
      next: result.next,
    }));
    return;
  }
  console.log(`team=${result.team} reason=${result.reason} waited=${Math.floor(result.waited_ms / 60_000)}m`);
  const now = Date.parse(result.at);
  for (const entry of result.workers) console.log(formatWorkerAttention(entry, now));
  for (const question of result.questions) console.log(formatWaitQuestion(question));
  if (result.tasks) {
    const counts = result.tasks;
    console.log(`tasks: total=${counts.total} pending=${counts.pending} blocked=${counts.blocked} in_progress=${counts.in_progress} completed=${counts.completed} failed=${counts.failed}`);
  }
  console.log(`next: ${result.next}`);
}

// ---------------------------------------------------------------------------
// Team sleep
// ---------------------------------------------------------------------------

const TEAM_SLEEP_USAGE = 'Usage: omc team sleep <team-name> [--json]';

function parseTeamSleepArgs(args: string[]): { team: string; json: boolean } {
  let team: string | undefined;
  let json = false;
  for (const arg of args) {
    if (arg === '--json') json = true;
    else if (team === undefined && !arg.startsWith('--')) team = arg;
    else throw new Error(TEAM_SLEEP_USAGE);
  }
  if (team === undefined) throw new Error(TEAM_SLEEP_USAGE);
  return { team: teamNameOf(team), json };
}

/** One line per worker: its state, the task it is in the middle of, and whether its conversation can be resumed. */
function sleepWorkerLine(worker: { name: string; stopped: boolean; resumable: boolean }, inProgress: string | undefined): string {
  const state = worker.stopped ? 'stopped' : 'unproven';
  const doing = inProgress ?? 'idle';
  const resume = worker.resumable ? 'conversation can be resumed' : 'starts fresh from its last checkpoint';
  return `${worker.name.padEnd(8)}  ${state}  ${doing.padEnd(18)}  ${resume}`;
}

/** `omc team sleep`: stops the workers of a team and keeps its tasks, reports and worktrees. Exit 0 asleep, 2 refused, 4 partly asleep. */
async function handleTeamSleep(args: string[], cwd: string): Promise<void> {
  const parsed = parseTeamSleepArgs(args);
  if (await refuseFormerLeader(parsed.team, cwd, parsed.json)) return;
  try {
    await sleepTeamCommand(parsed, cwd);
  } catch (error) {
    // An unexpected error is reported like `omc team wait --json` reports one: a JSON error object on stdout with --json.
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) console.log(JSON.stringify(safeJson({ schema_version: '1.0', ok: false, error: { code: 'sleep_failed', message } })));
    else console.error(message);
    process.exitCode = 1;
  }
}

async function sleepTeamCommand(parsed: { team: string; json: boolean }, cwd: string): Promise<void> {
  const { readTeamConfig } = await import('../../team/monitor.js');
  const { teamListTasks } = await import('../../team/team-ops.js');
  const { sleepTeam } = await import('../../team/team-sleep.js');

  const config = await readTeamConfig(parsed.team, cwd);
  const instanceId = config?.instance_id;
  const result = config && instanceId && isValidTeamInstanceId(instanceId)
    ? await sleepTeam(parsed.team, cwd, { instanceId, reason: 'user' })
    : { outcome: 'refused' as const, reason: config ? 'instance_identity_missing' : 'team_not_found', workers: [] };

  if (parsed.json) {
    console.log(JSON.stringify(safeJson({
      schema_version: '1.0',
      team: parsed.team,
      instance_id: instanceId ?? null,
      outcome: result.outcome,
      reason: result.reason ?? null,
      workers: result.workers,
    })));
  } else if (result.outcome === 'refused') {
    console.error(`Team "${parsed.team}" was not put to sleep: ${result.reason ?? 'unknown'}.`);
    if (result.reason === 'earlier_boot') console.error(`Run omc team wake ${parsed.team} first.`);
  } else {
    const tasks = await teamListTasks(parsed.team, cwd);
    if (result.outcome === 'asleep') {
      printSafe(`Team "${parsed.team}" is asleep. Tasks, reports and worktrees are kept.`);
    } else {
      const unproven = result.workers.filter((worker) => !worker.stopped).map((worker) => worker.name);
      printSafe(`Team "${parsed.team}" is only partly asleep. ${unproven.join(', ')} could not be proven stopped. Run omc team sleep ${parsed.team} again, or omc team wake ${parsed.team}.`);
    }
    for (const worker of result.workers) {
      const task = tasks.find((entry) => entry.owner === worker.name && entry.status === 'in_progress');
      printSafe(sleepWorkerLine(worker, task ? `task ${task.id} in progress` : undefined));
    }
    if (result.outcome === 'asleep') printSafe(`Wake it with: omc team wake ${parsed.team}`);
  }
  if (result.outcome === 'refused') process.exitCode = 2;
  else if (result.outcome === 'partial') process.exitCode = 4;
}

// ---------------------------------------------------------------------------
// Team takeover
// ---------------------------------------------------------------------------

const TEAM_TAKEOVER_USAGE = 'Usage: omc team takeover <team-name> [--confirm <id>] [--json]';

function parseTeamTakeoverArgs(args: string[]): { team: string; confirm: string | undefined; json: boolean } {
  let team: string | undefined;
  let confirm: string | undefined;
  let json = false;
  const rest = args[Symbol.iterator]();
  for (let next = rest.next(); !next.done; next = rest.next()) {
    const arg = next.value;
    if (arg === '--json') json = true;
    else if (arg === '--confirm') {
      const value = rest.next();
      if (value.done || value.value.startsWith('--') || confirm !== undefined) throw new Error(TEAM_TAKEOVER_USAGE);
      confirm = value.value;
    } else if (team === undefined && !arg.startsWith('--')) team = arg;
    else throw new Error(TEAM_TAKEOVER_USAGE);
  }
  if (team === undefined) throw new Error(TEAM_TAKEOVER_USAGE);
  return { team: teamNameOf(team), confirm, json };
}

/** The lines that say why a takeover was refused. */
function takeoverRefusalLines(team: string, result: TakeoverTeamResult): string[] {
  switch (result.reason) {
    case 'worker_context':
      return ['Run this from the leader session, not from a worker session.'];
    case 'no_session':
      return ['This command needs the id of the calling Claude session, and the host did not provide one.'];
    case 'no_tmux_pane':
      return ['Run this from a claude session inside tmux, so the workers can move to its window.'];
    case 'caller_pane_is_worker':
      return ['This pane belongs to a team worker. Run this from a claude session in a pane of its own.'];
    case 'tmux_server_mismatch': {
      const attach = result.attach_to;
      return [`The team runs in another tmux server. Attach with: tmux -S ${quoteShellArg(attach?.socket_path ?? '<socket>')} attach -t ${quoteShellArg(attach?.session ?? '<session>')}, start claude there and run this command again.`];
    }
    case 'unsupported_multiplexer':
      return ['The team runs in cmux or herdr; omc team takeover moves tmux panes only.'];
    case 'team_mutation_busy':
      return [`Team "${team}" is changing its workers now. Try again when that change ends.`];
    default:
      return [`Team "${team}" was not taken over: ${result.reason ?? 'unknown'}.`];
  }
}

/** The step a takeover leaves to the user, as the text the output names. Null when there is none. */
function takeoverNextStepText(team: string, next: TakeoverTeamResult['next_step']): string | null {
  switch (next) {
    case 'wake':
      return `omc team wake ${team}`;
    case 'takeover_from_team_server':
      return `run omc team takeover ${team} from a session on the team's tmux server`;
    case 'check_tmux_server':
      return `check the team's tmux server first (its state cannot be read), then run omc team wake ${team}`;
    default:
      return null;
  }
}

/** `omc team takeover`: makes this session the team's leader. Exit 0 taken over, 2 refused, 3 a confirmation is needed, 4 some panes did not go back. */
async function handleTeamTakeover(args: string[], cwd: string): Promise<void> {
  const parsed = parseTeamTakeoverArgs(args);
  const workerIdentity = getTeamWorkerIdentityFromEnv();
  const { takeoverTeam } = await import('../../team/team-takeover.js');
  const result: TakeoverTeamResult = workerIdentity
    ? { outcome: 'refused', reason: 'worker_context', moved_panes: [], messages: [], next_step: null }
    : await takeoverTeam(parsed.team, cwd, {
      sessionId: resolveHostBashSessionId(),
      paneId: ownTmuxPane() ?? null,
      confirm: parsed.confirm,
    });

  if (parsed.json) {
    console.log(JSON.stringify(safeJson({
      schema_version: '1.0',
      team: parsed.team,
      outcome: result.outcome,
      reason: result.reason ?? null,
      previous_leader: result.previous_leader ?? null,
      confirm_token: result.confirm_token ?? null,
      moved_panes: result.moved_panes,
      left_panes: result.left_panes ?? [],
      former_window_kept: result.former_window_kept ?? null,
      messages: result.messages.map((message) => ({
        message_id: message.message_id,
        from_worker: message.from_worker,
        created_at: message.created_at,
        body: message.body,
      })),
      next_step: result.next_step,
      next: takeoverNextStepText(parsed.team, result.next_step),
    })));
  } else if (result.outcome === 'taken_over') {
    printSafe(`Team "${parsed.team}" is led by this session now.`);
    const previous = result.previous_leader;
    if (previous?.session_id && previous.state !== 'none' && previous.state !== 'same') {
      printSafe(`Previous leader: ${previous.session_id.slice(0, 8)} (${previous.state}).`);
    }
    if (result.moved_panes.length > 0) printSafe(`Moved ${result.moved_panes.length} worker pane(s) into this window: ${result.moved_panes.join(', ')}.`);
    if (result.messages.length > 0) {
      printSafe(`Undelivered leader messages (newest ${result.messages.length}; they are not marked read):`);
      for (const message of result.messages) printSafe(`  ${message.from_worker}  ${message.created_at}  ${message.body}`);
    }
    const next = takeoverNextStepText(parsed.team, result.next_step);
    if (next !== null) printSafe(`Next: ${next}`);
    const kept = result.former_window_kept;
    if (kept) printSafe(`Former leader window kept: ${kept}. Close it by hand if nothing else runs in it.`);
  } else if (result.outcome === 'confirm_required') {
    const state = result.previous_leader?.state === 'alive' ? 'alive' : 'unknown';
    const session = result.previous_leader?.session_id?.slice(0, 8) ?? 'unknown';
    printSafe(`Team "${parsed.team}" is led by session ${session} (${state}). Two leaders would give conflicting orders.`);
    printSafe('Ask the user which session should lead. If the user chooses this one, run:');
    printSafe(`omc team takeover ${parsed.team} --confirm ${result.confirm_token ?? 'unknown'}`);
  } else if (result.outcome === 'panes_moved_partially') {
    // The team config still names the former leader: the takeover was not recorded.
    if (result.moved_panes.length > 0) printSafe(`Worker panes in this window: ${result.moved_panes.join(', ')}. The team still names the former leader.`);
    const left = result.left_panes ?? [];
    if (left.length > 0) printSafe(`Worker panes still outside this window: ${left.join(', ')}.`);
    printSafe(`Run omc team takeover ${parsed.team} again to finish the takeover.`);
  } else {
    for (const line of takeoverRefusalLines(parsed.team, result)) console.error(line);
  }
  if (result.outcome === 'taken_over') process.exitCode = 0;
  else if (result.outcome === 'confirm_required') process.exitCode = 3;
  else if (result.outcome === 'panes_moved_partially') process.exitCode = 4;
  else process.exitCode = 2;
}

/**
 * A session that a takeover replaced may not sleep, wake or shut down the team. Prints the refusal (a JSON error object with `json`) and
 * returns true when this session is one.
 */
async function refuseFormerLeader(team: string, cwd: string, json: boolean): Promise<boolean> {
  const { isFormerLeaderSession, leaderMovedMessage } = await import('../../team/team-takeover.js');
  if (!(await isFormerLeaderSession(team, cwd, resolveHostBashSessionId()))) return false;
  const message = leaderMovedMessage(team);
  if (json) console.log(JSON.stringify(safeJson({ schema_version: '1.0', ok: false, error: { code: 'leader_moved', message } })));
  else console.error(message);
  process.exitCode = 2;
  return true;
}

// ---------------------------------------------------------------------------
// Team wake
// ---------------------------------------------------------------------------

const TEAM_WAKE_USAGE = 'Usage: omc team wake <team-name> [--wait <seconds>] [--report] [--json]';
const TEAM_WAKE_RUN_USAGE = 'Usage: omc team wake-run <team-name> [--host-pane <id>]';
const TEAM_REMOTE_EXEC_USAGE = 'Usage: omc team remote-exec <worker home>';
const TEAM_REMOTE_ATTACH_USAGE = 'Usage: omc team remote-attach --spec <file>';
/** Longest wait for the report, and the default wait. */
const TEAM_WAKE_MAX_WAIT_SECONDS = 100;
const TEAM_WAKE_POLL_MS = 500;
/** Exit code of a wake-run that found a wake already running; the waiting caller joins that wake's report. */
const WAKE_IN_PROGRESS_CODE = 4;
const TEAM_WAKE_LOG_FILE = 'wake.log';
const TMUX_PANE_PATTERN = /^%\d+$/;

const WAKE_OUTCOME_LABEL: Record<WakeWorkerOutcome, string> = {
  resumed: 'resumed',
  fresh: 'fresh start',
  not_returned: 'NOT BACK',
  not_attempted: 'not attempted',
};

interface TeamWakeArgs {
  team: string;
  waitSeconds: number;
  report: boolean;
  json: boolean;
}

function parseTeamWakeArgs(args: string[]): TeamWakeArgs {
  let team: string | undefined;
  let waitSeconds = TEAM_WAKE_MAX_WAIT_SECONDS;
  let report = false;
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') json = true;
    else if (arg === '--report') report = true;
    else if (arg === '--wait') {
      const value = args[++index];
      waitSeconds = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!(waitSeconds >= 0 && waitSeconds <= TEAM_WAKE_MAX_WAIT_SECONDS)) throw new Error(TEAM_WAKE_USAGE);
    } else if (team === undefined && !arg.startsWith('--')) team = arg;
    else throw new Error(TEAM_WAKE_USAGE);
  }
  if (team === undefined) throw new Error(TEAM_WAKE_USAGE);
  return { team: teamNameOf(team), waitSeconds, report, json };
}

function parseTeamWakeRunArgs(args: string[]): { team: string; hostPane: string | undefined } {
  let team: string | undefined;
  let hostPane: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--host-pane') {
      const value = args[++index];
      if (value === undefined || !TMUX_PANE_PATTERN.test(value)) throw new Error(TEAM_WAKE_RUN_USAGE);
      hostPane = value;
    } else if (team === undefined && !arg.startsWith('--')) team = arg;
    else throw new Error(TEAM_WAKE_RUN_USAGE);
  }
  if (team === undefined) throw new Error(TEAM_WAKE_RUN_USAGE);
  return { team: teamNameOf(team), hostPane };
}

/** A session started in a borrowed pane or window carries `CLAUDE_JOB_DIR`. */
function isBorrowedSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDE_JOB_DIR ?? '').trim() !== '';
}

/**
 * The tmux pane this session owns. A session in a borrowed pane has none: `CLAUDE_JOB_DIR` marks one, and in doubt the pane counts
 * as borrowed. The borrowed-pane helper is not in this tree yet, so no other evidence is read.
 */
function ownTmuxPane(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isBorrowedSession(env)) return undefined;
  const pane = (env.TMUX_PANE ?? '').trim();
  return TMUX_PANE_PATTERN.test(pane) ? pane : undefined;
}

/**
 * Without its own pane, wake-run gets no tmux variables, so it cannot take a borrowed pane or window as the leader's. The cmux surface
 * stays for a cmux team that is not borrowed: its helpers are driven through that surface, and cmux is detected from it.
 */
function wakeRunEnv(hostPane: string | undefined, cmuxTeam: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (hostPane === undefined) {
    delete env.TMUX;
    delete env.TMUX_PANE;
    if (!(cmuxTeam && !isBorrowedSession())) delete env.CMUX_SURFACE_ID;
  }
  return env;
}

/**
 * The owner of the wake the team is recorded as running: 'live' or 'dead'; null when no wake is recorded. Before a wake claims the sleep
 * (a leader resume comes first), the unfinished wake report names the process that began the wake.
 */
async function wakeOwnerState(cwd: string, team: string): Promise<'live' | 'dead' | null> {
  const { readTeamConfig } = await import('../../team/monitor.js');
  const { isProcessIdentityDead } = await import('../../team/team-owner-epoch.js');
  const { readWakeReport } = await import('../../team/team-wake.js');
  const sleep = (await readTeamConfig(team, cwd))?.sleep;
  if (sleep?.phase === 'waking') return isProcessIdentityDead(sleep.owner) ? 'dead' : 'live';
  // A report written before owners were recorded has none, and is not read as a live wake.
  const report = readWakeReport(cwd, team);
  if (report === null || report.finished_at !== null || !report.owner) return null;
  return isProcessIdentityDead(report.owner) ? 'dead' : 'live';
}

type WakeWait =
  | { kind: 'finished'; report: WakeReport }
  /** The wake ended before it finished: its owner died, or the wake-run that started it exited. The report is the unfinished one. */
  | { kind: 'stopped'; report: WakeReport | null }
  | { kind: 'exited'; code: number; report: null }
  | { kind: 'timed_out'; report: WakeReport | null };

/**
 * Whether a report belongs to the wait that reads it. A finished one must have finished at or after `since`. A running one is the
 * joined wake's, or must have started at or after `since`; a report an earlier wake left is not awaited.
 */
function isAwaitedReport(report: WakeReport, since: number, joined: boolean): boolean {
  if (report.finished_at !== null) return Date.parse(report.finished_at) >= since;
  return joined || Date.parse(report.started_at) >= since;
}

/**
 * Polls the wake report until the wake finished, stopped without finishing, a wake-run exited with a code other than "already in
 * progress", or `waitMs` is over. `joined` is a wait on a wake already running; a wake-run that answers "already in progress" makes
 * the wait joined too, since the report to await is then the running wake's.
 */
async function waitForWake(
  cwd: string,
  team: string,
  since: number,
  joined: boolean,
  waitMs: number,
  exitCode: () => number | null,
): Promise<WakeWait> {
  const { readWakeReport } = await import('../../team/team-wake.js');
  const deadline = Date.now() + waitMs;
  for (;;) {
    const code = exitCode();
    const awaitingRunning = joined || code === WAKE_IN_PROGRESS_CODE;
    const ownerDead = awaitingRunning && (await wakeOwnerState(cwd, team)) === 'dead';
    const read = readWakeReport(cwd, team);
    const report = read !== null && isAwaitedReport(read, since, awaitingRunning) ? read : null;
    if (report !== null && report.finished_at !== null) return { kind: 'finished', report };
    if (ownerDead) return { kind: 'stopped', report };
    if (code !== null && code !== WAKE_IN_PROGRESS_CODE) {
      return report === null ? { kind: 'exited', code, report: null } : { kind: 'stopped', report };
    }
    if (Date.now() >= deadline) return { kind: 'timed_out', report };
    await new Promise((resolve) => setTimeout(resolve, TEAM_WAKE_POLL_MS));
  }
}

/** Starts `omc team wake-run` detached, with its output appended to the team's wake log. */
function spawnWakeRun(
  cwd: string,
  team: string,
  cmuxTeam: boolean,
  onExit: (code: number) => void,
): { logPath: string; offset: number } {
  const logPath = join(teamStateRoot(cwd, team), TEAM_WAKE_LOG_FILE);
  const offset = existsSync(logPath) ? statSync(logPath).size : 0;
  const hostPane = ownTmuxPane();
  const args = [process.argv[1], 'team', 'wake-run', team, ...(hostPane === undefined ? [] : ['--host-pane', hostPane])];
  const log = openSync(logPath, 'a');
  try {
    const child: ChildProcess = spawn(process.execPath, args, {
      cwd,
      env: wakeRunEnv(hostPane, cmuxTeam),
      detached: true,
      stdio: ['ignore', log, log],
      windowsHide: true,
    });
    child.once('exit', (code) => onExit(code ?? 2));
    child.once('error', () => onExit(2));
    child.unref();
  } finally {
    closeSync(log);
  }
  return { logPath, offset };
}

function logLinesSince(logPath: string, offset: number): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath).subarray(offset).toString('utf8').split('\n').map((line) => line.trimEnd()).filter((line) => line.length > 0);
}

function isBackOutcome(outcome: WakeWorkerOutcome): boolean {
  return outcome === 'resumed' || outcome === 'fresh';
}

/** The reason of a helper, with its original cause in brackets beside it; a cause that repeats the reason is not shown. */
function wakeReasonText(worker: WakeReportWorker): string | null {
  if (worker.cause === undefined || worker.cause === worker.reason) return worker.reason;
  return worker.reason === null ? worker.cause : `${worker.reason} (${worker.cause})`;
}

/** One line per helper: its outcome, the task it was in, and why it is not back or what it last saved. */
function wakeWorkerLine(worker: WakeReportWorker): string {
  const task = worker.task_id === null
    ? 'no task'
    : `task ${worker.task_id}${worker.task_subject === null ? '' : ` "${worker.task_subject}"`}`;
  const saved = worker.last_saved === null
    ? null
    : `last saved: ${worker.last_saved}${worker.last_saved_at === null ? '' : ` (${clockOf(worker.last_saved_at)})`}`;
  const detail = [wakeReasonText(worker), saved].filter((part): part is string => part !== null).join('  ');
  return `${worker.name.padEnd(8)}  ${WAKE_OUTCOME_LABEL[worker.outcome].padEnd(14)}  ${task.padEnd(22)}  ${detail}`.trimEnd();
}

/**
 * One line for a helper's missing launch variables: the names only, never their values. A list the runtime reported is stated as fact. A row
 * with no reported list is unchecked: a helper that came back may be without the names this process lacks, and that is all the line says.
 */
function missingEnvLine(worker: WakeReportWorker): string | null {
  if (worker.missing_env.length === 0) return null;
  const names = worker.missing_env.join(', ');
  if (worker.missing_env_checked !== true) {
    return isBackOutcome(worker.outcome) ? `${worker.name} may be without ${names}.` : null;
  }
  return isBackOutcome(worker.outcome) ? `${worker.name} started without ${names}.` : `${worker.name} needs ${names}.`;
}

/**
 * What a wake's advice relies on: whether another terminal can supply a helper's variables (tmux on POSIX), and for each container helper,
 * the names its run passes with `-e`. A host helper has no entry.
 */
interface WakeAdviceContext {
  fromTerminal: boolean;
  containerRunNames: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Advice lines for the helpers whose reported list names variables. A name a helper on the host lacks, or a container helper's name that its run
 * passes with `-e`, is for a terminal: one line names all of them, so one terminal that holds them all can serve the wake, and it is given only
 * with `fromTerminal`. A name a container run does not pass is added to OMC_TEAM_CONTAINER_ENV instead, whatever the terminal; the team is then
 * shut down and started again from a terminal that has the name, since a live team cannot be started again. Helpers that came
 * back need a sleep first, and a sleep stops every helper; unchecked rows get no advice. A container name needs a shutdown, which removes the
 * team's tasks, so that case gives one line with every name and replaces the sleep, wake and retry advice.
 */
function missingEnvAdvice(
  team: string,
  workers: WakeReportWorker[],
  context: WakeAdviceContext,
): { lines: string[]; restart: boolean } {
  const checked = workers.filter((worker) => worker.missing_env_checked === true);
  const notPassed = (worker: WakeReportWorker, name: string): boolean => {
    const passed = context.containerRunNames.get(worker.name);
    return passed !== undefined && !passed.has(name);
  };
  const terminal: Array<{ worker: WakeReportWorker; names: string[] }> = context.fromTerminal
    ? checked.flatMap((worker) => {
      const names = worker.missing_env.filter((name) => !notPassed(worker, name));
      return names.length > 0 ? [{ worker, names }] : [];
    })
    : [];
  const containerNames = [...new Set(checked.flatMap((worker) => worker.missing_env.filter((name) => notPassed(worker, name))))];
  if (containerNames.length > 0) {
    const names = [...new Set([...terminal.flatMap((entry) => entry.names), ...containerNames])].join(', ');
    return {
      lines: [
        `To keep the team's tasks, let them finish and read their results before you run omc team shutdown ${team} --force, which stops every helper and removes the team's tasks. `
        + `Then start the team again with ${containerNames.join(', ')} added to OMC_TEAM_CONTAINER_ENV, from a terminal that has ${names}.`,
      ],
      restart: true,
    };
  }
  const lines: string[] = [];
  if (terminal.length > 0) {
    const names = [...new Set(terminal.flatMap((entry) => entry.names))].join(', ');
    lines.push(terminal.some((entry) => isBackOutcome(entry.worker.outcome))
      ? `Run omc team sleep ${team} (this stops every helper), then omc team wake ${team} from a terminal that has ${names} and every other variable your helpers use.`
      : `Run omc team wake ${team} from a terminal that has ${names}.`);
  }
  return { lines, restart: false };
}

function wakeReportLines(report: WakeReport, context: WakeAdviceContext): string[] {
  const back = report.workers.filter((worker) => isBackOutcome(worker.outcome)).length;
  const lines = [
    `Team "${report.team}": ${back} of ${report.workers.length} workers are back.`,
    ...report.workers.map(wakeWorkerLine),
    ...report.workers.flatMap((worker) => missingEnvLine(worker) ?? []),
  ];
  const advice = missingEnvAdvice(report.team, report.workers, context);
  lines.push(...advice.lines);
  if (back < report.workers.length && !advice.restart) lines.push(`Retry the missing workers with: omc team wake ${report.team}`);
  if (report.error !== null) lines.push(`Error: ${report.error}`);
  if (report.leader === 'waiting' || report.leader === 'unknown') lines.push('The leader may be waiting for an answer.');
  // The attach text has one command per line; printed as one line, the newline would be escaped and the command could not be copied.
  if (report.attach !== null) lines.push(...report.attach.split('\n'));
  return lines;
}

interface WakeOutput {
  code: 0 | 2 | 4;
  report: WakeReport | null;
  lines: string[];
}

function reportOutput(report: WakeReport, context: WakeAdviceContext): WakeOutput {
  const allBack = report.workers.every((worker) => isBackOutcome(worker.outcome));
  const someBack = report.workers.some((worker) => isBackOutcome(worker.outcome));
  // A failed wake that brought a helper back is partly done (4), as the wake-run exits; one that brought none is refused (2).
  const code: WakeOutput['code'] = report.error !== null ? (someBack ? 4 : 2) : allBack ? 0 : 4;
  return { code, report, lines: wakeReportLines(report, context) };
}

function stillWakingLine(team: string, report: WakeReport | null): string {
  const done = report === null ? null : report.workers.filter((worker) => worker.outcome !== 'not_attempted').length;
  const progress = report === null || done === null ? 'Still waking' : `Still waking: ${done} of ${report.workers.length} workers done`;
  return `${progress}. Run: omc team wake ${team} --report --wait ${TEAM_WAKE_MAX_WAIT_SECONDS}`;
}

/** A wake that stopped before it finished: the report it left, and where to continue. Exit 4. */
function stoppedOutput(team: string, report: WakeReport | null, context: WakeAdviceContext): WakeOutput {
  const lines = report === null ? [] : wakeReportLines(report, context);
  return { code: 4, report, lines: [...lines, `The wake stopped before it finished. Run omc team wake ${team} to continue.`] };
}

function emitWake(parsed: TeamWakeArgs, output: WakeOutput): void {
  if (parsed.json) {
    console.log(JSON.stringify(safeJson({
      schema_version: '1.0',
      team: parsed.team,
      code: output.code,
      report: output.report,
      message: output.lines.join('\n'),
    })));
  } else {
    for (const line of output.lines) printSafe(line);
  }
  process.exitCode = output.code;
}

/**
 * `omc team wake <team-name>`: starts a detached `wake-run` and waits for its report. A wake already running is joined instead of
 * started again. `--report` reads the last report, or waits for a wake that is running. Exit 0 all back, 2 refused, 4 some not back or still waking.
 */
async function handleTeamWake(args: string[], cwd: string): Promise<void> {
  const parsed = parseTeamWakeArgs(args);
  // `--report` reads the last report, or waits for a wake that is running, so a replaced session may read it.
  if (!parsed.report && await refuseFormerLeader(parsed.team, cwd, parsed.json)) return;
  try {
    await wakeTeamCommand(parsed, cwd);
  } catch (error) {
    // An unexpected error is reported like `omc team sleep --json` reports one: a JSON error object on stdout with --json.
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) console.log(JSON.stringify(safeJson({ schema_version: '1.0', ok: false, error: { code: 'wake_failed', message } })));
    else console.error(message);
    process.exitCode = 1;
  }
}

async function wakeTeamCommand(parsed: TeamWakeArgs, cwd: string): Promise<void> {
  const { readTeamConfig } = await import('../../team/monitor.js');
  const { realignManifestOnMismatch } = await import('../../team/team-relocate.js');
  // An interrupted host rebind leaves the manifest on the new server while the config names the old one; the read below refuses that pair.
  await realignManifestOnMismatch(parsed.team, cwd);
  const config = await readTeamConfig(parsed.team, cwd);
  if (!config) {
    emitWake(parsed, { code: 2, report: null, lines: [`Team "${parsed.team}" is not active.`] });
    return;
  }

  // Advice to wake from another terminal helps only where the helpers get the values of the wake's shell: tmux on POSIX. cmux and herdr
  // do not carry those values into a helper's launch, and native Windows refuses the recovery.
  const { providerForTeamTarget } = await import('../../team/tmux-session.js');
  const fromTerminal = process.platform !== 'win32' && providerForTeamTarget(config.tmux_session) === 'tmux';
  const { containerRunEnvNames, isContainerLaunch } = await import('../../team/container-launch.js');
  const containerRunNames = new Map<string, Set<string>>();
  for (const worker of config.workers) {
    const descriptor = worker.launch_descriptor;
    if (descriptor !== undefined && isContainerLaunch(descriptor, config.name, worker.name, config.leader_cwd ?? cwd)) {
      containerRunNames.set(worker.name, containerRunEnvNames(descriptor.args));
    }
  }
  const adviceContext: WakeAdviceContext = { fromTerminal, containerRunNames };
  const waiting = (await wakeOwnerState(cwd, parsed.team)) === 'live';
  const waitMs = parsed.waitSeconds * 1000;
  if (parsed.report) {
    // While a wake runs, only the report it writes counts; an earlier wake's report is not the one awaited.
    const wait = await waitForWake(cwd, parsed.team, waiting ? Date.now() : 0, waiting, waiting ? waitMs : 0, () => null);
    if (wait.kind === 'finished') emitWake(parsed, reportOutput(wait.report, adviceContext));
    else if (wait.kind === 'stopped') emitWake(parsed, stoppedOutput(parsed.team, wait.report, adviceContext));
    else if (waiting) emitWake(parsed, { code: 4, report: wait.report, lines: [stillWakingLine(parsed.team, wait.report)] });
    else if (wait.report === null) emitWake(parsed, { code: 2, report: null, lines: [`No wake has run for team "${parsed.team}".`] });
    else emitWake(parsed, stoppedOutput(parsed.team, wait.report, adviceContext));
    return;
  }

  const since = Date.now();
  let exitCode: number | null = null;
  let spawned: { logPath: string; offset: number } | null = null;
  if (!waiting) {
    spawned = spawnWakeRun(cwd, parsed.team, config.tmux_session.startsWith('cmux:'), (code) => { exitCode = code; });
  }
  const wait = await waitForWake(cwd, parsed.team, since, waiting, waitMs, () => exitCode);
  if (wait.kind === 'finished') {
    emitWake(parsed, reportOutput(wait.report, adviceContext));
  } else if (wait.kind === 'stopped') {
    emitWake(parsed, stoppedOutput(parsed.team, wait.report, adviceContext));
  } else if (wait.kind === 'exited') {
    // Nothing was written: the wake-run refused, or the team was already awake. Its message is in the wake log.
    const logged = spawned === null ? [] : logLinesSince(spawned.logPath, spawned.offset);
    const fallback = wait.code === 0 ? `Team "${parsed.team}" is already awake.` : `Team "${parsed.team}" could not be woken.`;
    emitWake(parsed, { code: wait.code === 0 ? 0 : 2, report: null, lines: logged.length > 0 ? logged : [fallback] });
  } else {
    emitWake(parsed, { code: 4, report: wait.report, lines: [stillWakingLine(parsed.team, wait.report)] });
  }
}

/**
 * The socket of the tmux server this session runs on. `wakeRunEnv` keeps `TMUX` only with a host pane, so the socket is read only when a
 * move into that pane needs it.
 */
function hostSocketPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const socket = (env.TMUX ?? '').split(',')[0]?.trim();
  return socket ? socket : undefined;
}

/** `omc team remote-exec <worker home>`: hidden, run in the tmux session of a remote worker on this host. */
async function handleTeamRemoteExec(args: string[]): Promise<void> {
  const [home, ...rest] = args;
  if (home === undefined || rest.length > 0) {
    console.error(TEAM_REMOTE_EXEC_USAGE);
    process.exitCode = 1;
    return;
  }
  const { runRemoteExec } = await import('../../team/remote-exec.js');
  await runRemoteExec(home);
}

/** `omc team remote-attach --spec <file>`: hidden, the panel program of a remote worker. It ends the process with the code of the run. */
async function handleTeamRemoteAttach(args: string[], cwd: string): Promise<void> {
  const [flag, specPath, ...rest] = args;
  if (flag !== '--spec' || specPath === undefined || rest.length > 0) {
    console.error(TEAM_REMOTE_ATTACH_USAGE);
    process.exitCode = 1;
    return;
  }
  const { runRemoteAttach } = await import('../../team/remote-attach.js');
  // The sync may run after the screen has ended; the process ends once it has, so the code is set and the process is not forced to end.
  // The panel runs in the worker's worktree, which holds no team state of its own. The team state is the leader's, and the panel's
  // environment names the leader's directory.
  process.exitCode = await runRemoteAttach(specPath, process.env.OMC_TEAM_LEADER_CWD || cwd);
}

/** `omc team wake-run <team-name> [--host-pane <id>]`: the hidden detached process `omc team wake` starts; it runs the wake. */
async function handleTeamWakeRun(args: string[], cwd: string): Promise<void> {
  const parsed = parseTeamWakeRunArgs(args);
  const { wakeTeam } = await import('../../team/team-wake.js');
  const host = parsed.hostPane === undefined ? undefined : { paneId: parsed.hostPane, socketPath: hostSocketPath() };
  const result = await wakeTeam(parsed.team, cwd, host === undefined ? {} : { host });
  printSafe(result.message);
  process.exitCode = result.code;
}

// ---------------------------------------------------------------------------
// Team shutdown
// ---------------------------------------------------------------------------

/**
 * The manual steps for a preserved shutdown. A starting worker with no recorded pane may still have a live pane, and the code cannot
 * prove it does not: its steps end with the removal of the team state folder. The other preserved workers are named too, since removing
 * the folder would drop their records as well. A preserved shutdown does not finish any remote worker, so each remote worker is named with
 * its copy, whether or not it is preserved: its work must be fetched before the folder is removed. Empty when neither applies.
 */
function unrecordedStartingPaneAdvice(config: TeamConfig, cwd: string, teamName: string, preserved: string[]): string {
  const names = config.workers
    .filter((worker) => preserved.includes(worker.name) && worker.operational_state === 'starting' && !worker.pane_id)
    .map((worker) => worker.name);
  const remoteCopies = config.workers.flatMap((worker) => worker.remote
    ? [`${worker.name} on ${worker.remote.host}, copy in remote-workers/${worker.remote.worker_id} on ${worker.remote.host}`]
    : []);
  if (names.length === 0 && remoteCopies.length === 0) return '';
  const steps: string[] = [];
  if (names.length > 0) {
    steps.push(`Starting worker(s) without a recorded pane: ${names.join(', ')}. Their pane may still be alive in tmux session ${config.tmux_session}. `
      + 'Check that session, close the pane by hand, keep the worktree.');
    const others = preserved.filter((name) => !names.includes(name));
    if (others.length > 0) steps.push(`Stop the other preserved worker(s) ${others.join(', ')} by hand too.`);
  }
  if (remoteCopies.length > 0) {
    steps.push(`Remote worker(s) not finished: ${remoteCopies.join('; ')}. Fetch their work from the host before the team state folder is removed: `
      + 'this shutdown did not fetch it, and remote.json in that folder is the only record of the copy.');
  }
  if (names.length > 0) steps.push(`Then remove the team state folder ${canonicalTeamStateRoot(cwd, teamName)}.`);
  return `\n${steps.join(' ')}`;
}

async function handleTeamShutdown(teamName: string, cwd: string, force: boolean): Promise<void> {
  const { readTeamConfig } = await import('../../team/monitor.js');
  const { shutdownTeamV2, cleanupStaleReservations } = await import('../../team/runtime-v2.js');
  
  // Attempt to clean up any stale reservations from dead processes first
  try {
    await cleanupStaleReservations(teamName, cwd);
  } catch (error) {
    // Best-effort cleanup; proceed with shutdown attempt
  }
  
  const config = await readTeamConfig(teamName, cwd);
  
  // If team doesn't exist, report cleanly without error (like team status)
  if (!config) {
    // With the state gone, no shutdown is left to release the team's spend reservation.
    const { releaseTeamStartOf } = await import('../../features/usage-ledger/index.js');
    // The team state is not under this directory: only the reservation of the state root of this directory is released.
    await releaseTeamStartOf(getOmcRoot(replanStateAnchor(cwd)), { teamStateRoot: canonicalTeamOmcRoot(cwd), teamName });
    console.log(`No team state found for ${teamName}`);
    return;
  }
  
  const instanceId = config.instance_id;
  if (!instanceId || !isValidTeamInstanceId(instanceId)) {
    // Team exists but has no valid instance ID - this shouldn't happen in normal operation
    console.log(`Team ${teamName} has no valid instance ID; no shutdown needed`);
    return;
  }
  
  const shutdown = await shutdownTeamV2(teamName, cwd, {
    instanceId,
    force,
    timeoutMs: force ? 0 : 30_000,
    closedBy: 'command',
  }).catch(async (error: unknown): Promise<never> => {
    const message = error instanceof Error ? error.message : String(error);
    const next = await blockedShutdownAdvice(message, config, teamName, cwd);
    throw next === '' ? error : new Error(`${message}\n${next}`);
  });
  if (shutdown.outcome !== 'cleaned') {
    const detail = shutdown.outcome === 'preserved'
      ? `${shutdown.reason}:${shutdown.workers.join(',')}`
      : `${shutdown.reason}:${shutdown.detail}`;
    const advice = shutdown.outcome === 'preserved' ? unrecordedStartingPaneAdvice(config, cwd, teamName, shutdown.workers) : '';
    throw new Error(`Team shutdown ${shutdown.outcome}: ${detail}${advice}`);
  }
  console.log(`Team shutdown complete: ${teamName}`);
}

/**
 * The `omc team api` command for a person at a terminal. The CLI cannot know that terminal's shell, so on Windows both forms are
 * given, each named by its shell, as recoverWorkerInstruction does. Elsewhere the bash form is the only one.
 */
function terminalTeamApiCommand(operation: string, input: Record<string, unknown>): string {
  const bash = formatOmcTeamApiCommand(operation, input, 'bash');
  if (process.platform !== 'win32') return bash;
  return `in bash: ${bash}; in PowerShell: ${formatOmcTeamApiCommand(operation, input, 'powershell')}`;
}

/**
 * The next step when the task gate refuses a shutdown while a remote worker still holds an in_progress task. Its panel may have stopped,
 * so recover-worker comes first and --force is not suggested. Empty for any other refusal and for a team with no such worker.
 */
async function blockedShutdownAdvice(message: string, config: TeamConfig, teamName: string, cwd: string): Promise<string> {
  if (!message.startsWith('shutdown_gate_blocked:')) return '';
  const remoteWorkers = config.workers.flatMap((worker) => worker.remote === undefined ? [] : [{ name: worker.name, host: worker.remote.host }]);
  if (remoteWorkers.length === 0) return '';
  const { teamListTasks } = await import('../../team/team-ops.js');
  const tasks = await teamListTasks(teamName, cwd);
  const steps = remoteWorkers.flatMap((worker) => {
    const ids = tasks.filter((task) => task.owner === worker.name && task.status === 'in_progress').map((task) => task.id);
    if (ids.length === 0) return [];
    const recover = terminalTeamApiCommand('recover-worker', { team_name: teamName, worker: worker.name });
    return [`Remote worker ${worker.name} on ${worker.host} still has in_progress task(s) ${ids.join(', ')}. `
      + `If its panel is not running, run: ${recover}, then run omc team shutdown ${teamName} again.`];
  });
  return terminalLines(steps.join('\n'));
}

const TEAM_RETRY_USAGE = 'Usage: omc team retry <team-name> <task-id> [--worker <name>] [--model <id>] [--effort <level>] [--override "<reason>"]';
const TEAM_RETRY_VALUE_FLAGS = new Set(['--worker', '--model', '--effort', '--override']);

interface TeamRetryArgs {
  team: string;
  task: string;
  worker?: string;
  model?: string;
  effort?: string;
  override?: string;
}

function parseTeamRetryArgs(args: string[]): TeamRetryArgs {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (!TEAM_RETRY_VALUE_FLAGS.has(arg)) throw new Error(TEAM_RETRY_USAGE);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(TEAM_RETRY_USAGE);
    flags.set(arg, value);
  }
  const [team, task, ...extra] = positional;
  if (team === undefined || task === undefined || extra.length > 0 || !TASK_ID_SAFE_PATTERN.test(task)) {
    throw new Error(TEAM_RETRY_USAGE);
  }
  return {
    team: teamNameOf(team),
    task,
    worker: flags.get('--worker'),
    model: flags.get('--model'),
    effort: flags.get('--effort'),
    override: flags.get('--override'),
  };
}

async function handleTeamRetry(args: string[], cwd: string): Promise<void> {
  const parsed = parseTeamRetryArgs(args);
  const result = await retryTeamTask({
    teamName: parsed.team,
    cwd,
    taskId: parsed.task,
    worker: parsed.worker,
    model: parsed.model,
    reasoningEffort: parsed.effort,
    overrideReason: parsed.override,
  });
  if (!result.ok) {
    console.error(terminalText(teamCommandErrorText(result.error, result.context)));
    process.exitCode = 1;
    return;
  }
  const model = result.model === null ? '' : `, model ${result.model}`;
  printSafe(`Task ${result.taskId} is running again on ${result.worker} (attempt ${result.attempt}${model}).`);
}

// ---------------------------------------------------------------------------
// Team list and show
// ---------------------------------------------------------------------------

const CLOSED_BY_TEXT: Record<TeamClosedBy, string> = {
  command: 'by omc team shutdown',
  'leader-session-ended': 'the leader session ended',
  api: 'by the team API',
  mcp: 'by the MCP team server',
  'runtime-exit': 'the runtime exited',
  unknown: 'reason not recorded',
};

/** Prints through terminalText: names and records come from disk and may hold terminal controls. */
function printSafe(line: string): void {
  console.log(terminalText(line));
}

/** Terminal-safe text that keeps its line breaks: terminalText escapes a line break too, so each line is made safe on its own. */
function terminalLines(text: string): string {
  return text.split('\n').map(terminalText).join('\n');
}

/**
 * JSON keeps its structure, and its line breaks (a CRLF pair whole) and tabs, which JSON escapes itself; every other run of
 * characters in a string value is made safe like the text output.
 */
function safeJson(value: unknown): unknown {
  // The capturing group makes the odd parts the breaks and tabs, kept as they are; the even parts are made safe.
  if (typeof value === 'string') {
    return value.split(/(\r\n|[\n\t])/).map((part, index) => (index % 2 === 1 ? part : terminalText(part))).join('');
  }
  if (Array.isArray(value)) return value.map(safeJson);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safeJson(item)]));
  }
  return value;
}

function localTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function describeTasks(record: TeamHistoryRecord): string {
  const counts = new Map<string, number>();
  for (const task of record.tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
  const parts = [...counts].map(([status, count]) => `${count} ${status}`).join(', ');
  const total = record.tasks.length + record.tasks_omitted;
  return `${total} tasks${parts ? `: ${parts}` : ''}`;
}

function openLine(team: LocalTeam): string {
  return `  ${team.team_name}  ${team.config.worker_count} workers  since ${localTime(team.created_at)}  ${team.cwd}`;
}

function closedLine(record: TeamHistoryRecord): string {
  const reason = CLOSED_BY_TEXT[record.closed_by] ?? CLOSED_BY_TEXT.unknown;
  return `  ${record.team_name}  ${describeTasks(record)}  closed ${localTime(record.closed_at)} (${reason}${record.forced ? ', forced' : ''})`;
}

async function handleTeamList(args: string[], cwd: string): Promise<void> {
  const unknown = args.filter((arg) => arg !== '--all' && arg !== '--json');
  if (unknown.length > 0) throw new Error(`Unknown option for omc team list: ${unknown.join(' ')}\nUsage: omc team list [--all] [--json]`);
  const { readLocalTeams } = await import('../../team/local-teams.js');
  const { listTeamHistory } = await import('../../team/team-history.js');
  const read = await readLocalTeams({ cwd });
  // A record of a team that is still open (its shutdown could not finish) is listed only as open.
  const openIds = new Set(read.teams.map((team) => team.instance_id));
  const closedAll = listTeamHistory(cwd).filter((record) => !openIds.has(record.instance_id));
  const closed = args.includes('--all') ? closedAll : closedAll.slice(0, CLOSED_LIST_LIMIT);
  if (args.includes('--json')) {
    console.log(JSON.stringify(safeJson({
      open: read.teams.map((team) => ({
        instance_id: team.instance_id,
        team_name: team.team_name,
        cwd: team.cwd,
        created_at: team.created_at,
        worker_count: team.config.worker_count,
      })),
      unreadable: read.unreadable,
      closed,
      closed_total: closedAll.length,
    }), null, 2));
    return;
  }
  printSafe('open');
  if (read.teams.length === 0) printSafe('  none');
  for (const team of read.teams) printSafe(openLine(team));
  if (read.unreadable.length > 0) {
    printSafe('unreadable');
    for (const entry of read.unreadable) printSafe(`  ${entry.team_name}  ${entry.cwd}  ${entry.reason}`);
  }
  if (closedAll.length > 0) {
    printSafe(closed.length === closedAll.length
      ? `closed (${closedAll.length})`
      : `closed (${closed.length} of ${closedAll.length}, --all shows the rest)`);
    for (const record of closed) printSafe(closedLine(record));
  }
}

async function handleTeamShow(args: string[], cwd: string): Promise<void> {
  const positional = args.filter((arg) => !arg.startsWith('--'));
  const nameOrId = positional[0];
  const unknown = args.filter((arg) => arg.startsWith('--') && arg !== '--json');
  if (!nameOrId || positional.length > 1 || unknown.length > 0) throw new Error('Usage: omc team show <team-name|instance-id> [--json]');
  const json = args.includes('--json');
  const { readLocalTeams } = await import('../../team/local-teams.js');
  const { readTeamHistory } = await import('../../team/team-history.js');
  const { teams } = await readLocalTeams({ cwd });
  // readTeamHistory returns every match, newest first. Each name is read at most once, and only when its closed records are needed.
  const closedByName = new Map<string, TeamHistoryRecord[]>();
  const closedOf = (key: string): TeamHistoryRecord[] => {
    let records = closedByName.get(key);
    if (!records) {
      records = readTeamHistory(cwd, key);
      closedByName.set(key, records);
    }
    return records;
  };
  const lookup = (key: string): { open: LocalTeam[]; closed: () => TeamHistoryRecord[] } => ({
    open: teams.filter((team) => team.team_name === key || team.instance_id === key),
    closed: () => closedOf(key),
  });
  // The name as typed or the instance id decides first; the name the runtime stores it under only when that finds nothing.
  const typedMatch = lookup(nameOrId);
  const found = typedMatch.open.length > 0 || typedMatch.closed().length > 0 ? typedMatch : lookup(teamNameOf(nameOrId));
  const matchingOpen = found.open;
  // The project a directory belongs to: its git top level, or the directory itself outside git.
  const projectOf = (directory: string): string => safeRealpath(getGitTopLevel(directory) ?? directory);
  const sameProject = (team: LocalTeam): boolean => projectOf(team.cwd) === projectOf(cwd);
  const printOpen = (team: LocalTeam, here: boolean): void => {
    if (json) {
      console.log(JSON.stringify(safeJson({ state: 'open', team_name: team.team_name, instance_id: team.instance_id, cwd: team.cwd }), null, 2));
      return;
    }
    const where = here ? '' : ` (run it in ${team.cwd})`;
    printSafe(`The team is still open: omc team status ${team.team_name}${where}`);
  };
  // Order: an open team of this project, the closed record of this project, an open team of another project.
  const openHere = matchingOpen.find(sameProject);
  if (openHere) {
    printOpen(openHere, true);
    return;
  }
  const matches = found.closed();
  if (matches.length === 0) {
    const openElsewhere = matchingOpen[0];
    if (openElsewhere) {
      printOpen(openElsewhere, false);
      return;
    }
    throw new Error(`No open or closed team named ${nameOrId} in this project.`);
  }
  const [newest, ...older] = matches;
  const olderIds = older.map((record) => record.instance_id);
  if (json) {
    console.log(JSON.stringify(safeJson({ state: 'closed', record: newest, older_instance_ids: olderIds }), null, 2));
    return;
  }
  printSafe(`team=${newest.team_name} instance_id=${newest.instance_id} closed=${localTime(newest.closed_at)} closed_by=${newest.closed_by} forced=${String(newest.forced)}`);
  printSafe(`cwd=${newest.cwd} created=${localTime(newest.created_at)}`);
  printSafe(`workers: total=${newest.workers.length}`);
  for (const worker of newest.workers) {
    printSafe(`  worker=${worker.name} role=${worker.role} provider=${worker.provider ?? 'n/a'} branch=${worker.branch ?? 'n/a'} retired_at=${worker.retired_at ? localTime(worker.retired_at) : 'n/a'}`);
  }
  printSafe(`tasks: ${describeTasks(newest)}`);
  for (const task of newest.tasks) {
    printSafe(`  task=${task.id} status=${task.status} title=${JSON.stringify(task.title)} worker=${task.worker ?? 'n/a'} branch=${task.branch ?? 'n/a'} commit=${task.commit ?? 'n/a'} completed_at=${task.completed_at ? localTime(task.completed_at) : 'n/a'} outcome=${task.outcome ?? 'n/a'}`);
  }
  if (newest.tasks_omitted > 0) printSafe(`  ${newest.tasks_omitted} more tasks are not in the record`);
  if (older.length > 0) printSafe(`${older.length} older teams with this name: ${olderIds.join(', ')}`);
}

// ---------------------------------------------------------------------------
// Team release (one worker)
// ---------------------------------------------------------------------------

const RELEASE_USAGE = 'Usage: omc team release <team-name> <worker> [--force]';

async function handleTeamRelease(args: string[], cwd: string): Promise<void> {
  const flags = args.filter((arg) => arg.startsWith('--'));
  const positional = args.filter((arg) => !arg.startsWith('--'));
  if (positional.length !== 2 || flags.some((flag) => flag !== '--force')) {
    console.error(RELEASE_USAGE);
    process.exitCode = 1;
    return;
  }
  const [typedTeam, workerName] = positional;
  const teamName = teamNameOf(typedTeam);
  const force = flags.includes('--force');
  if (refuseForceOnCutName('release', typedTeam, teamName, force, [workerName])) return;
  warnIfStoredAs(typedTeam, teamName);
  const context: TeamCommandErrorContext = { team: teamName, worker: workerName, command: 'release' };
  const refuse = (text: string): void => {
    console.error(terminalLines(text));
    process.exitCode = 1;
  };

  if (getTeamWorkerIdentityFromEnv()) {
    refuse(teamCommandErrorText('leader_only', context));
    return;
  }
  if (await refuseFormerLeader(teamName, cwd, false)) return;

  const { readTeamConfig } = await import('../../team/monitor.js');
  const { scaleDown } = await import('../../team/scaling.js');

  const config = await readTeamConfig(teamName, cwd);
  if (!config) {
    refuse(teamCommandErrorText('team_not_found', context));
    return;
  }
  if (!config.workers.some((worker) => worker.name === workerName)) {
    refuse(teamCommandErrorText('worker_not_found', context));
    return;
  }
  // scaleDown does not check the lifecycle; a team that is going down must not lose a worker.
  if (config.lifecycle_state === 'shutting_down' || config.lifecycle_state === 'stopped') {
    refuse(teamCommandErrorText('team_shutting_down', context));
    return;
  }
  // A sleeping team keeps its workers stopped until it is woken, so the release says so.
  if (config.sleep) {
    refuse(teamCommandErrorText('team_asleep', context));
    return;
  }

  const outcome = await scaleDown(teamName, cwd, { workerNames: [workerName], force, release: true })
    .catch((error: unknown): ScaleError => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  if (!outcome.ok) {
    const returned = await returnedTaskLines(teamName, cwd, outcome.returnedTaskIds ?? []);
    refuse([releaseRefusalText(teamName, workerName, outcome.error), ...returned].join('\n'));
    return;
  }

  const released = outcome.removedWorkers[0] ?? workerName;
  const lines = [outcome.newWorkerCount === 0
    ? `Released ${released}. The team has no workers left; stop it with: omc team shutdown ${teamName}.`
    : `Released ${released}. The other workers keep running.`];
  lines.push(...await returnedTaskLines(teamName, cwd, outcome.returnedTaskIds));
  for (const kept of outcome.keptWorktrees) {
    lines.push(`Kept its worktree with unsaved work: ${kept.path} (${kept.reason})`);
    lines.push(...keptWorktreeAdvice(kept));
  }
  lines.push(`Record: ${outcome.releaseRecordPath}`);
  console.log(terminalLines(lines.join('\n')));
}

/**
 * The next step for a kept worktree. Only unmerged commits are work on a branch to merge; the other reasons keep unsaved changes in the
 * folder itself, so the branch does not hold them.
 */
function keptWorktreeAdvice(kept: ScaleDownKeptWorktree): string[] {
  if (kept.reason !== 'worktree_unmerged') {
    return ['Its unsaved changes are only in that folder. Commit them there or copy them out.'];
  }
  return kept.branch === undefined ? [] : [`Its branch ${kept.branch} holds that work. Merge it by hand.`];
}

/** The text for a refused release. An unknown code comes back from teamCommandErrorText as itself. */
function releaseRefusalText(teamName: string, workerName: string, code: string): string {
  const unfinished = /^release_unfinished:(.+)$/.exec(code);
  if (unfinished) {
    const stale = unfinished[1];
    return `Release of ${stale} is unfinished. Run: omc team release ${teamName} ${stale}`;
  }
  const text = teamCommandErrorText(code, { team: teamName, worker: workerName, command: 'release' });
  if (text !== code) return text;
  // A failed pane cleanup does not prove the provider stopped.
  if (/^(provider_cleanup_unverified|pane_cleanup_failed):/.test(code)) {
    return `${workerName} was not released, and it may still be running: ${code}. Check its pane or the processes named in the warning, then run the same command again.`;
  }
  return `${workerName} was not released: ${code}. Run the same command again.`;
}

/** One line per task a release returned to the queue, naming the live worker that can take it, or saying that none can. */
async function returnedTaskLines(teamName: string, cwd: string, taskIds: string[]): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const { readTeamConfig } = await import('../../team/monitor.js');
  const { workerCommandShell } = await import('../../team/worker-bootstrap.js');
  const liveWorker = await firstLiveWorker(await readTeamConfig(teamName, cwd), teamName, cwd);
  const lines: string[] = [];
  for (const taskId of taskIds) {
    if (!liveWorker) {
      lines.push(`Task ${taskId} has no worker now, and no running worker can take it.`);
      continue;
    }
    const send = formatOmcTeamApiCommand('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: liveWorker.name,
      body: `Claim task ${taskId} and do it.`,
    }, workerCommandShell(liveWorker.worker_cli));
    lines.push(
      `Task ${taskId} has no worker now. Give it to ${liveWorker.name} with:`,
      `  ${send}`,
    );
  }
  return lines;
}

/** The first remaining worker whose provider is proven alive, or undefined when none is. */
async function firstLiveWorker(config: TeamConfig | null, teamName: string, cwd: string): Promise<WorkerInfo | undefined> {
  if (!config) return undefined;
  const { getWorkerProviderLiveness } = await import('../../team/worker-provider-liveness.js');
  for (const worker of config.workers) {
    if (await getWorkerProviderLiveness(teamName, cwd, config.instance_id, worker) === 'alive') return worker;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// API subcommand handler
// ---------------------------------------------------------------------------

async function handleTeamApi(args: string[], cwd: string): Promise<void> {
  const apiSubcommand = (args[0] || '').toLowerCase();

  // omc team api --help
  if (HELP_TOKENS.has(apiSubcommand)) {
    const operationFromHelpAlias = resolveTeamApiOperation((args[1] || '').toLowerCase());
    if (operationFromHelpAlias) {
      console.log(buildOperationHelp(operationFromHelpAlias));
      return;
    }
    console.log(TEAM_API_HELP.trim());
    return;
  }

  // omc team api <operation> --help
  const operation = resolveTeamApiOperation(apiSubcommand);
  if (operation) {
    const trailing = args.slice(1).map((token) => token.toLowerCase());
    if (trailing.some((token) => HELP_TOKENS.has(token))) {
      console.log(buildOperationHelp(operation));
      return;
    }
  }

  const wantsJson = args.includes('--json');
  const jsonBase = {
    schema_version: '1.0',
    timestamp: new Date().toISOString(),
  };

  let parsedApi: Awaited<ReturnType<typeof parseTeamApiArgs>>;
  try {
    parsedApi = await parseTeamApiArgs(args);
  } catch (error) {
    // A known operation keeps its name, so the next step names the operation the caller asked for.
    const failedOperation: TeamApiEnvelope['operation'] = resolveTeamApiOperation(args[0] || '') ?? 'unknown';
    const parseFailure = {
      ok: false as const,
      operation: failedOperation,
      error: {
        code: 'invalid_input',
        message: error instanceof Error ? error.message : String(error),
      },
    };
    const parseNext = teamApiNextStep(failedOperation, parseFailure);
    if (wantsJson) {
      console.log(JSON.stringify({
        ...jsonBase,
        ok: false,
        command: 'omc team api',
        operation: failedOperation,
        error: parseFailure.error,
        ...(parseNext ? { next: parseNext } : {}),
      }));
    } else {
      console.error(parseFailure.error.message);
      if (parseNext) console.error(`next: ${parseNext}`);
    }
    process.exitCode = 1;
    return;
  }

  // A worker with an SSH agent socket may hold a dead link to it: repoint it before the call. The config is the leader's, since a
  // worktree has its own state directory. A failure here never changes the answer.
  if (process.env.SSH_AUTH_SOCK && process.env.OMC_TEAM_WORKER && process.env.OMC_TEAM_NAME) {
    try {
      const { readTeamConfig } = await import('../../team/monitor.js');
      const { refreshTeamAgentLink } = await import('../../team/ssh-agent.js');
      const config = await readTeamConfig(process.env.OMC_TEAM_NAME, process.env.OMC_TEAM_LEADER_CWD || cwd);
      if (config) await refreshTeamAgentLink(config, process.env);
    } catch {
      // The link is advisory: the call goes on with the link as it is.
    }
  }

  const envelope = await executeTeamApiOperation(parsedApi.operation, parsedApi.input, cwd);
  const next = teamApiNextStep(parsedApi.operation, envelope);
  if (parsedApi.json) {
    console.log(JSON.stringify({
      ...jsonBase,
      command: `omc team api ${parsedApi.operation}`,
      ...envelope,
      ...(next ? { next } : {}),
    }));
    if (!envelope.ok) process.exitCode = 1;
    return;
  }
  if (envelope.ok) {
    console.log(`ok operation=${envelope.operation}`);
    console.log(JSON.stringify(envelope.data, null, 2));
    if (next) console.error(`next: ${next}`);
    return;
  }
  console.error(`error operation=${envelope.operation} code=${envelope.error.code}: ${envelope.error.message}`);
  if (next) console.error(`next: ${next}`);
  process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// omc team hooks: OMC status hooks for Codex and Cursor. Handled before the default start, so none of it starts a team.
// ---------------------------------------------------------------------------

const HOOKS_ACTIONS = new Set(['status', 'install', 'remove']);

type TeamHooksProvider = 'codex' | 'cursor';

interface TeamHooksArgs {
  action: string;
  provider: TeamHooksProvider;
  /** The Codex home or the Cursor home that holds the hooks file. */
  home: string;
  yes: boolean;
}

function hooksUsage(action: string): string {
  const yes = action === 'install' ? ' [--yes]' : '';
  return `Usage: omc team hooks ${action} codex [--codex-home <dir>]${yes} | cursor${yes}`;
}

/** Reads the arguments after `hooks`: `status [--codex-home <dir>]`, `install|remove codex [--codex-home <dir>]`, `install cursor [--yes]`, `remove cursor`. */
function parseTeamHooksArgs(args: string[]): TeamHooksArgs {
  const action = (args[0] ?? '').toLowerCase();
  const rest = args.slice(1);
  let provider: TeamHooksProvider = 'codex';
  if (action !== 'status') {
    const name = rest.shift();
    if (name !== 'codex' && name !== 'cursor') throw new Error(hooksUsage(action));
    provider = name;
  }
  let codexHome: string | undefined;
  let yes = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const value = rest[i + 1];
    if (arg === '--codex-home' && provider === 'codex') {
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error(`--codex-home needs a directory: omc team hooks ${action} codex --codex-home <dir>`);
      }
      codexHome = value;
      i += 1;
    } else if (arg === '--yes' && action === 'install') {
      yes = true;
    } else {
      throw new Error(`Unknown option for omc team hooks ${action}: ${arg}`);
    }
  }
  if (provider === 'cursor') return { action, provider, home: join(homedir(), '.cursor'), yes };
  // Workers get CODEX_HOME from the passthrough list, not from the leader, so the directory must be named.
  const passthrough = (process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH ?? '').split(',').map((name) => name.trim());
  if (codexHome === undefined && passthrough.includes('CODEX_HOME')) {
    throw new Error('Workers get CODEX_HOME from OMC_TEAM_WORKER_ENV_PASSTHROUGH; name the directory with --codex-home <dir>.');
  }
  return { action, provider, home: resolvePath(codexHome ?? join(homedir(), '.codex')), yes };
}

/** Asks one yes/no question on the terminal. Anything but y or yes is no. */
async function askYesNoOnTerminal(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const closed = new Promise<boolean>((resolveClosed) => {
      rl.once('close', () => resolveClosed(false));
    });
    const answer = rl.question(question).then((value) => /^y(es)?$/i.test(value.trim()));
    return await Promise.race([answer, closed]);
  } finally {
    rl.close();
  }
}

/** The consent question for an install without --yes. Codex also asks Codex to trust the hooks; Cursor has no trust step. */
function installQuestion(parsed: TeamHooksArgs): string {
  const file = join(parsed.home, 'hooks.json');
  return parsed.provider === 'cursor'
    ? `Add OMC status hooks to ${file}? They run a small local script in every Cursor session, and it does nothing outside omc team workers. [y/N] `
    : `Add OMC status hooks to ${file} and mark them as trusted in Codex? They run a small local script in every Codex session, and it does nothing outside omc team workers. [y/N] `;
}

/** `omc team hooks` for Codex and Cursor: manages the OMC status hooks in a provider home. Exit 1 on any failure. */
async function handleTeamHooks(args: string[]): Promise<void> {
  try {
    const parsed = parseTeamHooksArgs(args);
    if (!HOOKS_ACTIONS.has(parsed.action)) throw new Error(`Unsupported hooks command "${parsed.action}".`);
    const { codexHooksStatus, installCodexHooks, removeCodexHooks, installCursorHooks, removeCursorHooks } = await import('../../team/provider-hooks.js');
    if (parsed.action === 'install' && !parsed.yes) {
      if (!process.stdin.isTTY) throw new Error('Not installed: run this in a terminal or add --yes.');
      const approved = await askYesNoOnTerminal(installQuestion(parsed));
      if (!approved) throw new Error('Not installed.');
    }
    let result: CodexHooksResult;
    if (parsed.provider === 'cursor') {
      const options = { cursorHome: parsed.home };
      result = parsed.action === 'remove' ? removeCursorHooks(options) : installCursorHooks(options);
    } else if (parsed.action === 'status') {
      result = await codexHooksStatus({ codexHome: parsed.home });
    } else if (parsed.action === 'remove') {
      result = removeCodexHooks({ codexHome: parsed.home });
    } else {
      result = await installCodexHooks({ codexHome: parsed.home });
    }
    if (!result.ok) throw new Error(result.message);
    console.log(result.message);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Main team subcommand handler.
 * Routes:
 *   omc team [N:agent-type] "task"          -> Start team
 *   omc team status <team-name>             -> Monitor
 *   omc team read <team-name> <worker>      -> What a worker did, from its conversation
 *   omc team wait <team-name> [options]     -> Block until the team needs attention
 *   omc team shutdown <team-name> [--force] -> Shutdown
 *   omc team release <team-name> <worker> [--force] -> Release one worker
 *   omc team retry <team-name> <task-id> [...] -> Run a failed task again
 *   omc team api <operation> [--input] ...  -> Worker CLI API
 *   omc team hooks status|install|remove codex, install|remove cursor -> OMC status hooks
 */
export async function teamCommand(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const [subcommandRaw] = args;
  const subcommand = (subcommandRaw || '').toLowerCase();

  if (HELP_TOKENS.has(subcommand) || !subcommand) {
    console.log(TEAM_HELP.trim());
    return;
  }

  // omc team api <operation> ...
  if (subcommand === 'api') {
    await handleTeamApi(args.slice(1), cwd);
    return;
  }

  if (args.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
    console.log(TEAM_HELP.trim());
    return;
  }

  // omc team list|ls [--all] [--json] / omc team show <team-name|instance-id> [--json]
  if (subcommand === 'list' || subcommand === 'ls' || subcommand === 'show') {
    try {
      if (subcommand === 'show') await handleTeamShow(args.slice(1), cwd);
      else await handleTeamList(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  if (RESERVED_TEAM_SUBCOMMANDS.has(subcommand)) {
    console.error(`Unsupported team command "${subcommand}".`);
    console.log(TEAM_HELP.trim());
    process.exitCode = 1;
    return;
  }

  // omc team read <team-name> <worker> [--cursor <value>] [--limit <1-200>] [--json]
  if (subcommand === 'read') {
    try {
      await handleTeamRead(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team status <team-name>
  if (subcommand === 'status') {
    const name = args[1];
    if (!name) throw new Error('Usage: omc team status <team-name>');
    await handleTeamStatus(teamNameOf(name), cwd);
    return;
  }

  // omc team wait <team-name> [--timeout <minutes>] [--silence <minutes>] [--json]
  if (subcommand === 'wait') {
    await handleTeamWait(args.slice(1), cwd);
    return;
  }

  // omc team sleep <team-name> [--json]
  if (subcommand === 'sleep') {
    try {
      await handleTeamSleep(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team wake <team-name> [--wait <seconds>] [--report] [--json]: `wake` is reserved, so `omc team wake api` never starts a team
  if (subcommand === 'wake') {
    try {
      await handleTeamWake(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team wake-run <team-name> [--host-pane <id>]: hidden, started detached by `omc team wake`
  if (subcommand === 'wake-run') {
    try {
      await handleTeamWakeRun(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team remote-exec <worker home>: hidden, run in the tmux session of a remote worker on this host
  if (subcommand === 'remote-exec') {
    try {
      await handleTeamRemoteExec(args.slice(1));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team remote-attach --spec <file>: hidden, the panel program of a remote worker
  if (subcommand === 'remote-attach') {
    try {
      await handleTeamRemoteAttach(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team takeover <team-name> [--confirm <id>] [--json]
  if (subcommand === 'takeover') {
    try {
      await handleTeamTakeover(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team shutdown <team-name> [--force]
  if (subcommand === 'shutdown') {
    const nameOrFlag = args.filter(a => !a.startsWith('--'));
    const typed = nameOrFlag[1]; // skip 'shutdown' itself
    if (!typed) throw new Error('Usage: omc team shutdown <team-name> [--force]');
    const name = teamNameOf(typed);
    const force = args.includes('--force');
    if (refuseForceOnCutName('shutdown', typed, name, force)) return;
    warnIfStoredAs(typed, name);
    try {
      if (await refuseFormerLeader(name, cwd, false)) return;
      await handleTeamShutdown(name, cwd, force);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team release <team-name> <worker> [--force]
  if (subcommand === 'release') {
    await handleTeamRelease(args.slice(1), cwd);
    return;
  }

  // omc team retry <team-name> <task-id> [--worker <name>] [--model <id>] [--effort <level>] [--override "<reason>"]
  // Checked before the default start, so a malformed retry never starts a team.
  if (subcommand === 'retry') {
    try {
      await handleTeamRetry(args.slice(1), cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  // omc team hooks status | install codex|cursor | remove codex|cursor. `hooks` is a subcommand only with one of these actions.
  if (subcommand === 'hooks' && HOOKS_ACTIONS.has((args[1] ?? '').toLowerCase())) {
    await handleTeamHooks(args.slice(1));
    return;
  }

  // A subcommand after leading flags (`omc team --json show x`) is refused: the default start would take it for a task.
  const misplaced = subcommandAfterLeadingFlags(args);
  if (misplaced) {
    console.error(`Put "${misplaced}" first and its flags after it, for example: omc team ${misplaced} <team-name> [--json]`);
    process.exitCode = 1;
    return;
  }

  // Default: omc team [N:agent-type] "task" -> Start team
  try {
    // Honor team.ops.defaultAgentType when user hasn't supplied N:agent-type.
    const cfg = loadConfig();
    const defaultAgentType = cfg.team?.ops?.defaultAgentType ?? DEFAULT_TEAM_CLI_AGENT_TYPE;
    const workerLimit = resolveTeamWorkerLimit(cfg.team?.ops?.maxAgents);
    if (workerLimit.warning) console.error(workerLimit.warning);
    const parsed = parseTeamArgs(args, defaultAgentType, workerLimit.limit);
    await handleTeamStart(parsed, cwd);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (shouldPrintTeamHelpForError(error)) {
      console.log(TEAM_HELP.trim());
    }
    process.exitCode = 1;
  }
}
