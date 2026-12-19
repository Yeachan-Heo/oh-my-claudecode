/**
 * Lock guard of the skill curator (active only with OMC_SKILL_CURATOR=1).
 *
 * A Write, Edit or MultiEdit on a learned skill that the user locked with `omc skill-curator lock` is denied. Only the
 * user unlocks it. Bash commands are not inspected: this is a rule for the agent, not a sandbox.
 *
 * The usage file is read with the global OMC state root that src/utils/paths.ts resolves: OMC_HOME/state when set,
 * $XDG_STATE_HOME/omc (default ~/.local/state/omc) on Linux, ~/.omc/state on macOS and Windows. Keep both in step.
 */

import { readFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, resolve } from 'path';

const LOCK_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const PATH_FIELDS = ['file_path', 'filePath', 'path'];

// Real path of a file, following symlinks. A path that does not exist yet keeps its last name under the real path of
// its directory, so a new file is compared the same way as an existing one.
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), basename(path));
  }
}

function globalOmcStateRoot(env) {
  const explicitRoot = env.OMC_HOME?.trim();
  if (explicitRoot) return join(explicitRoot, 'state');
  if (process.platform === 'win32' || process.platform === 'darwin') {
    const home = process.platform === 'win32' ? (env.USERPROFILE || env.HOME || homedir()) : (env.HOME || homedir());
    return join(home, '.omc', 'state');
  }
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'omc');
}

function readUsage(env) {
  try {
    const parsed = JSON.parse(readFileSync(join(globalOmcStateRoot(env), 'skill-curator', 'usage.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Returns the denial text for a write to a locked learned skill, or null when the call may pass.
 * @param {string} toolName
 * @param {Record<string, unknown>} toolInput
 * @param {string} cwd directory the call runs in; a relative path is resolved against it
 * @param {NodeJS.ProcessEnv} env
 */
export function skillCuratorLockDeny(toolName, toolInput, cwd, env = process.env) {
  if (env.OMC_SKILL_CURATOR !== '1' || !LOCK_TOOLS.has(toolName)) return null;
  const raw = PATH_FIELDS.map((field) => toolInput?.[field]).find((value) => typeof value === 'string' && value.trim() !== '');
  if (!raw) return null;
  const target = resolve(cwd || process.cwd(), raw);
  // The learner exposes a skill through a symlink under ~/.claude/skills, so both the target and each locked key are
  // compared by their real path.
  const real = canonicalPath(target);
  const usage = readUsage(env);
  const locked = Object.keys(usage).some((key) => usage[key]?.locked === true && canonicalPath(key) === real);
  if (!locked) return null;
  return `[SKILL CURATOR] "${target}" is a locked learned skill. Only the user unlocks it, with "omc skill-curator unlock <name>"; do not edit it.`;
}
