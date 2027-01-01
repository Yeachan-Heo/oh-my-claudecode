/**
 * Settings of the auto lint and test hook (scripts/auto-check.mjs): the `autoCheck` section of the OMC config.
 *
 * Only the user file in the Claude config directory is read, and only its `autoCheck.repos` entry for the repository of the
 * edited file (the nearest directory with a `.git` entry; a git worktree uses the entry of its main repository). A project file
 * never sets a command, so a cloned repository cannot
 * choose the command that runs, and a command set for one repository never runs in another. The command still runs the
 * repository's own code and configuration (a linter reads eslint.config.js, a test runner runs package.json scripts), so the
 * hook is for repositories the user trusts. A file that does not parse is skipped.
 *
 * Commands are argv arrays run without a shell. `{file}` in an argument is replaced by the absolute path of the edited file.
 * `{dir}` is replaced by `.` and makes the command run in the directory of the edited file, for linters that work on a package.
 * The presets name the linter for a language; an explicit `lint` entry for the same extension wins over the preset.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';

export const DEFAULT_MAX_FIX_ROUNDS = 3;
// The Stop hook has a 130 s budget in hooks/hooks.json; the test step stays below it.
export const DEFAULT_TEST_TIMEOUT_MS = 120_000;
export const MAX_TEST_TIMEOUT_MS = 120_000;
// The lint step of one edit has a 30 s hook budget; the command gets 20 s of it.
export const LINT_TIMEOUT_MS = 20_000;
// The time budget of one Stop, in ms: the test commands of all repositories share it (scripts/auto-check.mjs).
export const STOP_BUDGET_MAX_MS = 115_000;
export const STOP_BUDGET_MIN_MS = 1_000;

/** The Stop budget from OMC_AUTO_CHECK_STOP_BUDGET_MS: kept between 1000 and 115000 ms; a missing, non-numeric or non-positive value gives 115000. */
export function stopBudgetMs(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return STOP_BUDGET_MAX_MS;
  return Math.min(Math.max(value, STOP_BUDGET_MIN_MS), STOP_BUDGET_MAX_MS);
}

// A preset entry: `argv`, and `bin` when the command needs a tool the project installs (node_modules/.bin, at or above the
// session directory). Without that tool the lint step is skipped with a note instead of reporting a failure.
const ESLINT = { argv: ['npx', '--no-install', 'eslint', '{file}'], bin: 'eslint' };
const ESLINT_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];

// Linter presets (the idea of tdd-guard's LINTER_TYPE). The linter reads the configuration of the repository it runs in.
const PRESETS = {
  eslint: Object.fromEntries(ESLINT_EXTENSIONS.map(ext => [ext, ESLINT])),
  'golangci-lint': { '.go': { argv: ['golangci-lint', 'run', '{dir}'] } },
  rubocop: { '.rb': { argv: ['rubocop', '{file}'] } },
  ruff: { '.py': { argv: ['ruff', 'check', '{file}'] } },
};

function isArgv(value) {
  return Array.isArray(value)
    && value.length > 0
    && value.every(arg => typeof arg === 'string')
    && value[0].trim() !== '';
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalize(raw) {
  const section = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const lint = {};
  const preset = typeof section.preset === 'string' && Object.hasOwn(PRESETS, section.preset) ? PRESETS[section.preset] : {};
  for (const [ext, entry] of Object.entries(preset)) lint[ext] = entry;
  if (section.lint && typeof section.lint === 'object' && !Array.isArray(section.lint)) {
    for (const [ext, argv] of Object.entries(section.lint)) {
      if (isArgv(argv)) lint[ext.toLowerCase()] = { argv };
    }
  }
  return {
    lint,
    test: isArgv(section.test) ? section.test : null,
    testTimeoutMs: Math.min(positiveInteger(section.testTimeoutMs, DEFAULT_TEST_TIMEOUT_MS), MAX_TEST_TIMEOUT_MS),
    maxFixRounds: Number.isInteger(section.maxFixRounds) && section.maxFixRounds >= 0
      ? section.maxFixRounds
      : DEFAULT_MAX_FIX_ROUNDS,
  };
}

// The physical path of `path`: a link to a directory is named by its target, the way git and the saved entries name it.
function realDir(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** The nearest directory at or above `dir` with a `.git` entry, or null outside git. */
export function gitRootOf(dir) {
  let current = resolve(dir);
  while (!existsSync(join(current, '.git'))) {
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return current;
}

/**
 * The working tree of the directory `dir` and the repository it belongs to: `root` is the directory with the `.git` entry (or `dir`
 * outside git), `key` is the main repository of that tree, the name its settings are saved under. A git worktree has the key of its
 * main repository. `unresolved` is true when the `.git` entry names a link that cannot be read: the main repository is then unknown.
 */
export function repoOf(dir) {
  const root = gitRootOf(realDir(dir)) ?? realDir(dir);
  return { root, ...mainRootOf(root) };
}

/**
 * The repository of the edited `file` in the session at `sessionCwd`, or null when there is none. A file in a git repository belongs
 * to it. A file outside git belongs to the session directory when it lies under it; any other file belongs to no repository.
 */
export function repoOfFile(file, sessionCwd) {
  const dir = realDir(dirname(resolve(file)));
  if (gitRootOf(dir)) return repoOf(dir);
  const session = realDir(sessionCwd);
  const inside = relative(session, join(dir, basename(resolve(file))));
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return null;
  return { root: session, key: session, unresolved: false };
}

// A git worktree has a `.git` file with `gitdir: <path>`. It counts as a worktree of its main repository only when git links the two
// ways: the gitdir lies directly in `<main>/.git/worktrees/`, its `commondir` names `<main>/.git`, and its `gitdir` file names this
// `.git` file back. A `.git` file that another directory wrote is not such a link: that directory is a repository of its own.
// Read here without running git. A submodule's gitdir has no commondir: it is a repository of its own. A gitdir that names a link which
// cannot be read gives `unresolved`: the main repository is unknown, so the caller holds the checkout back.
// Returns { key, unresolved }.
function mainRootOf(root) {
  const own = { key: root, unresolved: false };
  const unknown = { key: root, unresolved: true };
  const dotGit = join(root, '.git');
  let text;
  try {
    // lstat: a symbolic link named .git is not a worktree link, whatever it points to.
    if (!lstatSync(dotGit).isFile()) return own;
    text = readFileSync(dotGit, 'utf-8');
  } catch (error) {
    // ENOTDIR: the path lies below a file, so it has no .git entry and is a repository of its own.
    return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? own : unknown;
  }
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  if (!gitdir) return own;
  let admin;
  try {
    admin = realpathSync(resolve(root, gitdir));
  } catch {
    return unknown;
  }
  let commondir;
  try {
    commondir = readFileSync(join(admin, 'commondir'), 'utf-8');
  } catch (error) {
    return error?.code === 'ENOENT' ? own : unknown;
  }
  try {
    const mainGit = realpathSync(resolve(admin, commondir.trim()));
    if (basename(mainGit) !== '.git' || dirname(admin) !== join(mainGit, 'worktrees')) return own;
    const back = realpathSync(resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf-8').trim()));
    return sameFile(back, dotGit) ? { key: dirname(mainGit), unresolved: false } : own;
  } catch {
    return unknown;
  }
}

// Whether two paths name one file: the volume and the file number decide. Where either is unknown (0, as some volumes report) the real paths decide.
function sameFile(one, other) {
  const [a, b] = [statSync(one, { bigint: true }), statSync(other, { bigint: true })];
  if (a.dev !== 0n && b.dev !== 0n && a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino;
  return realpathSync.native(one) === realpathSync.native(other);
}

/**
 * The `autoCheck` settings of the repository `key` (from `repoOf`): its entry in `autoCheck.repos` of the user config file, with
 * defaults for every missing or invalid field. A repository with no entry gets null: the hook does nothing for its files.
 */
export function readAutoCheckConfig(key) {
  const repos = userAutoCheck()?.repos;
  let section;
  if (repos && typeof repos === 'object' && !Array.isArray(repos)) {
    for (const [name, value] of Object.entries(repos)) {
      if (realDir(name) === key) section = value;
    }
  }
  return section === undefined ? null : normalize(section);
}

// The `autoCheck` object of the user config file, or null when the file is missing, does not parse or has no such object.
function userAutoCheck() {
  try {
    const section = JSON.parse(readFileSync(join(getClaudeConfigDir(), '.omc-config.json'), 'utf-8'))?.autoCheck;
    return section && typeof section === 'object' && !Array.isArray(section) ? section : null;
  } catch {
    return null;
  }
}

/** True when the user config has an entry in `autoCheck.repos`. Without one the hook reads nothing else. */
export function hasAutoCheckEntries() {
  const repos = userAutoCheck()?.repos;
  return !!repos && typeof repos === 'object' && !Array.isArray(repos) && Object.keys(repos).length > 0;
}

/** True when `autoCheck` has `lint`, `test` or `preset` at its top and the user config has no entry: the settings of the release before the entries, which are no longer read once an entry exists. */
export function hasLegacyAutoCheck() {
  const section = userAutoCheck();
  return !hasAutoCheckEntries() && !!section && ['lint', 'test', 'preset'].some(name => Object.hasOwn(section, name));
}

/** True when the auto check hook runs for `file` edited in the session at `cwd`: OMC_AUTO_CHECK is not 0 and the file's repository has an entry. */
export function autoCheckRunsFor(cwd, file) {
  if (process.env.OMC_AUTO_CHECK === '0') return false;
  const repo = repoOfFile(resolve(cwd, file), cwd);
  return repo !== null && readAutoCheckConfig(repo.key) !== null;
}

// On Windows the tool is a `.cmd` shim as well, so both names count there.
function installedAbove(dir, bin) {
  const names = process.platform === 'win32' ? [bin, `${bin}.cmd`] : [bin];
  let current = dir;
  for (;;) {
    if (names.some(name => existsSync(join(current, 'node_modules', '.bin', name)))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The lint command for `file`, or null when no command is set for its extension. `cwd` is the directory the command runs in,
 * unless the argv has `{dir}`: then it is the file's directory. `skip` names why the command does not run, or is null.
 */
export function lintArgvFor(config, file, cwd) {
  const entry = config.lint[extname(file).toLowerCase()];
  if (!entry) return null;
  const argv = entry.argv.map(arg => arg.replace(/\{file\}|\{dir\}/g, token => (token === '{file}' ? file : '.')));
  const inFileDir = entry.argv.some(arg => arg.includes('{dir}'));
  const skip = entry.bin && !installedAbove(cwd, entry.bin)
    ? `${entry.bin} is not installed in this project (no node_modules/.bin/${entry.bin} at or above ${cwd})`
    : null;
  return { argv, cwd: inFileDir ? dirname(file) : cwd, skip };
}

// Windows starts these package managers through a `.cmd` shim, which spawnSync cannot start without a shell.
const WINDOWS_SHIMS = new Set(['npm', 'npx', 'pnpm', 'yarn']);
// Inside cmd.exe's double quotes `%` and `!` still expand, and a `"` ends the quoted argument, so an argument with one of them is refused.
const CMD_UNSAFE = /["%!\r\n]/;

// The `.cmd` shim is looked up in `pathEnv` the way cmd.exe would find it, so a missing package manager is seen before cmd.exe starts.
function onPath(file, pathEnv, platform) {
  const separator = platform === 'win32' ? ';' : ':';
  return pathEnv.split(separator).some(dir => dir !== '' && existsSync(join(dir, file)));
}

/**
 * How to start `argv` on `platform`: `{ command, args, windowsVerbatimArguments }`; `{ missing }` when a Windows package manager has
 * no `.cmd` shim on `pathEnv`; or `{ refused }` when an argument cannot be given to cmd.exe as it is. Only the Windows package
 * managers go through cmd.exe, and every argument is quoted there.
 */
export function spawnSpecFor(argv, platform = process.platform, comspec = process.env.ComSpec || 'cmd.exe', pathEnv = process.env.PATH || '') {
  if (platform !== 'win32' || !WINDOWS_SHIMS.has(argv[0])) {
    return { command: argv[0], args: argv.slice(1), windowsVerbatimArguments: false };
  }
  if (!onPath(`${argv[0]}.cmd`, pathEnv, platform)) return { missing: argv[0] };
  if (argv.some(arg => CMD_UNSAFE.test(arg))) return { refused: `${argv[0]} argument has a character cmd.exe would expand` };
  const line = [`${argv[0]}.cmd`, ...argv.slice(1).map(arg => `"${arg}"`)].join(' ');
  return { command: comspec, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml', '.eslintrc'];

function readOrEmpty(path) {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return '';
  }
}

/** The lint preset and the test command that the files of the repository at `root` suggest, for the setup question. */
export function detectAutoCheck(root) {
  const found = { preset: null, test: null };
  if (ESLINT_CONFIGS.some(name => existsSync(join(root, name)))) found.preset = 'eslint';
  else if (existsSync(join(root, 'ruff.toml')) || existsSync(join(root, '.ruff.toml')) || /\[tool\.ruff/.test(readOrEmpty(join(root, 'pyproject.toml')))) found.preset = 'ruff';
  else if (['.golangci.yml', '.golangci.yaml'].some(name => existsSync(join(root, name)))) found.preset = 'golangci-lint';
  else if (existsSync(join(root, '.rubocop.yml'))) found.preset = 'rubocop';
  const scripts = (() => {
    try {
      return JSON.parse(readOrEmpty(join(root, 'package.json')))?.scripts;
    } catch {
      return undefined;
    }
  })();
  if (typeof scripts?.test === 'string' && !/no test specified/.test(scripts.test)) found.test = ['npm', 'test'];
  return found;
}

/**
 * Applies the setup answer to the `autoCheck.repos` entry of the repository of `cwd` (its key from `repoOf`) in the user config file.
 * A field the answer names is set when it has a valid value and removed when it is null ("no"); a field the answer does not name is
 * kept, and so are the other keys of the entry. An entry left without fields is removed. A config file that does not parse is an
 * error: it is not overwritten.
 */
export function saveAutoCheckEntry(cwd, text) {
  const answer = JSON.parse(text);
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('setup answer must be a JSON object');
  const path = join(getClaudeConfigDir(), '.omc-config.json');
  const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : {};
  const { key } = repoOf(cwd);
  const section = config.autoCheck && typeof config.autoCheck === 'object' && !Array.isArray(config.autoCheck) ? config.autoCheck : {};
  const repos = section.repos && typeof section.repos === 'object' && !Array.isArray(section.repos) ? section.repos : {};
  const name = Object.keys(repos).find(k => realDir(k) === key) ?? key;
  const entry = repos[name] && typeof repos[name] === 'object' && !Array.isArray(repos[name]) ? { ...repos[name] } : {};
  if (Object.hasOwn(answer, 'preset')) {
    if (typeof answer.preset === 'string' && Object.hasOwn(PRESETS, answer.preset)) entry.preset = answer.preset;
    else delete entry.preset;
  }
  if (Object.hasOwn(answer, 'test')) {
    if (isArgv(answer.test)) entry.test = answer.test;
    else delete entry.test;
  }
  if (Object.keys(entry).length > 0) repos[name] = entry;
  else delete repos[name];
  section.repos = repos;
  config.autoCheck = section;
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return key;
}
