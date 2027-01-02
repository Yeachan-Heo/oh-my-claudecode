import { formatOmcTeamApiCommand } from '../utils/omc-cli-rendering.js';

/** Values a team command error names. A text uses only the fields its code needs. */
export interface TeamCommandErrorContext {
  team?: string;
  worker?: string;
  task?: string;
  status?: string;
  /** Command that failed. `release` and `switch-account` word a missing worker differently from `retry`. */
  command?: 'retry' | 'release' | 'switch-account';
  /** The rejected model id or reasoning effort. */
  value?: string;
  provider?: string;
  /** Comma-separated reasoning efforts the provider accepts. */
  allowed?: string;
  /** Message of the error that refused a launch setting. effort_unsupported shows it as its text. */
  reason?: string;
  /** Failures of the task, oldest first, each rendered as one line. */
  failures?: string[];
  count?: number;
  /** Error code of a step that a command could not finish. */
  code?: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The instruction to run recover-worker for the worker. Windows gets both forms, each named by its shell, so the user can
 * paste the one that fits the shell in use. `lead` is the first word of the instruction.
 */
function recoverWorkerInstruction(lead: 'run' | 'Run', context: TeamCommandErrorContext): string {
  const input = { team_name: context.team, worker: context.worker };
  const bash = formatOmcTeamApiCommand('recover-worker', input, 'bash');
  if (process.platform !== 'win32') return `${lead}: ${bash}`;
  const powershell = formatOmcTeamApiCommand('recover-worker', input, 'powershell');
  return `${lead} in bash: ${bash}; in PowerShell: ${powershell}`;
}

/** The code of a release refused for a worker with no pane whose stop is not proven. The worker list follows after a colon. */
const MISSING_PANE_LIVENESS_CODE = 'scale_down_worker_liveness_unknown:missing_pane_id';

/** Release codes that carry the task id or the worker name after a colon. The worker is stopped, but its release is not finished. */
const RELEASE_NOT_FINISHED_PREFIXES = ['task_release_failed:', 'release_record_failed:'];

/** The code of a remote worker whose stop its host did not confirm. The cause follows after a colon. */
const REMOTE_STOP_UNVERIFIED_PREFIX = 'worker_remote_stop_unverified:';

/**
 * Text shown to the user for a refused team command. An unknown code is returned unchanged, so a new
 * code stays visible until it gets a text here.
 */
export function teamCommandErrorText(code: string, context: TeamCommandErrorContext = {}): string {
  if (RELEASE_NOT_FINISHED_PREFIXES.some((prefix) => code.startsWith(prefix))) {
    return `${context.worker} is stopped, but its release is not finished: ${code}. Run the same command again.`;
  }
  if (code.startsWith(REMOTE_STOP_UNVERIFIED_PREFIX)) {
    const cause = code.slice(REMOTE_STOP_UNVERIFIED_PREFIX.length);
    return `${context.worker} did not stop on its host (${cause}), so nothing was started again. `
      + 'Check the connection to the host and the grant, then run the same command again.';
  }
  const kind = code === MISSING_PANE_LIVENESS_CODE || code.startsWith(`${MISSING_PANE_LIVENESS_CODE}:`)
    ? MISSING_PANE_LIVENESS_CODE
    : code;
  switch (kind) {
    case 'team_asleep':
      return context.command === 'release'
        ? `${context.team} is asleep, so ${context.worker} was not released. Wake it with: omc team wake ${context.team}`
        : `${context.team} is asleep, so the task was not retried. Wake it with: omc team wake ${context.team}`;
    case 'leader_only':
      return 'A team worker cannot run this command. Ask the leader.';
    case 'team_not_found':
      return `No team state found for ${context.team}.`;
    case 'worker_not_found':
      return context.command === 'release' || context.command === 'switch-account'
        ? `${context.worker} is not in the team. See: omc team status ${context.team}`
        : `${context.worker} is no longer in the team. Pass --worker <name>.`;
    case 'task_not_found':
      return `Task ${context.task} does not exist in ${context.team}.`;
    case 'task_not_failed':
      return `Task ${context.task} is ${context.status}. Only a failed task can be retried.`;
    case 'task_blocked_after_failures': {
      const failures = (context.failures ?? []).map((reason, index) => `${index + 1}) ${oneLine(reason)}`).join(' ');
      return `Task ${context.task} failed ${context.count} times: ${failures} `
        + `Give the reason it can work now: omc team retry ${context.team} ${context.task} --override "<reason>"`;
    }
    case 'worker_busy':
      return `${context.worker} is working on task ${context.task}. Wait for it or pass --worker <name>. `
        + `If ${context.worker} is stopped, ${recoverWorkerInstruction('run', context)}`;
    case 'worker_required':
      return `Task ${context.task} has no worker. Pass --worker <name>.`;
    case 'retry_refused_after_reopen':
      return `Task ${context.task} was reopened, but ${context.worker} started again on its previous launch, because ${context.code}, `
        + 'and may already be working on the task on that launch. A new model or effort can be given once the task is failed again. '
        + `Status: omc team status ${context.team}.`;
    case 'worker_stopped_with_task':
      return `${context.worker} is stopped and still owns task ${context.task}, but it did not start again: ${context.code}. `
        + recoverWorkerInstruction('Run', context);
    case 'team_mutation_busy':
      return 'Another change of this team is in progress. Nothing was stopped. Run the same command again in a minute.';
    case 'release_interrupted_after_stop':
      return `${context.worker} is stopped, but its release is not finished. Run the same command again.`;
    case 'team_shutting_down':
      return `${context.team} is shutting down.`;
    case 'worker_liveness_unknown':
      return `Cannot tell whether ${context.worker} is still running, so it was not restarted. Check its pane.`;
    case 'remote_launch_settings_fixed':
      return `The model and effort of remote worker ${context.worker} cannot be changed. Start a new team to use another model or effort.`;
    case MISSING_PANE_LIVENESS_CODE:
      return `${context.worker} has no recorded pane and its stop is not proven, so it was not released. It may still be running. `
        + `Check it with: omc team status ${context.team}.`;
    case 'worker_stop_unverified':
      return `${context.worker} did not stop within 10 s. Check its pane, then run the same command again.`;
    case 'invalid_model':
      return `"${context.value}" is not a valid model id.`;
    case 'invalid_effort':
      return `"${context.value}" is not a reasoning effort of ${context.provider}. Allowed: ${context.allowed}`;
    case 'model_unsupported':
      return `${context.provider} takes no model from OMC. Set it in its own configuration.`;
    case 'effort_unsupported':
      return context.reason === undefined ? `${context.provider} takes no reasoning effort from OMC.` : `${context.reason}.`;
    case 'retry_worker_not_started':
      return `Task ${context.task} is assigned to ${context.worker}, but the worker did not start: ${context.code}. `
        + 'Run the same command again.';
    default:
      return code;
  }
}
