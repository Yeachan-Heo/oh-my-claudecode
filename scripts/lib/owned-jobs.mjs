// Background jobs a subagent started (opt-in: OMC_BG_JOBS_GATE=1). The PreToolUse hook (scripts/pre-tool-enforcer.mjs) records each
// run_in_background Bash or Agent call of an agent here; the SubagentStop hook reads them and passes them to the stop gate, which holds
// the agent while the host still lists the job as running (src/hooks/subagent-tracker/owned-jobs.ts).
// One file per agent: state/sessions/<session>/owned-jobs/<agent_id>.json, a JSON array, oldest first.
// A shell job keeps no command text: a masked, bounded prefix for display, and a SHA-256 of the whole command for the match with the
// host's list. A command can carry a token, and a long script can be megabytes.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { agentSessionFile } from './agent-result-store.mjs';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { withStateFileLockSync } from './state-lock.mjs';

export const OWNED_JOBS_DIR = 'owned-jobs';
/** The most jobs kept per agent; the oldest go first. */
export const OWNED_JOBS_MAX = 50;
/** Longest command text kept in the record (for display), in characters. */
export const OWNED_JOB_DESCRIPTION_MAX = 500;
/** How much of a command is read for the masked prefix; the rest is not kept, so the masking work per call stays bounded. */
const DESCRIPTION_SCAN_MAX = 1000;

function readJobs(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The masked, bounded prefix of a command, marked when it was cut. */
export function describeCommand(command) {
  const masked = maskSecrets(command.slice(0, DESCRIPTION_SCAN_MAX));
  if (command.length <= OWNED_JOB_DESCRIPTION_MAX) return masked.slice(0, OWNED_JOB_DESCRIPTION_MAX);
  return `${masked.slice(0, OWNED_JOB_DESCRIPTION_MAX - 3)}...`;
}

/** SHA-256 (hex) of a whole shell command: the key the host's running job is matched by. */
export function commandSha256(command) {
  return createHash('sha256').update(command).digest('hex');
}

/**
 * Records a background job the agent started. `type` is 'shell' for a Bash command (`description` is the full command, kept only as a
 * masked prefix and a hash) and 'task' for an Agent call (`description` is kept as given); `id` is the tool-use id when the call carries one.
 * @returns {boolean} false when the session or the agent id is not safe for a file name, or the record is busy.
 */
export function recordOwnedJob(omcRoot, sessionId, agentId, job) {
  const file = agentSessionFile(omcRoot, sessionId, agentId, OWNED_JOBS_DIR);
  if (file === undefined) return false;
  mkdirSync(dirname(file), { recursive: true });
  const shell = job.type === 'shell';
  const entry = {
    id: job.id,
    type: job.type,
    description: shell ? describeCommand(job.description) : job.description,
    ...(shell ? { command_sha256: commandSha256(job.description) } : {}),
    recorded_at: new Date().toISOString(),
  };
  const locked = withStateFileLockSync(file, () => {
    const jobs = [...readJobs(file), entry].slice(-OWNED_JOBS_MAX);
    atomicWriteFileSync(file, JSON.stringify(jobs, null, 2));
    return true;
  });
  return locked.acquired && locked.value === true;
}

/** The jobs the agent started, oldest first: none when the session or the agent id is not safe, or none was recorded. */
export function readOwnedJobs(omcRoot, sessionId, agentId) {
  const file = agentSessionFile(omcRoot, sessionId, agentId, OWNED_JOBS_DIR);
  return file === undefined || !existsSync(file) ? [] : readJobs(file);
}
