/**
 * Lock guard of the skill curator (active only with OMC_SKILL_CURATOR=1).
 *
 * A Write, Edit or MultiEdit on a learned skill that the user locked with `omc skill-curator lock` is denied. Only the
 * user unlocks it. Bash commands are not inspected: this is a rule for the agent, not a sandbox.
 *
 * The usage file is read with the global OMC state root that src/utils/paths.ts resolves: OMC_HOME/state when set,
 * $XDG_STATE_HOME/omc (default ~/.local/state/omc) on Linux, ~/.omc/state on macOS and Windows. Keep both in step.
 * When the file exists but cannot be read or parsed, the lock state is unknown, so writes to learned skills are
 * denied (fail closed) instead of silently unlocking them.
 */

import { readFileSync, lstatSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { getClaudeConfigDir } from './config-dir.mjs';

const LOCK_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const PATH_FIELDS = ['file_path', 'filePath', 'path'];
const SKILL_FILENAME = 'SKILL.md';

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

function isWithin(dir, path) {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function claudeSkillsDir() {
  return join(getClaudeConfigDir(), 'skills');
}

function omcLearnedDir() {
  return join(claudeSkillsDir(), 'omc-learned');
}

// The compat name of a learned source file, mirroring omcLearnedCompatName in src/utils/user-skill-compat.ts. The
// learner exposes a skill as `<claude>/skills/<name>/SKILL.md`, either a symlink or a file copy.
function learnedSkillName(path) {
  // Usage keys can hold the real path, so a symlinked config directory is compared both ways.
  const learned = [omcLearnedDir(), canonicalPath(omcLearnedDir())];
  if (learned.includes(dirname(path)) && path.endsWith('.md')) return basename(path, '.md');
  if (basename(path) === SKILL_FILENAME && learned.includes(dirname(dirname(path)))) return basename(dirname(path));
  return null;
}

function compatPathOf(skillName) {
  return join(claudeSkillsDir(), skillName, SKILL_FILENAME);
}

// True only when `candidate` is the compat entry the learner made for `source`: a symlink to it, or a copy with its
// bytes (the fallback where symlinks are refused). The same test removes a compat entry when the skill is archived, so
// an unrelated native skill that happens to share the name is not treated as the learned one.
function isLearnerOwnedCompat(candidate, source) {
  let stats;
  try {
    stats = lstatSync(candidate);
  } catch {
    return false;
  }
  if (stats.isSymbolicLink()) return canonicalPath(candidate) === canonicalPath(source);
  if (!stats.isFile()) return false;
  try {
    return readFileSync(candidate, 'utf8') === readFileSync(source, 'utf8');
  } catch {
    return false;
  }
}

// A path that belongs to a learned skill: the source under omc-learned, or the compat entry the learner made for it.
// Used only when the usage file is unreadable, so a failed read cannot be treated as "nothing is locked".
function isLearnedSkillPath(path) {
  const learned = omcLearnedDir();
  const candidates = [path, canonicalPath(path)];
  for (const candidate of candidates) {
    if (isWithin(learned, candidate) || isWithin(canonicalPath(learned), candidate)) return true;
  }
  for (const candidate of candidates) {
    if (basename(candidate) !== SKILL_FILENAME || dirname(dirname(candidate)) !== claudeSkillsDir()) continue;
    const name = basename(dirname(candidate));
    if (name === 'omc-learned') continue;
    if (isLearnerOwnedCompat(candidate, join(learned, `${name}.md`))) return true;
    if (isLearnerOwnedCompat(candidate, join(learned, name, SKILL_FILENAME))) return true;
  }
  return false;
}

// Mirrors getUserHomeDir() in src/utils/paths.ts: USERPROFILE first on Windows, then HOME. os.homedir() on Windows does
// not read HOME, so using it here would look for the lock state in a different directory than the CLI wrote it to.
function userHomeDir(env) {
  if (process.platform === 'win32') return env.USERPROFILE || env.HOME || homedir();
  return env.HOME || homedir();
}

function globalOmcStateRoot(env) {
  const explicitRoot = env.OMC_HOME?.trim();
  if (explicitRoot) return join(explicitRoot, 'state');
  if (process.platform === 'win32' || process.platform === 'darwin') return join(userHomeDir(env), '.omc', 'state');
  return join(env.XDG_STATE_HOME || join(userHomeDir(env), '.local', 'state'), 'omc');
}

function readUsage(env) {
  const usageFile = join(globalOmcStateRoot(env), 'skill-curator', 'usage.json');
  let text;
  try {
    text = readFileSync(usageFile, 'utf8');
  } catch (error) {
    // Only a missing file means "no locks". Any other read error leaves the lock state unknown.
    return { usage: {}, unreadable: error?.code !== 'ENOENT' };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { usage: parsed, unreadable: false };
  } catch {
    // Handled below: an unparseable file must not read as "no locks".
  }
  return { usage: {}, unreadable: true };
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
  // The learner exposes a skill under ~/.claude/skills as a symlink or a copy. Symlinks compare by real path; a copy
  // entry is mapped back to a locked usage key by its compatibility skill name.
  const real = canonicalPath(target);
  const { usage, unreadable } = readUsage(env);
  if (unreadable) {
    if (!isLearnedSkillPath(target)) return null;
    return `[SKILL CURATOR] The skill curator usage file cannot be read, so the lock state of "${target}" is unknown. Writes to learned skills are denied until the file is repaired; do not edit it.`;
  }
  // A compat entry the learner copied (no symlink permission) has its own real path, so it is also matched by the
  // compat path of every locked source under omc-learned, but only while that entry is the learner's own (a symlink to
  // the source or a byte-equal copy). An unrelated native skill with the same name keeps its own edits.
  const locked = Object.keys(usage).some((key) => {
    if (usage[key]?.locked !== true) return false;
    if (canonicalPath(key) === real) return true;
    const name = learnedSkillName(key);
    if (name === null) return false;
    const compat = compatPathOf(name);
    return canonicalPath(compat) === real && isLearnerOwnedCompat(compat, key);
  });
  if (!locked) return null;
  return `[SKILL CURATOR] "${target}" is a locked learned skill. Only the user unlocks it, with "omc skill-curator unlock <name>"; do not edit it.`;
}
