// Finds the auto memory directory that Claude Code keeps for a project, without spawning git or claude. The directory follows the
// settings and variables in the order Claude Code reads them: a switch that is off, a directory the project names (not used), a
// directory the user names, the project name variable, and the default store under the config directory. Read only: a missing
// or damaged settings file counts as empty.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { gitRoot } from './auto-checkpoint-switch.mjs';
import { autoMemoryProjectOf, realPathOf } from './auto-memory-store.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';
import { encodeProjectPath } from './encode-project-path.mjs';

const PROJECT_DIR_NAME = /^[A-Za-z0-9_-]{1,64}$/;

// The settings of a file as an object: {} when the file is missing, unreadable or holds no JSON object.
function readSettings(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function isPath(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// `~`, `~/` and `~\` stand for the home directory; any other path is returned as it is.
function expandHome(path) {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

// Returns { dir, reason }: dir is the memory directory (also when it does not exist yet) or null; reason is null, 'off' when the
// memory is switched off, or 'project-settings' when the project names its own directory, which is not used.
// The config directory comes from getClaudeConfigDir, which reads CLAUDE_CONFIG_DIR from process.env; `env` supplies the other variables.
export function locateNativeMemory(directory, env = process.env) {
  const session = resolve(directory);
  const root = gitRoot(session) === null ? session : autoMemoryProjectOf(session);
  const configDir = getClaudeConfigDir();

  // Local settings come first, then project settings; within each kind the session directory comes before the root.
  const scopes = [...new Set([session, root])];
  const local = scopes.map((dir) => readSettings(join(dir, '.claude', 'settings.local.json')));
  const project = scopes.map((dir) => readSettings(join(dir, '.claude', 'settings.json')));
  const user = readSettings(join(configDir, 'settings.json'));
  const projectLevel = [...local, ...project];

  const enabled = [...projectLevel, user].map((settings) => settings.autoMemoryEnabled).find((value) => typeof value === 'boolean');
  if (env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1' || enabled === false) return { dir: null, reason: 'off' };

  // A directory named by the repository could point at someone else's store, so it is never used.
  if (projectLevel.some((settings) => isPath(settings.autoMemoryDirectory))) {
    return { dir: null, reason: 'project-settings' };
  }

  // A relative path in the user settings is not a directory Claude Code accepts: it is ignored.
  if (isPath(user.autoMemoryDirectory)) {
    const path = expandHome(user.autoMemoryDirectory.trim());
    if (isAbsolute(path)) return { dir: resolve(path), reason: null };
  }

  return { dir: projectMemoryDir(root, configDir, env), reason: null };
}

// The real path of `path` with its Windows short names (8.3) expanded; the path as it is when it cannot be read.
function nativeRealPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

// The memory folder of a project root when no setting chooses another one: the project name variable when it is set, else the
// encoded root or its real path, whichever already holds a folder (the encoded root when neither does).
function projectMemoryDir(root, configDir, env) {
  const name = env.CLAUDE_CODE_PROJECT_DIR_NAME ?? '';
  if (PROJECT_DIR_NAME.test(name) && process.env.CLAUDE_CONFIG_DIR?.trim()) return join(configDir, 'projects', name, 'memory');
  // The name of the project directory is the encoded root, its real path, or its real path with short names expanded.
  const candidates = [...new Set([root, realPathOf(root), nativeRealPath(root)].map((path) => encodeProjectPath(path)))]
    .map((encoded) => join(configDir, 'projects', encoded, 'memory'));
  return candidates.find((dir) => existsSync(dir)) ?? candidates[0];
}

// The memory folder Claude Code uses for `directory` when no setting chooses another one, also when the auto memory is off.
export function defaultMemoryDir(directory, env = process.env) {
  const session = resolve(directory);
  const root = gitRoot(session) === null ? session : autoMemoryProjectOf(session);
  return projectMemoryDir(root, getClaudeConfigDir(), env);
}

// The memory directory of a session directory, or null when the memory is off or named by the project.
export function nativeMemoryDir(directory, env = process.env) {
  return locateNativeMemory(directory, env).dir;
}
