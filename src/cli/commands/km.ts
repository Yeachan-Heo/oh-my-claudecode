/**
 * `omc km` - the Knowledge Work context mode of this project: dev, knowledge or auto.
 *
 * The mode is stored in <omc root>/state/work-context.json (scripts/lib/work-context.mjs). The keyword hook adds its
 * knowledge note only when OMC_KNOWLEDGE_MODE=1 is set; `status` reports that switch next to the stored mode.
 */

import { readWorkContextMode, writeWorkContextMode, type WorkContextMode } from '../../../scripts/lib/work-context.mjs';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getWorktreeRoot, isSensitiveStateLocation } from '../../lib/worktree-paths.js';

export type KmAction = 'on' | 'off' | 'auto' | 'status';

const TARGET_MODE: Record<Exclude<KmAction, 'status'>, WorkContextMode> = {
  on: 'knowledge',
  off: 'dev',
  auto: 'auto',
};

function knowledgeSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_KNOWLEDGE_MODE === '1';
}

/** Runs one `omc km` action. Returns the exit code: 1 only when the state file cannot be written. */
export function kmCommand(
  action: KmAction,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): number {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const workspaceRoot = findWorkspaceRoot(cwd, env);
  const resolveRoot = env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  const anchor = workspaceRoot && (env.OMC_STATE_DIR || !isSensitiveStateLocation(workspaceRoot))
    ? workspaceRoot
    : resolveRoot(cwd) ?? cwd;
  const omcRoot = getOmcRoot(anchor, env);
  const switchOn = knowledgeSwitchOn(env);
  try {
    if (action === 'status') {
      console.log(`mode: ${readWorkContextMode(omcRoot)}`);
      console.log(`switch OMC_KNOWLEDGE_MODE: ${switchOn ? 'on' : 'off'}`);
      return 0;
    }
    const target = TARGET_MODE[action];
    // A file that already holds the target mode is left as it is.
    if (readWorkContextMode(omcRoot) !== target) writeWorkContextMode(omcRoot, target);
    console.log(`mode: ${target}`);
    if (action === 'on' && !switchOn) {
      console.log('OMC_KNOWLEDGE_MODE=1 is not set: the work context note stays off until it is.');
    }
    return 0;
  } catch (err) {
    console.error(`[OMC] Failed to update the work context mode: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
