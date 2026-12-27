/* global process */
// Per-user and per-project on/off lists for bundled skills: `skills.disabled`, `skills.enabled` and `skills.defaultDisabled`
// in `<Claude config dir>/.omc-config.json` (user) and `.omc/config.json` (project). Precedence: a protected skill is always on,
// then `disabled` turns a skill off, then `enabled` turns it on, then `defaultDisabled` turns it off. The user and the project
// file are merged by union per list. The lists are keyed by the registered name of a bundled skill (its frontmatter name, with
// `omc-` for a Claude Code native command name), so `omc-plan` is the key of the skill in `skills/plan`.
// Nothing here is consulted unless OMC_SKILL_STATES=1 (skillStatesEnabled).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClaudeConfigDir } from './config-dir.mjs';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { readRegularFile } from './regular-file.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';
import { projectConfigFile, sharedProjectConfigFile } from './state-root.mjs';

export const SKILL_STATE_PROTECTED = Object.freeze(['cancel', 'omc-doctor', 'omc-setup', 'skill']);
export const SKILL_STATE_LISTS = Object.freeze(['disabled', 'enabled', 'defaultDisabled']);
export const SKILL_STATE_ACTIONS = Object.freeze(['disable', 'enable', 'default-off']);
export const SKILL_STATE_SCOPES = Object.freeze(['user', 'project']);

const NAMESPACE = 'oh-my-claudecode';
const DEFAULT_SKILLS_DIRS = Object.freeze([join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills')]);

// Claude Code native command names. A skill registered under one of them is named `omc-<name>`. Mirrors CC_NATIVE_SKILL_COMMANDS
// and toSafeSkillName in scripts/pre-tool-enforcer.mjs, which build the skill registry.
const CC_NATIVE_SKILL_COMMANDS = new Set([
  'review',
  'plan',
  'security-review',
  'init',
  'doctor',
  'help',
  'config',
  'clear',
  'compact',
  'memory',
]);

export class SkillStateConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkillStateConfigError';
  }
}

function normalizeName(name) {
  return String(name).trim().toLowerCase();
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSafeSkillName(name) {
  const normalized = name.trim();
  return CC_NATIVE_SKILL_COMMANDS.has(normalized.toLowerCase()) ? `omc-${normalized}` : normalized;
}

export function skillStatesEnabled(env = process.env) {
  return env.OMC_SKILL_STATES === '1';
}

// The name of a Skill tool input or a typed command and whether it carries the bundled namespace: `tdd`, `oh-my-claudecode:tdd`,
// `/oh-my-claudecode:tdd`. A name in another plugin's namespace has no parse, so it gives null.
function parseSkillName(raw) {
  if (typeof raw !== 'string') return null;
  const text = normalizeName(raw.replace(/^\//, ''));
  if (!text) return null;
  const colon = text.indexOf(':');
  if (colon < 0) return { name: text, namespaced: false };
  if (text.slice(0, colon) !== NAMESPACE) return null;
  const name = text.slice(colon + 1);
  return name && !name.includes(':') ? { name, namespaced: true } : null;
}

// The bundled skill a Skill tool input or a typed command names: `tdd`, `oh-my-claudecode:tdd`, `/oh-my-claudecode:tdd`.
// A name in another plugin's namespace is not a bundled skill, so it gives null.
export function bundledSkillName(raw) {
  return parseSkillName(raw)?.name ?? null;
}

// The registered name and the aliases of a SKILL.md, read from its first frontmatter block as the skill registry reads them.
function skillNamesOf(content) {
  const block = /^---[\r\n]+([\s\S]*?)[\r\n]+---/.exec(stripLeadingUtf8Bom(content));
  if (!block) return { primary: null, aliases: [] };
  const fm = block[1];
  const nameMatch = fm.match(/^name:\s*(\S+)/m);
  const primary = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, '') : null;
  const aliases = [];
  const aliasMatch = fm.match(/^aliases:\s*(.+)$/m);
  if (aliasMatch) {
    const raw = aliasMatch[1].trim();
    const tokens = raw.startsWith('[')
      ? raw.slice(1, raw.indexOf(']') === -1 ? raw.length : raw.indexOf(']')).split(',')
      : [raw.split(/\s+/)[0]];
    for (const token of tokens) {
      const clean = token.trim().replace(/^["']|["']$/g, '');
      if (clean) aliases.push(clean);
    }
  }
  return { primary, aliases };
}

// The bundled skills of the skills directories, named as the skill registry names them. `primaries` are the registered names
// (the names the state lists hold and `omc skills` shows). `invoked` maps every name a skill answers to (its registered name and
// its aliases, lowercase) to its registered name. The first claim of a name wins, and skillify is read first, as in the registry.
export function bundledSkillTable(skillsDirs = DEFAULT_SKILLS_DIRS) {
  const invoked = new Map();
  const directories = new Map();
  for (const dir of skillsDirs) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => {
      if (a.name === 'skillify') return -1;
      if (b.name === 'skillify') return 1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillPath = join(dir, entry.name, 'SKILL.md');
      if (!existsSync(skillPath)) continue;
      let names;
      try {
        names = skillNamesOf(readFileSync(skillPath, 'utf-8'));
      } catch {
        continue;
      }
      const primary = toSafeSkillName(names.primary || entry.name).toLowerCase();
      const directory = entry.name.toLowerCase();
      if (!directories.has(directory)) directories.set(directory, primary);
      for (const candidate of [primary, ...names.aliases.map(toSafeSkillName)]) {
        const key = candidate.toLowerCase();
        if (!invoked.has(key)) invoked.set(key, primary);
      }
    }
  }
  return { primaries: [...new Set(invoked.values())].sort(), invoked, directories };
}

// The state key of a Skill tool input or a typed command when it names a bundled skill: the registered name of that skill, else null.
// A namespaced name answers to the registered name and the aliases of the skill. A bare name answers to them too, but only while the
// user or the project has no command or skill of that name: their own command is never a bundled skill.
// options: cwd (the working directory; the project is its repository root), configDir (the Claude config dir), skillsDirs.
export function bundledSkillKey(raw, options = {}) {
  const parsed = parseSkillName(raw);
  if (!parsed) return null;
  const table = bundledSkillTable(options.skillsDirs ?? DEFAULT_SKILLS_DIRS);
  const primary = table.invoked.get(parsed.name) ?? (parsed.namespaced ? table.directories.get(parsed.name) : undefined);
  if (!primary) return null;
  if (parsed.namespaced) return primary;
  return ownSkillOrCommandExists(parsed.name, options) ? null : primary;
}

// The repository root that holds `cwd`: the nearest directory with a `.git` entry (a directory, or a file in a linked worktree),
// or `cwd` itself outside a repository. The project state file and the project's own commands and skills live under it.
export function skillProjectRoot(cwd) {
  const start = resolve(cwd);
  let dir = start;
  while (!existsSync(join(dir, '.git'))) {
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
  return dir;
}

// The marker OMC writes into a skill directory it installs (src/installer: markSkillAsOmcManaged, isOmcManagedSkillDir). A copy
// that carries it is OMC's bundled skill, not the user's own.
const OMC_MANAGED_SKILL_MARKER = '.omc-managed';

function isUserSkillDir(skillDir) {
  return existsSync(join(skillDir, 'SKILL.md')) && !existsSync(join(skillDir, OMC_MANAGED_SKILL_MARKER));
}

// Whether the project or the user has a command or a skill of this name: `commands/<name>.md` or a user-owned `skills/<name>/SKILL.md`.
function ownSkillOrCommandExists(name, options) {
  const dirs = [join(skillProjectRoot(options.cwd ?? process.cwd()), '.claude'), options.configDir ?? getClaudeConfigDir()];
  return dirs.some((dir) => existsSync(join(dir, 'commands', `${name}.md`)) || isUserSkillDir(join(dir, 'skills', name)));
}

export function skillStateConfigPath(scope, options = {}) {
  if (scope === 'project') return sharedProjectConfigFile(skillProjectRoot(options.cwd ?? process.cwd()));
  return join(options.configDir ?? getClaudeConfigDir(), '.omc-config.json');
}

// The config files read for a working directory, with their scope: the user file, then the `.omc/config.json` of each directory from
// `cwd` up to its repository root, nearest first, then the shared project file of the repository (the workspace root's in a multi-repo
// layout). Reads take the union of all of them. Writes go to skillStateConfigPath('project'), the shared file.
function skillStateReadFiles(options = {}) {
  const files = [{ scope: 'user', path: skillStateConfigPath('user', options) }];
  const cwd = resolve(options.cwd ?? process.cwd());
  const root = skillProjectRoot(cwd);
  const paths = new Set();
  for (let dir = cwd; ; dir = dirname(dir)) {
    paths.add(projectConfigFile(dir));
    if (dir === root) break;
  }
  paths.add(skillStateConfigPath('project', { cwd }));
  for (const path of paths) files.push({ scope: 'project', path });
  return files;
}

// The parsed config file. A missing file is an empty config; anything else that is not a JSON object throws.
function readConfigFile(path) {
  if (!existsSync(path)) return {};
  let text;
  try {
    text = readRegularFile(path);
  } catch {
    throw new SkillStateConfigError(`${path} cannot be read`);
  }
  let config;
  try {
    config = JSON.parse(stripLeadingUtf8Bom(text));
  } catch {
    throw new SkillStateConfigError(`${path} is not valid JSON`);
  }
  if (!isPlainObject(config)) throw new SkillStateConfigError(`${path} must hold a JSON object`);
  return config;
}

// The three lists of one config file. A list that is not an array of strings throws, so a bad file is never guessed at.
function listsOf(config, path) {
  const skills = config.skills === undefined ? {} : config.skills;
  if (!isPlainObject(skills)) throw new SkillStateConfigError(`${path}: skills must be an object`);
  const lists = {};
  for (const key of SKILL_STATE_LISTS) {
    const value = skills[key];
    if (value === undefined) {
      lists[key] = [];
      continue;
    }
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new SkillStateConfigError(`${path}: skills.${key} must be an array of skill names`);
    }
    lists[key] = value.map(normalizeName);
  }
  return lists;
}

export function readSkillStateLists(path) {
  return listsOf(readConfigFile(path), path);
}

// The merged lists of the user file and the project file, as Sets. A file that cannot be read or holds an invalid list throws.
export function resolveSkillStates(options = {}) {
  return collectSkillStateLists(options, null);
}

// The lists for a hook. A file that cannot be read or holds an invalid list enforces nothing, and the other file still applies.
// `omc skills list` reports the error through resolveSkillStates.
export function resolveSkillStatesFailOpen(options = {}) {
  return collectSkillStateLists(options, () => {});
}

function collectSkillStateLists(options, onUnreadable) {
  const lists = { disabled: new Set(), enabled: new Set(), defaultDisabled: new Set() };
  for (const { path } of skillStateReadFiles(options)) {
    let stored;
    try {
      stored = readSkillStateLists(path);
    } catch (error) {
      if (!onUnreadable || !(error instanceof SkillStateConfigError)) throw error;
      onUnreadable(error);
      continue;
    }
    for (const key of SKILL_STATE_LISTS) for (const name of stored[key]) lists[key].add(name);
  }
  return lists;
}

// The config files that hold a skill on a list, with the scope and the list. A file that cannot be read is skipped, as in
// resolveSkillStatesFailOpen.
export function skillStateSources(name, options = {}) {
  const bare = normalizeName(name);
  const sources = [];
  for (const { scope, path } of skillStateReadFiles(options)) {
    let stored;
    try {
      stored = readSkillStateLists(path);
    } catch (error) {
      if (!(error instanceof SkillStateConfigError)) throw error;
      continue;
    }
    for (const list of SKILL_STATE_LISTS) if (stored[list].includes(bare)) sources.push({ scope, path, list });
  }
  return sources;
}

// The state of one skill and the list that decided it: { state: 'on'|'off', by: 'protected'|'disabled'|'enabled'|'defaultDisabled'|null }.
export function skillStateOf(name, lists) {
  const bare = normalizeName(name);
  if (SKILL_STATE_PROTECTED.includes(bare)) return { state: 'on', by: 'protected' };
  if (lists.disabled.has(bare)) return { state: 'off', by: 'disabled' };
  if (lists.enabled.has(bare)) return { state: 'on', by: 'enabled' };
  if (lists.defaultDisabled.has(bare)) return { state: 'off', by: 'defaultDisabled' };
  return { state: 'on', by: null };
}

// The denial text. It names the list that decided and the scope of each file that holds the skill on that list, and gives the
// command that changes that file.
export function skillStateDenialReason(name, by, options = {}) {
  const bare = normalizeName(name);
  const holders = skillStateSources(bare, options).filter((source) => source.list === by);
  if (holders.length === 0) return `Skill ${bare} is disabled (list: ${by}). Enable it with: omc skills enable ${bare}`;
  const scopes = holders.map((source) => source.scope).join(' and ');
  const enable = holders.map((source) => `omc skills enable ${bare} --scope ${source.scope}`).join(' and ');
  return `Skill ${bare} is disabled (list: ${by} in ${scopes} scope). Enable it with: ${enable}`;
}

// Applies one action to each name in one config file and writes the file atomically. Other keys of the file are kept.
// disable: add to `disabled`. enable: remove from `disabled`, add to `enabled`. default-off: add to `defaultDisabled`, remove from `disabled` and `enabled`.
export function changeSkillStates(path, action, names) {
  if (!SKILL_STATE_ACTIONS.includes(action)) throw new SkillStateConfigError(`unknown skill state action: ${action}`);
  const config = readConfigFile(path);
  const stored = listsOf(config, path);
  const lists = Object.fromEntries(SKILL_STATE_LISTS.map((key) => [key, new Set(stored[key])]));
  for (const raw of names) {
    const name = normalizeName(raw);
    if (action === 'disable') {
      lists.disabled.add(name);
    } else if (action === 'enable') {
      lists.disabled.delete(name);
      lists.enabled.add(name);
    } else {
      lists.disabled.delete(name);
      lists.defaultDisabled.add(name);
      lists.enabled.delete(name);
    }
  }
  const skills = isPlainObject(config.skills) ? config.skills : {};
  config.skills = {
    ...skills,
    ...Object.fromEntries(SKILL_STATE_LISTS.map((key) => [key, [...lists[key]].sort()])),
  };
  atomicWriteFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}
