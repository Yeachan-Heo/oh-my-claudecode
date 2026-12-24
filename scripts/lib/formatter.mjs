/* global process */
// Post-edit formatters: runs the configured formatters on one file the agent has just written or edited.
// The built-in entries and their detection rules are in formatters.json, ported from opencode (MIT):
// services/site/src/docs/content/br/formatters.mdx (behaviour and table) and
// packages/core/src/formatter/builtins.ts (commands and detection). Opt-in: see scripts/post-tool-formatter.mjs.
// Trust: a built-in whose detection finds a binary in the project (node_modules/.bin, vendor/bin) runs that binary, as the project's
// own tooling would. Some of these tools also run the project's own configuration: `mix format` evaluates .formatter.exs (and its
// plugins), rubocop and standardrb load the `require:` entries of .rubocop.yml, prettier runs prettier.config.js or .prettierrc.js.
// Those run with the user's environment once OMC_FORMATTER=1 is set. Only the user config adds commands (see loadFormatterSetting).

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClaudeConfigDir } from './config-dir.mjs';
import { readRegularFile } from './regular-file.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';
import { commandInvocation } from './windows-shim.mjs';

const BUILTINS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'formatters.json'), 'utf8')).formatters;
// One budget for the detection probes and the formatter runs of one edit. The hook entry that runs them has the 3 s timeout every hook has
// (hooks/hooks.json), for every user, so the budget leaves the rest of that call (the rules and directory context) its time. Each probe and
// run is also capped by the budget that is left.
const FORMAT_BUDGET_MS = 2_000;
const FORMAT_TIMEOUT_MS = 2_000;
const PROBE_TIMEOUT_MS = 2_000;
// A formatter started by the registered hook must stop before the hook runner's worker timeout, so its deadline keeps this cushion
// from the enclosing worker deadline. That cushion covers finalizing the hook response after the formatter cleanup timer runs.
const FORMAT_DEADLINE_CUSHION_MS = 500;
const ERROR_TEXT_CHARS = 200;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readJsonOrNull(path) {
  try {
    return JSON.parse(readRegularFile(path));
  } catch {
    return null;
  }
}

function formatterKeyOf(path) {
  const parsed = readJsonOrNull(path);
  return isPlainObject(parsed) && Object.hasOwn(parsed, 'formatter') ? parsed.formatter : undefined;
}

// The `formatter` key as a config: `false` (off), `true` (built-ins, also when the key is absent), or the object of named entries.
function configOf(setting) {
  if (setting === undefined || setting === true) return true;
  if (isPlainObject(setting)) return setting;
  return false;
}

/**
 * The effective formatter config: `false` (off), `true` (built-ins) or the object of named entries. The user file
 * `.omc-config.json` in the Claude config directory is the only source of commands, environments and built-in overrides. The
 * project file `config.json` in the state root of the project (resolveOmcStateRoot, so a subdirectory finds it too) may only
 * switch off: `false` switches every formatter off, and `{ <built-in>: { disabled: true } }` switches one built-in off. Any other
 * project value is ignored, so a cloned repository cannot start a command. Whether a formatter runs at all is decided by
 * OMC_FORMATTER=1 (scripts/post-tool-formatter.mjs).
 */
export async function loadFormatterSetting(cwd) {
  const root = await resolveOmcStateRoot(cwd);
  const user = configOf(formatterKeyOf(join(getClaudeConfigDir(), '.omc-config.json')));
  const project = formatterKeyOf(join(root, 'config.json'));
  if (project === false || user === false) return false;
  const disabled = BUILTINS.map((builtin) => builtin.name)
    .filter((name) => isPlainObject(project) && isPlainObject(project[name]) && project[name].disabled === true);
  if (disabled.length === 0) return user;
  const config = user === true ? {} : { ...user };
  for (const name of disabled) config[name] = { ...(isPlainObject(config[name]) ? config[name] : {}), disabled: true };
  return config;
}

function stringList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.length > 0)
    ? [...value]
    : null;
}

function extensionList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.length > 1 && item.startsWith('.'))
    ? [...value]
    : null;
}

function environmentOf(value) {
  const environment = {};
  if (isPlainObject(value)) {
    for (const [key, text] of Object.entries(value)) {
      if (typeof text === 'string') environment[key] = text;
    }
  }
  return environment;
}

/**
 * The formatters to try, in order: built-ins in table order (a named entry overrides a field or disables it), then custom
 * entries in object order. A custom entry needs a command and extensions; a built-in with its own command skips its detection.
 */
export function formatterEntries(config) {
  if (config === true) return BUILTINS;
  if (!isPlainObject(config)) return [];
  const builtinNames = new Set(BUILTINS.map((builtin) => builtin.name));
  const entries = [];
  for (const builtin of BUILTINS) {
    const override = Object.hasOwn(config, builtin.name) ? config[builtin.name] : undefined;
    if (!isPlainObject(override)) {
      entries.push(builtin);
      continue;
    }
    if (override.disabled === true) continue;
    const entry = { ...builtin, environment: environmentOf(override.environment) };
    const command = stringList(override.command);
    if (command) {
      entry.command = command;
      entry.requires = [];
    }
    const extensions = extensionList(override.extensions);
    if (extensions) entry.extensions = extensions;
    entries.push(entry);
  }
  for (const name of Object.keys(config)) {
    if (builtinNames.has(name)) continue;
    const custom = config[name];
    if (!isPlainObject(custom) || custom.disabled === true) continue;
    const command = stringList(custom.command);
    const extensions = extensionList(custom.extensions);
    if (!command || !extensions) continue;
    entries.push({ name, command, extensions, environment: environmentOf(custom.environment), requires: [] });
  }
  return entries;
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The suffixes a program file may carry. On Windows only the PATHEXT ones: the extensionless file npm writes beside a shim is a
// shell script, not a program.
function executableSuffixes() {
  if (process.platform !== 'win32') return [''];
  return (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
}

// The PATH a child environment sets, under any key case as Windows reads it; without one, the process PATH.
function pathOf(environment) {
  const key = Object.keys(environment).find((name) => name.toUpperCase() === 'PATH');
  return key === undefined ? process.env.PATH : environment[key];
}

function findExecutable(name, pathValue = process.env.PATH) {
  const suffixes = executableSuffixes();
  // A name that already carries a PATHEXT suffix, such as eslint.CMD, is the file itself: no suffix is added to it.
  const named = suffixes.some((suffix) => name.toUpperCase().endsWith(suffix.toUpperCase()));
  for (const dir of (pathValue || '').split(delimiter)) {
    if (!dir) continue;
    for (const suffix of named ? [''] : suffixes) {
      const candidate = join(dir, `${name}${suffix}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

// The repository containing the hook cwd is the discovery boundary for project manifests, configs and node_modules. The hook cwd
// itself remains the edit-containment directory: a subdirectory session must still reject edits outside its cwd.
function projectRootOf(root) {
  let dir = root;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return root;
    dir = parent;
  }
}

// Directories from the file's own directory up to the project root, nearest first.
function ancestorsWithin(file, root) {
  const dirs = [];
  let dir = dirname(file);
  for (;;) {
    dirs.push(dir);
    const parent = dirname(dir);
    if (dir === root || parent === dir) return dirs;
    dir = parent;
  }
}

function nearestFile(names, context) {
  for (const dir of ancestorsWithin(context.file, context.root)) {
    for (const name of names) {
      const path = join(dir, name);
      if (existsSync(path)) return path;
    }
  }
  return null;
}

function declaresPackage(manifest, name) {
  return isPlainObject(manifest)
    && ['dependencies', 'devDependencies'].some((field) => isPlainObject(manifest[field]) && Object.hasOwn(manifest[field], name));
}

// The bin of a package the nearest package.json declares, from that package's node_modules/.bin. On Windows npm writes the bin
// as a .cmd shim beside the extensionless file, and that shim is the one started.
function packageBin(name, bin, context) {
  const shim = process.platform === 'win32' ? `${bin}.cmd` : bin;
  for (const dir of ancestorsWithin(context.file, context.root)) {
    if (!declaresPackage(readJsonOrNull(join(dir, 'package.json')), name)) continue;
    const path = join(dir, 'node_modules', '.bin', shim);
    if (existsSync(path)) return path;
  }
  return null;
}

function leftMs(deadline) {
  return Math.max(0, deadline - Date.now());
}

function hookDeadlineAt(value, envValue) {
  const raw = value ?? envValue;
  if (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) return null;
  const candidate = typeof raw === 'string' ? Number(raw.trim()) : raw;
  return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null;
}

// spawnSync reads a timeout of 0 as no timeout, so a run always gets at least 1 ms.
function timeoutWithin(capMs, deadline) {
  return Math.max(1, Math.min(capMs, leftMs(deadline)));
}

// Runs `program probe...` in the project and checks exit status 0 and the first output line. A probe gets the same hard,
// tree-wide deadline as a formatter run: a probe that ignores SIGTERM is killed with its process group at the timeout.
async function probeHolds(predicate, context) {
  if (!context.program || leftMs(context.deadline) === 0) return false;
  const result = await runProcess(context.program, predicate.probe, {
    cwd: context.root,
    env: process.env,
    timeoutMs: timeoutWithin(PROBE_TIMEOUT_MS, context.deadline),
  });
  if (result.error || result.status !== 0) return false;
  const firstLine = String(result.stdout ?? '').split('\n')[0];
  return (predicate.firstLineIncludes ?? []).every((text) => firstLine.includes(text));
}

function readTextOrEmpty(path) {
  try {
    return readRegularFile(path);
  } catch {
    return '';
  }
}

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (quote === '"' && ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw) {
  const value = raw.trim();
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function parseCargoManifest(text) {
  let section = '';
  let packageEdition = null;
  let workspaceEdition = null;
  let packageEditionFromWorkspace = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line === '') continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'package' && section !== 'workspace.package') continue;
    if (/^edition\s*\.\s*workspace\s*=\s*true$/.test(line)) {
      if (section === 'package') packageEditionFromWorkspace = true;
      continue;
    }
    const match = /^edition\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const rawValue = match[1].trim();
    if (/^\{\s*workspace\s*=\s*true\s*\}$/.test(rawValue)) {
      if (section === 'package') packageEditionFromWorkspace = true;
      continue;
    }
    const edition = unquoteTomlString(rawValue);
    if (!edition) continue;
    if (section === 'package') packageEdition = edition;
    else workspaceEdition = edition;
  }
  return { packageEdition, workspaceEdition, packageEditionFromWorkspace };
}

function normalizedRustfmtEdition(value) {
  if (typeof value !== 'string') return null;
  const edition = value.trim();
  return /^(?:2015|2018|2021|2024)$/.test(edition) ? edition : null;
}

function rustfmtConfigHasEdition(context) {
  const path = nearestFile(['rustfmt.toml', '.rustfmt.toml'], context);
  if (path === null) return false;
  for (const rawLine of readTextOrEmpty(path).split(/\r?\n/)) {
    if (/^edition\s*=/.test(stripTomlComment(rawLine).trim())) return true;
  }
  return false;
}

function cargoEditionFor(context) {
  const manifest = nearestFile(['Cargo.toml'], context);
  if (manifest === null) return null;
  const own = parseCargoManifest(readTextOrEmpty(manifest));
  if (own.packageEdition) return normalizedRustfmtEdition(own.packageEdition);
  if (!own.packageEditionFromWorkspace) return null;
  for (const dir of ancestorsWithin(manifest, context.root)) {
    const candidate = join(dir, 'Cargo.toml');
    if (!existsSync(candidate)) continue;
    const workspaceEdition = parseCargoManifest(readTextOrEmpty(candidate)).workspaceEdition;
    if (workspaceEdition) return normalizedRustfmtEdition(workspaceEdition);
  }
  return null;
}

function rustfmtEditionFor(context) {
  // Rustfmt configuration is authoritative when it sets an edition; otherwise read the crate's Cargo manifest.
  if (rustfmtConfigHasEdition(context)) return null;
  return cargoEditionFor(context);
}

// A requirement sets `context.program` when it resolves the executable to run, and `context.manifestDir` when a project
// manifest (composer.json, pyproject.toml, ...) is the one that made the entry match.
async function holds(predicate, context) {
  if (typeof predicate.executable === 'string') {
    const found = findExecutable(predicate.executable);
    if (found === null) return false;
    context.program = found;
    return true;
  }
  if (typeof predicate.package === 'string') {
    const found = packageBin(predicate.package, predicate.bin, context);
    if (found === null) return false;
    context.program = found;
    return true;
  }
  if (Array.isArray(predicate.file)) return nearestFile(predicate.file, context) !== null;
  if (isPlainObject(predicate.fileText)) {
    const found = nearestFile(predicate.fileText.files, context);
    if (found === null || !readTextOrEmpty(found).includes(predicate.fileText.text)) return false;
    context.manifestDir = dirname(found);
    return true;
  }
  if (Array.isArray(predicate.anyOf)) {
    for (const all of predicate.anyOf) {
      let matched = true;
      for (const item of all) {
        if (!(await holds(item, context))) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
    return false;
  }
  if (Array.isArray(predicate.probe)) return probeHolds(predicate, context);
  return false;
}

// A relative command is named without its suffix: on Windows Composer writes ./vendor/bin/pint as pint.bat, so the first suffix
// that names a program file is used.
function relativeProgram(path) {
  for (const suffix of executableSuffixes()) {
    if (isExecutableFile(`${path}${suffix}`)) return `${path}${suffix}`;
  }
  return path;
}

// The argv to run for an entry on this file, or null when a requirement is not met.
async function planFor(entry, file, root, deadline) {
  const context = { file, root, program: null, manifestDir: null, deadline };
  for (const predicate of entry.requires ?? []) {
    if (!(await holds(predicate, context))) return null;
  }
  const [command, ...args] = entry.command;
  // A relative command such as ./vendor/bin/pint belongs to the project whose manifest matched: resolve and run it from that
  // manifest's directory, so a nested Composer project uses its own vendor/bin/pint rather than the repository root's.
  const base = context.manifestDir ?? root;
  const relative = context.program === null && (command.startsWith('./') || command.startsWith('../'));
  // On Windows a bare command, such as one a user entry names, is looked up on PATH, so its .CMD or .EXE file is the program run.
  const onPath = process.platform === 'win32' && !/[\\/]/.test(command) ? findExecutable(command, pathOf(entry.environment ?? {})) : null;
  const program = relative ? relativeProgram(resolve(base, command)) : context.program ?? onPath ?? command;
  const argv = [program];
  for (const arg of args) {
    if (arg === '$RUSTFMT_EDITION_ARGS') {
      const edition = rustfmtEditionFor(context);
      if (edition !== null) argv.push('--edition', edition);
    } else {
      argv.push(arg.replaceAll('$FILE', file));
    }
  }
  return {
    argv,
    environment: entry.environment ?? {},
    cwd: relative ? base : root,
  };
}

function singleLine(text) {
  return Array.from(String(text ?? ''), (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('').trim();
}

function clipText(text) {
  return Array.from(singleLine(text)).slice(0, ERROR_TEXT_CHARS).join('');
}

// Kills the formatter and its descendants: on POSIX the formatter leads its own process group, so the group kill reaches a
// wrapper and every child it started; on Windows taskkill /T ends the tree.
function killProcessTree(child, signal) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

// Runs one process asynchronously, capturing its output and killing its whole process tree at the timeout before resolving.
function runProcess(program, args, { cwd, env, timeoutMs }) {
  return new Promise((done) => {
    let child;
    try {
      const invocation = commandInvocation(program, args);
      child = spawn(invocation.file, invocation.args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
    } catch (error) {
      done({ status: null, signal: null, stdout: '', stderr: '', error: error.code ?? error.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let fallback = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallback) clearTimeout(fallback);
      done(result);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (error) => finish({ status: null, signal: null, stdout, stderr, error: error.code ?? 'spawn failed' }));
    child.on('close', (code, signal) => {
      // A wrapper can exit before a descendant that redirected stderr ends: clean the remaining group before returning.
      killProcessTree(child, 'SIGKILL');
      finish({ status: code, signal, stdout, stderr });
    });
    timer = setTimeout(() => {
      killProcessTree(child, 'SIGKILL');
      // A descendant that keeps the stream open can delay close: report the kill after a short bound.
      fallback = setTimeout(() => finish({ status: null, signal: 'SIGKILL', stdout, stderr }), 500);
    }, timeoutMs);
  });
}

// The environment of one formatter run: this process's, with the entry's variables over it. Windows reads PATH under any key case, so an
// entry that sets PATH replaces this process's PATH key of any case. Otherwise the child would hold two PATH keys and could read the
// process PATH instead of the entry's.
function childEnvironmentOf(environment) {
  const env = { ...process.env };
  if (process.platform === 'win32' && Object.keys(environment).some((key) => /^path$/i.test(key))) {
    for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
  }
  return { ...env, ...environment };
}

// Runs one formatter and turns its result into the outcome of the formatter loop.
async function runFormatter(plan, root, deadline) {
  const [program, ...args] = plan.argv;
  const result = await runProcess(program, args, {
    cwd: plan.cwd ?? root,
    env: childEnvironmentOf(plan.environment),
    timeoutMs: timeoutWithin(FORMAT_TIMEOUT_MS, deadline),
  });
  if (result.error) return { ok: false, error: result.error };
  if (result.status === 0) return { ok: true };
  const reason = result.status === null ? (result.signal ?? 'killed') : `exit ${result.status}`;
  const detail = clipText(result.stderr);
  return { ok: false, error: detail ? `${reason}: ${detail}` : reason };
}

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Formats one file with the first matching formatter that succeeds. Returns `{ changed, formatter, errors }`: `formatter` is
 * the name of the formatter that ran successfully or rewrote the file (or null), `changed` tells whether its output differs from the file before, and `errors`
 * lists one `name: reason` line per formatter that failed. `budgetMs` bounds the probes and the runs of the whole call. A file outside the project, under node_modules, not a regular
 * file, or with no matching formatter is left alone.
 */
export async function formatAfterEdit({ filePath, cwd, config, budgetMs = FORMAT_BUDGET_MS, deadlineAt }) {
  const outcome = { changed: false, formatter: null, errors: [] };
  const entries = formatterEntries(config);
  if (entries.length === 0) return outcome;
  const root = realpathOrNull(cwd);
  const file = realpathOrNull(resolve(cwd, filePath));
  if (root === null || file === null) return outcome;
  const rel = relative(root, file);
  const parts = rel.split(sep);
  if (rel === '' || isAbsolute(rel) || parts[0] === '..' || parts.includes('node_modules')) return outcome;
  const candidates = entries.filter((entry) => entry.extensions.includes(extname(file)));
  if (candidates.length === 0) return outcome;
  let before;
  try {
    before = digest(readRegularFile(file));
  } catch {
    return outcome;
  }
  // Project manifests, node_modules and tool configuration are discovered from the git root above a subdirectory hook cwd.
  const projectRoot = projectRootOf(root);
  // The budget covers every candidate: once it is used up, the remaining candidates are not tried. When the registered hook runner
  // supplies its worker deadline, the formatter budget is capped by what remains of it, leaving a cleanup cushion for the worker.
  const now = Date.now();
  const enclosingDeadline = hookDeadlineAt(deadlineAt, process.env.OMC_HOOK_DEADLINE_MS);
  const ownDeadline = now + budgetMs;
  const deadline = enclosingDeadline === null ? ownDeadline : Math.min(ownDeadline, enclosingDeadline - FORMAT_DEADLINE_CUSHION_MS);
  for (const entry of candidates) {
    if (leftMs(deadline) === 0) {
      outcome.errors.push(`${entry.name}: time budget used up`);
      break;
    }
    const plan = await planFor(entry, file, projectRoot, deadline);
    if (plan === null) continue;
    if (leftMs(deadline) === 0) {
      outcome.errors.push(`${entry.name}: time budget used up`);
      break;
    }
    const run = await runFormatter(plan, projectRoot, deadline);
    if (!run.ok) outcome.errors.push(`${entry.name}: ${run.error}`);
    // An autocorrect tool can rewrite the file and still exit non-zero for an offense it cannot fix: the digest is read after every run.
    try {
      outcome.changed = digest(readRegularFile(file)) !== before;
    } catch (error) {
      outcome.errors.push(`${entry.name}: cannot read the formatted file (${error?.code ?? 'error'})`);
      return outcome;
    }
    // The formatter that ran successfully or rewrote the file is named, also when its exit status is non-zero after the rewrite.
    if (run.ok || outcome.changed) outcome.formatter = entry.name;
    // A run that succeeded ends the loop, and so does one that rewrote the file: the next formatter must not run on the rewritten file.
    if (run.ok || outcome.changed) return outcome;
  }
  return outcome;
}
