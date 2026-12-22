import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

// The hint text follows the task-memory guidance of the beads project (MIT, plugins/beads/skills/beads/SKILL.md).
// It is shown at SessionStart only when OMC_BEADS_DETECT=1 and the working directory or the git root has a .beads directory.
const GIT_ROOT_TIMEOUT_MS = 1000;
const execFileAsync = promisify(execFile);

const BEADS_HINT = `<beads-context>
This repo has .beads/. Track work that must outlive this session in bd, not TodoWrite.
Start: \`bd prime\`, then \`bd ready\`. Take over a task: \`bd update <id> --claim\`.
Decision test: will I need this context in 2 weeks? Yes: bd. No: TodoWrite.
Dolt conflicts: per table run bd sql "CALL DOLT_CONFLICTS_RESOLVE('--ours', '<table>')", or pass '--theirs' instead of '--ours' to take the other side. Never one bulk side.
The user can run /oh-my-claudecode:beads for the full guide.
</beads-context>`;

async function hasBeadsDirectory(dir) {
  try {
    return (await stat(join(dir, '.beads'))).isDirectory();
  } catch {
    return false;
  }
}

async function gitRoot(cwd) {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      timeout: GIT_ROOT_TIMEOUT_MS,
      windowsHide: true,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Returns the beads hint for a session that starts in `cwd`, or null.
 * Null when OMC_BEADS_DETECT is not exactly '1', or when neither `cwd` nor the git root holds a .beads directory.
 * Never throws: a failed git lookup means no hint.
 */
export async function beadsDetectMessage({ cwd, env = process.env } = {}) {
  if (env.OMC_BEADS_DETECT !== '1' || !cwd) return null;
  if (await hasBeadsDirectory(cwd)) return BEADS_HINT;
  const root = await gitRoot(cwd);
  if (root && (await hasBeadsDirectory(root))) return BEADS_HINT;
  return null;
}
