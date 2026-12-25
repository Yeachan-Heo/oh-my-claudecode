/**
 * Settings of the auto lint and test hook (scripts/auto-check.mjs): the `autoCheck` section of the OMC config.
 *
 * Only the user file in the Claude config directory is read, and only its `autoCheck.repos` entry for the repository of the
 * edited file (the nearest directory with a `.git` entry). A project file never sets a command, so a cloned repository cannot
 * choose the command that runs, and a command set for one repository never runs in another. The command still runs the
 * repository's own code and configuration (a linter reads eslint.config.js, a test runner runs package.json scripts), so the
 * hook is for repositories the user trusts. A file that does not parse is skipped.
 *
 * Commands are argv arrays run without a shell. `{file}` in an argument is replaced by the absolute path of the edited file.
 * `{dir}` is replaced by `.` and makes the command run in the directory of the edited file, for linters that work on a package.
 * The presets name the linter for a language; an explicit `lint` entry for the same extension wins over the preset.
 */

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname, extname, join, resolve } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';

export const DEFAULT_MAX_FIX_ROUNDS = 3;
// The Stop hook has a 130 s budget in hooks/hooks.json; the test step stays below it.
export const DEFAULT_TEST_TIMEOUT_MS = 120_000;
export const MAX_TEST_TIMEOUT_MS = 120_000;
// The lint step of one edit has a 30 s hook budget; the command gets 20 s of it.
export const LINT_TIMEOUT_MS = 20_000;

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

/** The root of the repository of `cwd`: the nearest directory at or above it with a `.git` entry, or `cwd` outside git. */
export function repoRootOf(cwd) {
  const start = resolve(cwd);
  let current = start;
  while (!existsSync(join(current, '.git'))) {
    const parent = dirname(current);
    if (parent === current) return start;
    current = parent;
  }
  return current;
}

/**
 * The `autoCheck` settings of the repository of `cwd`: its entry in `autoCheck.repos` of the user config file, with defaults for
 * every missing or invalid field. A repository with no entry gets the defaults, which run no command.
 */
export function readAutoCheckConfig(cwd) {
  let repos;
  try {
    repos = JSON.parse(readFileSync(join(getClaudeConfigDir(), '.omc-config.json'), 'utf-8'))?.autoCheck?.repos;
  } catch {
    // A file that is missing or does not parse gives the defaults.
  }
  const root = repoRootOf(cwd);
  let section;
  if (repos && typeof repos === 'object' && !Array.isArray(repos)) {
    for (const [key, value] of Object.entries(repos)) {
      if (resolve(key) === root) section = value;
    }
  }
  return normalize(section);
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

/**
 * How to start `argv` on `platform`: `{ command, args, windowsVerbatimArguments }`, or `{ refused }` when an argument cannot be
 * given to cmd.exe as it is. Only the Windows package managers go through cmd.exe, and every argument is quoted there.
 */
export function spawnSpecFor(argv, platform = process.platform, comspec = process.env.ComSpec || 'cmd.exe') {
  if (platform !== 'win32' || !WINDOWS_SHIMS.has(argv[0])) {
    return { command: argv[0], args: argv.slice(1), windowsVerbatimArguments: false };
  }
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
 * Writes the answered fields (`preset`, `test`) as the `autoCheck.repos` entry of the repository of `cwd` in the user config file,
 * keeping every other key. A config file that does not parse is an error: it is not overwritten.
 */
export function saveAutoCheckEntry(cwd, text) {
  const answer = JSON.parse(text);
  const entry = {};
  if (typeof answer.preset === 'string') entry.preset = answer.preset;
  if (Array.isArray(answer.test)) entry.test = answer.test;
  const path = join(getClaudeConfigDir(), '.omc-config.json');
  const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : {};
  const root = repoRootOf(cwd);
  const section = config.autoCheck && typeof config.autoCheck === 'object' ? config.autoCheck : {};
  section.repos = { ...(section.repos && typeof section.repos === 'object' ? section.repos : {}), [root]: entry };
  config.autoCheck = section;
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return root;
}
