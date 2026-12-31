/**
 * The check plan for a change: which lint, type and test commands run, in which directory, and whether they run the related
 * tests only or the full command. Synchronous, because ralphVerify returns a number and calls these functions directly.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseYaml } from 'yaml';
import { detectAutoCheck, readAutoCheckConfig, repoOf } from '../../../scripts/lib/auto-check-config.mjs';
import { globToRegExp } from '../../../scripts/lib/glob.mjs';

export type CheckKind = 'lint' | 'types' | 'tests';

export interface BaseRef {
  sha: string;
  label: string;
  full: boolean;
}

export interface ChangedPath {
  path: string;
  /** The first letter of git's status (`M`, `A`, `D`, `T`), or `?` for an untracked file. */
  status: string;
}

export interface NamedByTest {
  file: string;
  test: string;
}

export interface PlannedCheck {
  name: CheckKind;
  /** Absolute directory the command runs in. */
  cwd: string;
  argv: string[];
  fullArgv: string[];
  scope: 'related' | 'full';
}

export interface ChecksPlan {
  base: BaseRef;
  /** Repository-relative paths of every change against the base, deleted files included. */
  changed: string[];
  checks: PlannedCheck[];
  /** Code files that no command of any kind covers. */
  uncovered: string[];
  notes: string[];
  status?: 'no-changes' | 'unknown';
}

export type RelatedVerdict = 'passed' | 'run-full' | 'failed';

interface Command {
  full: string[];
  /** Whether a changed file is checked by this command in a related run. */
  covers: (file: string) => boolean;
  /** Whether a changed file is code that a related run cannot check, so the command runs in full. */
  unhandled?: (file: string) => boolean;
  /** The argv for the covered files of a related run, relative to `dir`. Without it the command runs in full. */
  related?: (files: string[], dir: string) => string[];
  /** Whether a run of this command in its own directory also checks the package in `dir` (a member of a Cargo workspace). */
  reaches?: (dir: string) => boolean;
}

interface Repo {
  root: string;
  sha: string;
  /** The user's `test` command for the repository, unless it is `npm test`, which means the test script. */
  userTest: string[] | null;
  workspaces: { include: RegExp[]; exclude: RegExp[] };
  packages: Map<string, Record<string, unknown> | null>;
  presets: Map<string, string | null>;
  commands: Map<string, Command | null>;
}

const KINDS: readonly CheckKind[] = ['lint', 'types', 'tests'];
const BASE_CANDIDATES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
const MAX_RELATED_FILES = 200;
// cmd.exe refuses a command line longer than 8191 characters, so a related run with a longer argv runs the whole command.
const MAX_RELATED_ARGV_CHARS = 7000;
const JS_TS = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts', 'vue', 'svelte']);
const DOCS = new Set(['md', 'rst', 'adoc']);
const TSC_FILES = new Set(['ts', 'tsx', 'mts', 'cts']);
const TSC_JS_FILES = new Set(['js', 'jsx', 'mjs', 'cjs']);
const OTHER_CODE = new Set(['py', 'go', 'rs', 'rb']);
const ESLINT_EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'];
const MARKER_FILES = new Set(['pyproject.toml', 'go.mod', 'Cargo.toml', 'package.json']);
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;
type PackageManager = (typeof PACKAGE_MANAGERS)[number];
// The lock file of each package manager. Without a `packageManager` field, the first lock file found names the manager.
const LOCKFILES: ReadonlyArray<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];
// Config files that change how the checks run. package.json, lock files and tsconfig are JSON-like, so they count as non-code.
const CHECK_CONFIG = /^(?:vitest\.(?:config|workspace)|jest\.config|eslint\.config)\.[^/]+$|^\.eslintrc(?:\.[^/]+)?$/;
// A path written after an import, require or mock call. The path there is an import, not a read of the file.
const IMPORT_PATH = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\b(?:vi|jest)\.(?:mock|doMock|unmock|importActual|importMock|requireActual|requireMock)\s*\(\s*)(['"])[^'"]*\1/g;
// Shell syntax in a script: such a script runs more than one command, so it has no related form.
const SHELL_SYNTAX = /[&|;<>$()`]/;
const GLOB_SYNTAX = /[*?[\]{}!]/;
const QUOTE_SYNTAX = /['"\\]/;
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const TESTS_LINE = /^\s*Tests:?\s.*\b[1-9]\d* (?:passed|failed)\b/m;

const extOf = (path: string): string => posix.extname(path).slice(1).toLowerCase();
const isJsTs = (path: string): boolean => JS_TS.has(extOf(path));
const isDoc = (path: string): boolean => DOCS.has(extOf(path));
const isCode = (path: string): boolean => isJsTs(path) || OTHER_CODE.has(extOf(path));
const isTestFile = (path: string): boolean => /\.(?:test|spec)\./.test(posix.basename(path));
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const relativeTo = (dir: string, file: string): string => (dir === '.' ? file : posix.relative(dir, file));
const trimSlashes = (path: string): string => path.replace(/\/+$/, '') || '.';
const under = (file: string, base: string): boolean => base === '.' || file === base || file.startsWith(`${base}/`);
const argvChars = (argv: readonly string[]): number => argv.reduce((total, arg) => total + arg.length + 1, 0);

interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

/** Runs git without the variables that would point it at another repository or index. `input`, when given, is its stdin. */
function git(root: string, args: readonly string[], input?: string): GitRun {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  const run = spawnSync('git', [...args], {
    cwd: root,
    encoding: 'utf8',
    env,
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    timeout: 60_000,
    windowsHide: true,
  });
  if (run.error) throw new Error(`git ${args[0]} did not run: ${run.error.message}`);
  return { status: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
}

function gitOk(root: string, args: readonly string[]): string {
  const run = git(root, args);
  if (run.status !== 0) throw new Error(run.stderr.trim() || `git ${args[0]} failed`);
  return run.stdout;
}

function commitOf(root: string, rev: string): string | null {
  const run = git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return run.status === 0 ? run.stdout.trim() : null;
}

function currentBranch(root: string): string | null {
  const run = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return run.status === 0 ? run.stdout.trim() : null;
}

/**
 * The base the change is measured from: the first of `base`, origin/HEAD, origin/main, origin/master, main and master that exists,
 * and the merge base of that with HEAD. `full` is set when the change cannot be told apart from the base: no base exists, the base
 * is the branch checked out, or HEAD sits at the base with nothing changed, on that branch or detached.
 */
export function resolveBase(root: string, base?: string): BaseRef {
  const head = commitOf(root, 'HEAD');
  if (head === null) throw new Error('The repository has no commit, so there is no base to compare with.');
  const current = currentBranch(root);
  for (const candidate of base === undefined ? BASE_CANDIDATES : [base]) {
    if (commitOf(root, candidate) === null) {
      if (base !== undefined) throw new Error(`The base does not resolve to a commit: ${base}`);
      continue;
    }
    const mergeBase = git(root, ['merge-base', candidate, 'HEAD']);
    if (mergeBase.status !== 0) break;
    const sha = mergeBase.stdout.trim();
    const name = git(root, ['rev-parse', '--abbrev-ref', candidate]).stdout.trim().replace(/^origin\//, '');
    const full =
      candidate === current ||
      (sha === head && (current === null || current === name) && changeSince(root, sha).length === 0);
    return { sha, label: candidate, full };
  }
  return { sha: head, label: 'HEAD', full: true };
}

/** The changes against `sha`: tracked changes to the working tree and untracked files. The `.omc/` directory is not a change. */
export function changeSince(root: string, sha: string): ChangedPath[] {
  const fields = gitOk(root, ['diff', '--name-status', '--no-renames', '-z', sha]).split('\0');
  const changes: ChangedPath[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ status: fields[i].charAt(0), path: fields[i + 1] });
  for (const path of gitOk(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (path !== '') changes.push({ status: '?', path });
  }
  return changes
    .filter(change => !change.path.startsWith('.omc/'))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The test files that name a changed file other than through an import, read or run by path: the file name appears in a line of
 * a `*.test.*` or `*.spec.*` file after the import path has been taken out of that line.
 */
export function namedByTests(root: string, files: readonly string[]): NamedByTest[] {
  const sources = files.filter(file => !isTestFile(file));
  if (sources.length === 0) return [];
  // The names go in on stdin: one command-line argument per name overflows the limit on Windows.
  const names = [...new Set(sources.map(file => posix.basename(file)))];
  const run = git(root, ['grep', '--untracked', '-I', '-z', '-F', '-f', '-', '--', '*.test.*', '*.spec.*'], `${names.join('\n')}\n`);
  if (run.status === 1) return [];
  if (run.status !== 0) throw new Error(run.stderr.trim() || 'git grep failed');
  const pairs = new Map<string, NamedByTest>();
  // Without -n each record is `<path>\0<line text>`, one record per line.
  for (const record of run.stdout.split('\n')) {
    const nul = record.indexOf('\0');
    if (nul < 0) continue;
    const test = record.slice(0, nul);
    const text = record.slice(nul + 1).replace(IMPORT_PATH, '');
    for (const file of sources) {
      if (text.includes(posix.basename(file))) pairs.set(`${file}\0${test}`, { file, test });
    }
  }
  return [...pairs.values()];
}

/** The verdict for a related run: `passed` when tests ran, `run-full` when none did, `failed` otherwise. */
export function judgeRelated(exitCode: number, output: string): RelatedVerdict {
  const text = output.replace(ANSI, '');
  if (exitCode === 0) return ranTests(text) ? 'passed' : 'run-full';
  if (text.includes('No test files found') || text.includes('No tests found')) return 'run-full';
  return 'failed';
}

/** Whether the output reports at least one test that passed or failed (the line Vitest and Jest share). */
export function ranTests(output: string): boolean {
  return TESTS_LINE.test(output.replace(ANSI, ''));
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function readObject(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function hasFile(repo: Repo, dir: string, name: string): boolean {
  return existsSync(join(repo.root, dir, name));
}

function packageOf(repo: Repo, dir: string): Record<string, unknown> | null {
  let pkg = repo.packages.get(dir);
  if (pkg === undefined) {
    pkg = readObject(join(repo.root, dir, 'package.json'));
    repo.packages.set(dir, pkg);
  }
  return pkg;
}

function scriptText(repo: Repo, dir: string, name: string): string | null {
  const scripts = packageOf(repo, dir)?.scripts;
  const text = isObject(scripts) ? scripts[name] : undefined;
  return typeof text === 'string' ? text : null;
}

/** The package manager of the package in `dir`: from the `packageManager` field or a lock file of `dir`, else of the nearest directory above it. npm when none. */
function packageManagerOf(repo: Repo, dir: string): PackageManager {
  for (let current = dir; ; current = posix.dirname(current)) {
    const declared = packageOf(repo, current)?.packageManager;
    const name = typeof declared === 'string' ? declared.split('@')[0] : '';
    const named = PACKAGE_MANAGERS.find(manager => manager === name);
    if (named !== undefined) return named;
    for (const [file, manager] of LOCKFILES) if (hasFile(repo, current, file)) return manager;
    if (current === '.') return 'npm';
  }
}

/** The argv that runs the package script `name` with the package manager `pm`. */
function scriptArgv(pm: PackageManager, name: string): string[] {
  return [pm, 'run', name];
}

/** The argv that runs the project's binary `bin` in `dir` with `pm`: npx without an install for npm, the exec form for the others. */
function binArgv(repo: Repo, dir: string, pm: PackageManager, bin: string): string[] {
  switch (pm) {
    case 'npm':
      return ['npx', '--no-install', bin];
    case 'pnpm':
      return ['pnpm', 'exec', bin];
    case 'yarn':
      // `yarn <name>` runs a script of that name before it runs a binary, so a script named like the binary runs the script.
      return scriptText(repo, dir, bin) === null ? ['yarn', bin] : [binPath(repo, dir, bin)];
    case 'bun':
      return ['bunx', '--no-install', bin];
  }
}

/** The path of the binary `bin` relative to `dir`, in the nearest node_modules/.bin at or above `dir`. */
function binPath(repo: Repo, dir: string, bin: string): string {
  let current = dir;
  while (current !== '.' && !existsSync(join(repo.root, current, 'node_modules', '.bin', bin))) {
    current = posix.dirname(current);
  }
  return posix.join(posix.relative(dir, current), 'node_modules', '.bin', bin);
}

/** A directory that owns the files under it: it has a Python, Go or Rust project file, or a package.json with a `scripts` field. */
function isMarker(repo: Repo, dir: string): boolean {
  return (
    hasFile(repo, dir, 'pyproject.toml') ||
    hasFile(repo, dir, 'go.mod') ||
    hasFile(repo, dir, 'Cargo.toml') ||
    isObject(packageOf(repo, dir)?.scripts)
  );
}

/** The nearest directory at or above the file's directory that is a marker, up to the repository root. */
function ownerOf(repo: Repo, path: string): string {
  let dir = posix.dirname(path);
  while (dir !== '.' && !isMarker(repo, dir)) dir = posix.dirname(dir);
  return dir;
}

function workspaceMatchers(root: string): { include: RegExp[]; exclude: RegExp[] } {
  const patterns: unknown[] = [];
  const workspaces = readObject(join(root, 'package.json'))?.workspaces;
  if (Array.isArray(workspaces)) patterns.push(...workspaces);
  else if (isObject(workspaces) && Array.isArray(workspaces.packages)) patterns.push(...workspaces.packages);
  try {
    const doc: unknown = parseYaml(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'));
    if (isObject(doc) && Array.isArray(doc.packages)) patterns.push(...doc.packages);
  } catch {
    // No pnpm workspace file, or one that does not parse: it gives no patterns.
  }
  const strings = patterns.filter((pattern): pattern is string => typeof pattern === 'string');
  return {
    include: globsOf(strings.filter(pattern => !pattern.startsWith('!'))),
    exclude: globsOf(strings.filter(pattern => pattern.startsWith('!')).map(pattern => pattern.slice(1))),
  };
}

/** One expression per path that the workspace patterns name; each `{a,b}` alternative is a path of its own. */
function globsOf(patterns: readonly string[]): RegExp[] {
  return patterns.flatMap(pattern =>
    expandBraces(pattern.replace(/^\.\//, '').replace(/\/$/, '')).map(path => globToRegExp(path)),
  );
}

/** The patterns that a glob with `{a,b}` alternatives stands for. A brace without a comma is part of a name and stays. */
function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (match === null) return [pattern];
  const [whole, body] = match;
  const before = pattern.slice(0, match.index);
  const after = pattern.slice(match.index + whole.length);
  return body.split(',').flatMap(option => expandBraces(before + option + after));
}

/** The members and excluded paths of the Cargo workspace at the root, or null when the root Cargo.toml has no `[workspace]` table. */
function cargoWorkspaceOf(root: string): { include: RegExp[]; exclude: RegExp[] } | null {
  const text = readText(join(root, 'Cargo.toml')).replace(/\r\n/g, '\n');
  const header = /^[ \t]*\[workspace\][ \t]*(?:#.*)?$/m.exec(text);
  if (header === null) return null;
  // The table runs from its header to the next table header.
  const body = text.slice(header.index + header[0].length).split(/^[ \t]*\[/m)[0];
  const table = stripTomlComments(body);
  return { include: globsOf(tomlStrings(table, 'members')), exclude: globsOf(tomlStrings(table, 'exclude')) };
}

/** The TOML text with its comments removed: a `#` outside a string starts a comment that runs to the end of its line. */
function stripTomlComments(text: string): string {
  return text
    .split('\n')
    .map(line => {
      let quote = '';
      for (let i = 0; i < line.length; i++) {
        const char = line.charAt(i);
        if (quote !== '') {
          if (char === '\\' && quote === '"') i++;
          else if (char === quote) quote = '';
        } else if (char === '"' || char === "'") {
          quote = char;
        } else if (char === '#') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

/** The quoted strings of the array `key = [...]` in a TOML table. */
function tomlStrings(table: string, key: string): string[] {
  const array = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(table);
  return [...(array?.[1] ?? '').matchAll(/["']([^"']*)["']/g)].map(match => match[1]);
}

/** Whether the root package covers `dir`: the root itself, or a package.json directory that matches a workspace pattern. */
function coversDir(repo: Repo, dir: string): boolean {
  if (dir === '.') return true;
  if (!hasFile(repo, dir, 'package.json')) return false;
  return repo.workspaces.include.some(re => re.test(dir)) && !repo.workspaces.exclude.some(re => re.test(dir));
}

function presetOf(repo: Repo, dir: string): string | null {
  let preset = repo.presets.get(dir);
  if (preset === undefined) {
    preset = detectAutoCheck(resolve(repo.root, dir)).preset;
    repo.presets.set(dir, preset);
  }
  return preset;
}

/** The eslint lint script when it has the form the related run can filter: flags from a fixed list and plain paths, no quotes. */
function eslintCommand(repo: Repo, dir: string, script: string): Command | null {
  if (SHELL_SYNTAX.test(script) || QUOTE_SYNTAX.test(script)) return null;
  const tokens = script.trim().split(/\s+/);
  if (tokens[0] !== 'eslint') return null;
  const flags: string[] = [];
  const paths: string[] = [];
  const extensions: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--quiet' || token === '--cache') {
      flags.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const name = token.startsWith('--') && eq > 0 ? token.slice(0, eq) : token;
    if (name !== '--max-warnings' && name !== '--ext') {
      if (token.startsWith('-') || GLOB_SYNTAX.test(token)) return null;
      paths.push(token);
      continue;
    }
    const value = eq > 0 ? token.slice(eq + 1) : tokens[i + 1];
    if (eq < 0) i += 1;
    if (value === undefined || value === '' || value.startsWith('-')) return null;
    flags.push(name, value);
    if (name === '--ext') {
      extensions.push(
        ...value
          .split(',')
          .map(ext => ext.trim().replace(/^\./, '').toLowerCase())
          .filter(ext => ext !== ''),
      );
    }
  }
  const bases = paths.length > 0 ? paths.map(path => trimSlashes(posix.join(dir, path))) : [dir];
  const exts = extensions.length > 0 ? extensions : ESLINT_EXTENSIONS;
  const pm = packageManagerOf(repo, dir);
  const bin = binArgv(repo, dir, pm, 'eslint');
  return {
    full: scriptArgv(pm, 'lint'),
    covers: file => exts.includes(extOf(file)) && bases.some(base => under(file, base)),
    // A file under the lint paths that the extensions do not name, such as .vue or .svelte: the whole script runs.
    unhandled: file => isJsTs(file) && !exts.includes(extOf(file)) && bases.some(base => under(file, base)),
    related: (files, cwd) => {
      const noWarnIgnored = readdirSync(join(repo.root, cwd)).some(name => name.startsWith('eslint.config.'));
      return [
        ...bin,
        ...flags,
        ...(noWarnIgnored ? ['--no-warn-ignored'] : []),
        ...files.map(file => `./${relativeTo(cwd, file)}`),
      ];
    },
  };
}

function lintCommand(repo: Repo, dir: string): Command | null {
  const script = scriptText(repo, dir, 'lint');
  if (script !== null) {
    // An eslint script that cannot be filtered runs in full, and it checks JS and TS files only.
    const runsEslint = /(?:^|[\s&|;(])eslint(?:\s|$)/.test(script);
    const fallback: Command = { full: scriptArgv(packageManagerOf(repo, dir), 'lint'), covers: runsEslint ? isJsTs : isCode };
    return eslintCommand(repo, dir, script) ?? fallback;
  }
  switch (presetOf(repo, dir)) {
    case 'ruff':
      return { full: ['ruff', 'check'], covers: file => extOf(file) === 'py' };
    case 'rubocop':
      return { full: ['rubocop'], covers: file => extOf(file) === 'rb' };
    case 'golangci-lint':
      return { full: ['golangci-lint', 'run'], covers: file => extOf(file) === 'go' };
    default:
      return null;
  }
}

/** The project's tsconfig.json, or null when it is missing or is not an object. */
function tsconfigOf(repo: Repo, dir: string): Record<string, unknown> | null {
  const config: unknown = parseJsonc(readText(join(repo.root, dir, 'tsconfig.json')));
  return isObject(config) ? config : null;
}

/** Whether the tsconfig has no `references` and no empty `files`, so a plain `tsc --noEmit` checks it. */
function tsconfigQualifies(config: Record<string, unknown>): boolean {
  const { references, files } = config;
  return references === undefined && !(Array.isArray(files) && files.length === 0);
}

/** Whether a local tsc is installed in `dir` or in a directory above it, up to the repository root. */
function localTsc(repo: Repo, dir: string): boolean {
  const names = process.platform === 'win32' ? ['tsc', 'tsc.cmd'] : ['tsc'];
  let current = dir;
  for (;;) {
    if (names.some(name => existsSync(join(repo.root, current, 'node_modules', '.bin', name)))) return true;
    if (current === '.') return false;
    current = posix.dirname(current);
  }
}

function typesCommand(repo: Repo, dir: string): Command | null {
  const pm = packageManagerOf(repo, dir);
  if (scriptText(repo, dir, 'typecheck') !== null) return { full: scriptArgv(pm, 'typecheck'), covers: isJsTs };
  const config = tsconfigOf(repo, dir);
  if (config === null || !tsconfigQualifies(config) || !localTsc(repo, dir)) return null;
  // A bare tsc checks .ts files, and .js files only with allowJs. It never checks .vue or .svelte files.
  const compilerOptions = config.compilerOptions;
  const allowJs = isObject(compilerOptions) && compilerOptions.allowJs === true;
  const covers = (file: string): boolean => TSC_FILES.has(extOf(file)) || (allowJs && TSC_JS_FILES.has(extOf(file)));
  return { full: [...binArgv(repo, dir, pm, 'tsc'), '--noEmit'], covers };
}

function scriptTestCommand(repo: Repo, dir: string, name: string, text: string): Command {
  const pm = packageManagerOf(repo, dir);
  const run = scriptArgv(pm, name);
  // npm needs `--` before the arguments of the script; pnpm, yarn and bun pass them on without it.
  const separator = pm === 'npm' ? ['--'] : [];
  const tokens = text.trim().split(/\s+/);
  const runner = tokens[0];
  // vitest and jest check the JS and TS files they find; any other script is taken to check all code.
  const covers = runner === 'vitest' || runner === 'jest' ? isJsTs : isCode;
  if (SHELL_SYNTAX.test(text) || (runner !== 'vitest' && runner !== 'jest')) return { full: run, covers };
  if (runner === 'vitest') {
    const runsAlready = tokens.includes('run') || tokens.includes('--run');
    return {
      full: run,
      covers,
      related: () => [...run, ...separator, ...(runsAlready ? [] : ['--run']), '--changed', repo.sha],
    };
  }
  return { full: run, covers, related: () => [...run, ...separator, `--changedSince=${repo.sha}`] };
}

function pytestConfigured(repo: Repo, dir: string): boolean {
  if (hasFile(repo, dir, 'pytest.ini')) return true;
  return /^\s*\[tool\.pytest/m.test(readText(join(repo.root, dir, 'pyproject.toml')));
}

/** `cargo test` in a crate. At the root of a Cargo workspace it is `cargo test --workspace`, which also tests every member. */
function cargoTestCommand(repo: Repo, dir: string): Command {
  const covers = (file: string): boolean => extOf(file) === 'rs';
  const workspace = dir === '.' ? cargoWorkspaceOf(repo.root) : null;
  if (workspace === null) return { full: ['cargo', 'test'], covers };
  return {
    full: ['cargo', 'test', '--workspace'],
    covers,
    reaches: path => workspace.include.some(re => re.test(path)) && !workspace.exclude.some(re => re.test(path)),
  };
}

function testsCommand(repo: Repo, dir: string): Command | null {
  if (dir === '.' && repo.userTest !== null) return { full: repo.userTest, covers: isCode };
  for (const name of ['test', 'test:run']) {
    const text = scriptText(repo, dir, name);
    if (text !== null && !/no test specified/.test(text)) return scriptTestCommand(repo, dir, name, text);
  }
  if (hasFile(repo, dir, 'go.mod')) return { full: ['go', 'test', './...'], covers: file => extOf(file) === 'go' };
  // A member of a Cargo workspace that the root test command reaches is tested by it; the member's own command still runs.
  if (hasFile(repo, dir, 'Cargo.toml') && !(dir !== '.' && reachedByRootTests(repo, dir))) return cargoTestCommand(repo, dir);
  if (pytestConfigured(repo, dir)) return { full: ['pytest'], covers: file => extOf(file) === 'py' };
  return null;
}

function buildCommand(repo: Repo, dir: string, kind: CheckKind): Command | null {
  if (kind === 'lint') return lintCommand(repo, dir);
  if (kind === 'types') return typesCommand(repo, dir);
  return testsCommand(repo, dir);
}

function commandOf(repo: Repo, dir: string, kind: CheckKind): Command | null {
  const key = `${kind}\0${dir}`;
  let command = repo.commands.get(key);
  if (command === undefined) {
    command = buildCommand(repo, dir, kind);
    repo.commands.set(key, command);
  }
  return command;
}

/** Whether the root test command reaches `dir` without being its package: a member of a Cargo workspace that the root runs. */
function reachedByRootTests(repo: Repo, dir: string): boolean {
  return commandOf(repo, '.', 'tests')?.reaches?.(dir) ?? false;
}

/** Every package directory of the repository that has a marker file and is not covered by the root package. */
function separateProjects(repo: Repo): string[] {
  const dirs = new Set<string>();
  for (const path of gitOk(repo.root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (!MARKER_FILES.has(posix.basename(path))) continue;
    const dir = posix.dirname(path);
    if (dir !== '.' && !coversDir(repo, dir) && isMarker(repo, dir) && !reachedByRootTests(repo, dir)) dirs.add(dir);
  }
  return [...dirs].sort();
}

/**
 * The checks for the change since the base. The root command runs once when the root covers a changed directory (or with `full`);
 * every other changed directory runs its own command, and so does a covered one whose root has no command of that kind.
 */
export function planChecks(root: string, options: { base?: string; full?: boolean } = {}): ChecksPlan {
  const repoRoot = resolve(root);
  const base = resolveBase(repoRoot, options.base);
  const changes = changeSince(repoRoot, base.sha);
  const changed = changes.map(change => change.path);
  if (changed.length === 0 && !base.full && !options.full) {
    return { base, changed, checks: [], uncovered: [], notes: [], status: 'no-changes' };
  }

  const pairs = namedByTests(repoRoot, changed);
  const fullScope =
    !!options.full ||
    base.full ||
    pairs.length > 0 ||
    changes.some(change => change.status === 'D') ||
    changed.length > MAX_RELATED_FILES ||
    changed.some(path => CHECK_CONFIG.test(posix.basename(path)) || !(isJsTs(path) || isDoc(path)));

  const userTestArgv = readAutoCheckConfig(repoOf(repoRoot).key)?.test ?? null;
  const isNpmTest = userTestArgv !== null && userTestArgv.length === 2 && userTestArgv[0] === 'npm' && userTestArgv[1] === 'test';
  const repo: Repo = {
    root: repoRoot,
    sha: base.sha,
    userTest: userTestArgv !== null && !isNpmTest ? userTestArgv : null,
    workspaces: workspaceMatchers(repoRoot),
    packages: new Map(),
    presets: new Map(),
    commands: new Map(),
  };

  // The directories each changed file belongs to: its owner, and the directory of each test that names it. A document has
  // no owner of its own.
  const owners = new Map<string, Set<string>>();
  const addOwner = (file: string, dir: string): void => {
    const set = owners.get(file) ?? new Set<string>();
    set.add(dir);
    owners.set(file, set);
  };
  for (const path of changed) if (!isDoc(path)) addOwner(path, ownerOf(repo, path));
  for (const pair of pairs) addOwner(pair.file, ownerOf(repo, pair.test));
  const dirsOf = (file: string): Set<string> => owners.get(file) ?? new Set<string>();
  const touched = [...new Set([...owners.values()].flatMap(set => [...set]))].sort();

  // The root command of `kind` covers `dir` through the root package, or through the user's test command for tests.
  const coveredByRoot = (dir: string, kind: CheckKind): boolean =>
    coversDir(repo, dir) || (kind === 'tests' && repo.userTest !== null);
  // The root test command also checks a member of a Cargo workspace that it reaches; the member's own command still runs.
  const checkedByRoot = (dir: string, kind: CheckKind): boolean =>
    coveredByRoot(dir, kind) || (kind === 'tests' && reachedByRootTests(repo, dir));
  // The commands that check `dir` for `kind`: the root command when the root checks it, and the directory's own command unless
  // the root command covers the directory.
  const commandsFor = (dir: string, kind: CheckKind): Command[] => {
    const atRoot = commandOf(repo, '.', kind);
    const own = commandOf(repo, dir, kind);
    const commands: Command[] = [];
    if (atRoot !== null && checkedByRoot(dir, kind)) commands.push(atRoot);
    if (own !== null && !(atRoot !== null && coveredByRoot(dir, kind))) commands.push(own);
    return commands;
  };
  const filesFor = (dir: string, kind: CheckKind): string[] =>
    changed.filter(path => [...dirsOf(path)].some(d => (dir === '.' ? checkedByRoot(d, kind) : d === dir)));

  const checks: PlannedCheck[] = [];
  const emit = (dir: string, kind: CheckKind, command: Command, files: string[]): boolean => {
    let argv = command.full;
    let scope: PlannedCheck['scope'] = 'full';
    if (!fullScope) {
      const covered = files.filter(command.covers);
      const unhandled = files.some(file => command.unhandled?.(file) ?? false);
      if (covered.length === 0 && !unhandled) return false;
      const related = unhandled || command.related === undefined ? null : command.related(covered, dir);
      if (related !== null && argvChars(related) <= MAX_RELATED_ARGV_CHARS) {
        argv = related;
        scope = 'related';
      }
    }
    checks.push({ name: kind, cwd: resolve(repoRoot, dir), argv: [...argv], fullArgv: [...command.full], scope });
    return true;
  };

  const notes: string[] = [];
  for (const kind of KINDS) {
    const rootCommand = commandOf(repo, '.', kind);
    if (rootCommand && (touched.some(dir => checkedByRoot(dir, kind)) || options.full || base.full)) {
      emit('.', kind, rootCommand, filesFor('.', kind));
    }
    let coveredWithoutRootCommand = false;
    for (const dir of touched) {
      if (dir === '.' || (rootCommand && coveredByRoot(dir, kind))) continue;
      const command = commandOf(repo, dir, kind);
      if (command && emit(dir, kind, command, filesFor(dir, kind)) && coveredByRoot(dir, kind)) {
        coveredWithoutRootCommand = true;
      }
    }
    if (coveredWithoutRootCommand) {
      notes.push(
        `The repository root has no ${kind} command, so each changed package was checked on its own. Packages that depend on them were not checked.`,
      );
    }
  }

  const rootHasCommand = KINDS.some(kind => commandOf(repo, '.', kind) !== null);
  if (rootHasCommand && checks.length > 0 && !checks.some(check => check.cwd === repoRoot)) {
    notes.push('The repository root checks did not run: no changed file belongs to them.');
  }
  if (options.full || base.full) {
    const idle = separateProjects(repo).filter(
      dir =>
        KINDS.some(kind => commandOf(repo, dir, kind) !== null) &&
        !checks.some(check => check.cwd === resolve(repoRoot, dir)),
    );
    if (idle.length > 0) notes.push(`Separate projects that did not run: ${idle.join(', ')}.`);
  }

  // A test that names the file runs in full (a named file makes the whole run), so the file is covered by that test's command.
  const namedByRunningTest = (path: string, kind: CheckKind): boolean =>
    kind === 'tests' &&
    pairs.some(pair => pair.file === path && commandsFor(ownerOf(repo, pair.test), 'tests').length > 0);

  const uncovered: string[] = [];
  const missing = new Map<CheckKind, string[]>();
  for (const path of changed) {
    if (!isCode(path)) continue;
    const kinds = KINDS.filter(kind => kind !== 'types' || isJsTs(path));
    const reached = (kind: CheckKind): boolean =>
      namedByRunningTest(path, kind) ||
      [...dirsOf(path)].some(dir =>
        commandsFor(dir, kind).some(command => command.covers(path) || (command.unhandled?.(path) ?? false)),
      );
    if (kinds.every(kind => !reached(kind))) {
      uncovered.push(path);
      continue;
    }
    for (const kind of kinds) {
      if (!reached(kind)) missing.set(kind, [...(missing.get(kind) ?? []), path]);
    }
  }
  for (const kind of KINDS) {
    const files = missing.get(kind);
    if (files) notes.push(`No ${kind} command covers: ${files.join(', ')}`);
  }

  const status = base.full && changed.length === 0 && !rootHasCommand ? 'unknown' : undefined;
  if (status) {
    notes.push(
      `The change cannot be told apart from ${base.label}, and the repository root has no check command. Pass --base <commit>.`,
    );
  }
  return { base, changed, checks, uncovered, notes, ...(status ? { status } : {}) };
}
