// Background jobs a subagent started (opt-in: OMC_BG_JOBS_GATE=1). The PreToolUse hook (scripts/pre-tool-enforcer.mjs) records each
// run_in_background Bash or Agent call of an agent here; the SubagentStop hook reads them and passes them to the stop gate, which holds
// the agent while the host still lists the job as running (src/hooks/subagent-tracker/owned-jobs.ts).
// One file per agent: state/sessions/<session>/owned-jobs/<agent_id>.json, a JSON array, oldest first.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { agentSessionFile } from './agent-result-store.mjs';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { withStateFileLockSync } from './state-lock.mjs';

export const OWNED_JOBS_DIR = 'owned-jobs';
/** The most jobs kept per agent; the oldest go first. */
export const OWNED_JOBS_MAX = 50;

function readJobs(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Records a background job the agent started. `type` is 'shell' for a Bash command (its command is the description) and 'task' for an
 * Agent call; `id` is the tool-use id when the call carries one.
 * @returns {boolean} false when the session or the agent id is not safe for a file name, or the record is busy.
 */
export function recordOwnedJob(omcRoot, sessionId, agentId, job) {
  const file = agentSessionFile(omcRoot, sessionId, agentId, OWNED_JOBS_DIR);
  if (file === undefined) return false;
  mkdirSync(dirname(file), { recursive: true });
  const locked = withStateFileLockSync(file, () => {
    const entry = { id: job.id, type: job.type, description: job.description, recorded_at: new Date().toISOString() };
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
