import { startSession, type StartedSession } from './start.js';
import { CoordinatorError } from './envelope.js';
import { lastSeq } from './events.js';

/**
 * Delegation: a session that plans a task or carries out a plan. Both are start_session with a fixed first prompt; the
 * prompt is built here, so the prompt rule of send_prompt (no leading / or !) does not apply to it.
 */

function requireText(value: unknown, code: string, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new CoordinatorError(code, message);
  return value;
}

async function delegate(args: Record<string, unknown>, env: NodeJS.ProcessEnv, prompt: string): Promise<Record<string, unknown>> {
  const started: StartedSession = await startSession({ ...args, prompt }, env);
  // A repeated idempotency key returns the earlier session: the log end is then after its turn, so no turn_id is given.
  return { key: started.key, id: started.id, turn_id: started.replayed ? null : lastSeq(started.key), replayed: started.replayed, cwd: started.cwd };
}

export function delegatePlan(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const task = requireText(args.task, 'task_required', 'task is required');
  return delegate(args, env, `/oh-my-claudecode:ralplan ${task}`);
}

export function delegateExecute(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const planPath = requireText(args.plan_path, 'plan_path_required', 'plan_path is required');
  return delegate(args, env, `Carry out the plan in ${planPath}, step by step, and report what changed.`);
}
