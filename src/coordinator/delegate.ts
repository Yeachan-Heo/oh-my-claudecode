import { resolve } from 'node:path';
import { assertUnderRoots, startSession, type StartedSession } from './start.js';
import { CoordinatorError } from './envelope.js';
import { resolveArtifactFile } from './artifacts.js';
import { getOmcRoot, getWorktreeRoot } from '../lib/worktree-paths.js';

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
  // A new session has an empty log before its start, so every row is after 0. A repeated idempotency key returns the earlier
  // session: its log end is then after its turn, so no after_seq is given.
  return { key: started.key, id: started.id, after_seq: started.replayed ? null : 0, replayed: started.replayed, cwd: started.cwd };
}

export function delegatePlan(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const task = requireText(args.task, 'task_required', 'task is required');
  return delegate(args, env, `/oh-my-claudecode:ralplan ${task}`);
}

export async function delegateExecute(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const planPath = requireText(args.plan_path, 'plan_path_required', 'plan_path is required');
  const cwd = resolve(requireText(args.cwd, 'cwd_required', 'cwd is required'));
  // The roots are checked before the plan file is read: a cwd outside them is root_not_allowed, not a missing file.
  assertUnderRoots(cwd, env);
  // plan_path is relative to the artifacts or plans directory of the session's OMC root. The prompt names the file itself, so the
  // session does not have to find it, and a missing file is refused before the start.
  const plan = resolveArtifactFile(getOmcRoot(getWorktreeRoot(cwd) ?? cwd), planPath);
  return delegate(args, env, `Carry out the plan in ${plan}, step by step, and report what changed.`);
}
