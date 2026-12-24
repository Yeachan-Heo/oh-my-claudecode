#!/usr/bin/env node
/* global process, console */
// OMC grep context hook (PostToolUse on Bash and Grep). Off unless OMC_GREP_CONTEXT=1.
// For each grep result line "path:line:text" it adds the function, method or class that holds
// the line as additional context. With OMC_GREP_GRAPH=1 it also adds the callers and callees of those
// symbols from the CodeGraph index. The tool output is not changed. Lines without a number (grep
// run without -n) add nothing. A relative path is read from the directory the search ran in: the session directory moved by
// a `cd` that precedes the search, and a search whose directory cannot be told adds nothing. The same search within 10 minutes of an annotated one adds nothing,
// so a model that repeats it gets the raw result. The hook always exits 0 and answers with continue: true.

import { createHash } from 'crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { tokenizeBash, wordValue } from './lib/shell-parse.mjs';

// The annotation has 2500 ms of the 5 s hook budget; the rest is left to read the payload and answer.
const BUDGET_MS = 2500;
const MAX_LINES = 40;
const BLOCK_MAX_BYTES = 2000;
const REPEAT_WINDOW_MS = 10 * 60 * 1000;
// After a search that found no usable @ast-grep/napi, the hook adds nothing for this long and does not ask npm again.
const MISSING_WINDOW_MS = 10 * 60 * 1000;
const SWEEP_AGE_MS = 24 * 60 * 60 * 1000;
const SEARCH_COMMANDS = new Set(['grep', 'rg', 'ugrep']);
const MOVE_COMMANDS = new Set(['cd', 'pushd', 'popd']);
// Words that may stand before the command word of a stage. `builtin` runs its command as it is; the others run it under a condition
// or in a group, so a move behind them may not apply.
const COMMAND_PREFIXES = new Set(['builtin', '!', '{', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'command']);
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HIT_LINE = /^(.+?):([1-9]\d*):/;
const REPEAT_NOTE = 'Powtórzone to samo zapytanie w ciągu 10 minut nie dostanie tego bloku.';
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const GRAPH_MAX_SYMBOLS = 3;
const GRAPH_MAX_ITEMS = 5;
const GRAPH_MAX_BYTES = 1500;
const GRAPH_HEADING = '[Powiązane z grafu CodeGraph]';

const hookDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(hookDir, '..');

function switchOn(name) {
  return String(process.env[name] ?? '').trim() === '1';
}

function emit(additionalContext) {
  const response = additionalContext
    ? { continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }
    : { continue: true };
  console.log(JSON.stringify(response));
}

/** The directory a `cd` or `pushd` stage moves to, or null when it cannot be told from the text. */
function movedTo(directory, stage, command) {
  if (directory === null) return null;
  const args = stage.slice(1).map((word) => wordValue(word, command)).filter((value) => value !== '--' && value !== '-L' && value !== '-P');
  if (args.length !== 1 || args[0] === '-' || /[$`~*?[{+]/.test(args[0])) return null;
  return resolve(directory, args[0]);
}

/**
 * The index of the command word of a stage, and whether only `builtin` stands before it. The index is -1 when the stage has no
 * command word. A word that is only an argument (`echo cd`) is never the command word.
 */
function commandWordOf(stage, command) {
  let plain = true;
  for (let index = 0; index < stage.length; index += 1) {
    const word = wordValue(stage[index], command);
    if (word === 'builtin') continue;
    // An option after a prefix word (`command -p`, `time -p`, `builtin --`) belongs to that prefix, and the command after it does not run plain.
    if (index > 0 && word.startsWith('-')) { plain = false; continue; }
    if (!COMMAND_PREFIXES.has(word) && !ASSIGNMENT_WORD.test(word)) return { index, plain };
    plain = false;
  }
  return { index: -1, plain };
}

/**
 * Whether the last command of the last pipeline of a Bash command is grep, rg or ugrep, and the directory it ran in: the
 * session directory moved by every `cd` or `pushd` that came before it as a command of its own. The directory is null when
 * it cannot be told (a `cd` with a variable, `-`, no argument, one that only runs on a failure or in the background, or an `eval`).
 * Returns null when the command does not end in a search.
 */
function searchOf(command, sessionDirectory) {
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0) return null;
  let directory = sessionDirectory;
  let stage = [];
  // The operator that ends the stage before this one; null at the start of the command.
  let before = null;
  let afterPipe = false;
  let moved = false;
  let grouped = false;
  for (const token of parsed.tokens) {
    if (token.type === 'word') {
      stage.push(token);
      continue;
    }
    if (token.type !== 'op') continue;
    // Only a `cd`, `pushd` or `popd` that is the command of the stage moves the directory; one that is an argument does not.
    const { index, plain } = commandWordOf(stage, command);
    const name = index === -1 ? null : basename(wordValue(stage[index], command));
    // `eval` runs text that the hook does not read (a quoted `cd src` is one word), so the directory after it cannot be told.
    if (name === 'eval') directory = null;
    if (MOVE_COMMANDS.has(name)) {
      moved = true;
      // The move is certain only when the shell runs this stage: it starts the command (or follows only `builtin`) and follows `;` or a newline, and ends the same way.
      const certain = plain && (before === null || before === ';' || before === '\n') && ['&&', ';', '\n'].includes(token.value);
      // A stage inside a pipeline runs in a subshell, and a `cd` that runs only on a failure or in the background may not apply.
      if (certain && !afterPipe) directory = name === 'popd' ? null : movedTo(directory, stage.slice(index), command);
      else if (!['|', '|&'].includes(token.value) && !afterPipe) directory = null;
    }
    if (token.value === '(' || token.value === ')') grouped = true;
    afterPipe = token.value === '|' || token.value === '|&';
    before = token.value;
    stage = [];
  }
  if (stage.length === 0 || !SEARCH_COMMANDS.has(basename(wordValue(stage[0], command)))) return null;
  return { directory: moved && grouped ? null : directory };
}

/**
 * The text of the search result, the key of the search and the directory its relative paths are read from, or null
 * when the call is not a search whose output the hook reads (directory null: the search ran in a directory that cannot
 * be told). The key is the sha256 of the command and its search directory, or of the Grep input and the directory it runs in.
 */
function searchOfCall(data, cwd) {
  const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};
  const response = data.tool_response && typeof data.tool_response === 'object' ? data.tool_response : {};
  if (data.tool_name === 'Bash') {
    if (typeof input.command !== 'string') return null;
    const search = searchOf(input.command, cwd);
    if (search === null || typeof response.stdout !== 'string') return null;
    return { text: response.stdout, key: keyOf({ command: input.command, directory: search.directory }), directory: search.directory };
  }
  if (data.tool_name === 'Grep') {
    if (response.mode !== 'content' || typeof response.content !== 'string') return null;
    return { text: response.content, key: keyOf({ input, directory: cwd }), directory: cwd };
  }
  return null;
}

function keyOf(identity) {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/** The distinct "path:line" hits of a search result, in order, at most MAX_LINES. A leading "./" is dropped. */
function hitsOf(text) {
  const hits = [];
  const seen = new Set();
  for (const raw of text.split('\n')) {
    const match = HIT_LINE.exec(raw);
    if (!match) continue;
    const file = match[1].startsWith('./') ? match[1].slice(2) : match[1];
    const line = Number(match[2]);
    const key = `${file}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ file, line });
    if (hits.length >= MAX_LINES) break;
  }
  return hits;
}

// The functions come from dist modules already shipped on dev, which re-export them (src/tools/ast-tools.ts). The
// CodeGraph loader uses the module the enclosing loader already imported: the opt-in tools module pulls in every
// opt-in tool and does not fit the hook's 2.5 s budget. Until the next release build carries the re-exports, the
// function is absent and the hook degrades as when a module is missing.
async function loadEnclosingSymbols() {
  try {
    const mod = await import(pathToFileURL(join(pluginRoot, 'dist', 'tools', 'ast-tools.js')).href);
    return typeof mod.enclosingSymbols === 'function' ? mod : null;
  } catch {
    return null;
  }
}

async function loadCodegraphTools() {
  try {
    const mod = await import(pathToFileURL(join(pluginRoot, 'dist', 'tools', 'ast-tools.js')).href);
    return typeof mod.codegraphExecutable === 'function' && typeof mod.runCodegraphCli === 'function' ? mod : null;
  } catch {
    return null;
  }
}

/**
 * The status of one search and one line per hit that a symbol holds. Statuses: annotated, no-symbol (every
 * readable hit is outside a symbol), skipped-unsupported, skipped-size, unavailable (ast-grep does not load),
 * error, timeout (the budget ran out; no line is kept). targets: the distinct symbols of the annotated lines.
 */
async function annotate(hits, directory, deadline) {
  const enclosing = await loadEnclosingSymbols();
  if (!enclosing) return { status: 'unavailable', lines: [], targets: [] };
  const linesByFile = new Map();
  for (const { file, line } of hits) {
    if (!linesByFile.has(file)) linesByFile.set(file, []);
    linesByFile.get(file).push(line);
  }
  const lines = [];
  const targets = [];
  let skipped = null;
  let readable = false;
  for (const [file, numbers] of linesByFile) {
    if (Date.now() > deadline) return { status: 'timeout', lines: [], targets: [] };
    const result = enclosing.enclosingSymbols(resolve(directory, file), numbers);
    if (result.status === 'skipped') {
      skipped ??= `skipped-${result.reason === 'size' ? 'size' : 'unsupported'}`;
      continue;
    }
    if (result.status !== 'ok') {
      skipped ??= result.status;
      continue;
    }
    readable = true;
    for (const line of numbers) {
      const symbol = result.symbols.get(line);
      if (!symbol) continue;
      const what = symbol.kind === 'class' ? 'w klasie' : 'w funkcji';
      lines.push(`${file}:${line} ${what} ${symbol.name} (linie ${symbol.startLine}-${symbol.endLine})`);
      if (!targets.some((t) => t.name === symbol.name && t.file === file)) targets.push({ name: symbol.name, file });
    }
  }
  if (lines.length > 0) return { status: 'annotated', lines, targets };
  if (readable) return { status: 'no-symbol', lines: [], targets: [] };
  return { status: skipped ?? 'error', lines: [], targets: [] };
}

/** The CodeRef text of one graph answer: name, kind and location. */
function refText(ref) {
  const file = ref.filePath ?? ref.file;
  const line = ref.startLine ?? ref.line;
  return `${String(ref.name)} (${String(ref.kind)}) ${String(file)}:${String(line)}`;
}

/** Whether `directory` is `cwd` or lies below it: the CodeGraph index of `cwd` covers only that tree. */
function insideProject(cwd, directory) {
  const rel = relative(cwd, directory);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
}

/** The newest modification time of the CodeGraph index (the .codegraph directory and its entries), or null. */
function indexTime(cwd) {
  const dir = join(cwd, '.codegraph');
  try {
    let newest = statSync(dir).mtimeMs;
    for (const entry of readdirSync(dir)) newest = Math.max(newest, statSync(join(dir, entry)).mtimeMs);
    return newest;
  } catch {
    return null;
  }
}

/** The refs of one `codegraph callers|callees --json` answer, at most GRAPH_MAX_ITEMS; null when the CLI failed. */
async function cliRefs(tools, executable, op, name, cwd, timeoutMs) {
  let run;
  try {
    // The CLI runs from a neutral directory: on Windows a bare executable name is looked up in the working directory
    // first, and the project is named by --path.
    run = await tools.runCodegraphCli(executable, [op, name, '--json', '--path', cwd], tmpdir(), timeoutMs);
  } catch {
    return null;
  }
  if (run.code !== 0) return null;
  let data;
  try {
    data = JSON.parse(run.stdout);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data[op])) return null;
  return data[op].slice(0, GRAPH_MAX_ITEMS).map(refText);
}

/**
 * The graph lines for up to GRAPH_MAX_SYMBOLS targets (files named relative to `directory`): their callers and callees from CodeGraph. Nothing when the
 * index is missing, the CLI is not found, or the file is newer than the index. A failed call drops only its line.
 */
async function graphLines(targets, cwd, deadline, directory) {
  const indexed = indexTime(cwd);
  if (indexed === null) return [];
  const tools = await loadCodegraphTools();
  if (!tools) return [];
  let executable;
  try {
    executable = tools.codegraphExecutable();
  } catch {
    return [];
  }
  const lines = [];
  let bytes = Buffer.byteLength(GRAPH_HEADING);
  for (const { name, file } of targets.slice(0, GRAPH_MAX_SYMBOLS)) {
    try {
      if (statSync(resolve(directory, file)).mtimeMs > indexed) continue;
    } catch {
      continue;
    }
    for (const op of ['callers', 'callees']) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const refs = await cliRefs(tools, executable, op, name, cwd, remaining);
      if (!refs || refs.length === 0) continue;
      const label = op === 'callers' ? 'wywoływane przez' : 'wywołuje';
      const line = `${name} ${label}: ${refs.join('; ')}`;
      if (bytes + Buffer.byteLength(line) + 1 > GRAPH_MAX_BYTES) break;
      lines.push(line);
      bytes += Buffer.byteLength(line) + 1;
    }
  }
  return lines.length > 0 ? [GRAPH_HEADING, ...lines] : [];
}

/** The block the model reads: the heading, as many annotation lines as fit, the graph lines, and the repeat note. */
function blockOf(lines, graph) {
  const out = ['[Kontekst wyszukiwania OMC]'];
  let bytes = Buffer.byteLength(out[0]) + Buffer.byteLength(REPEAT_NOTE) + 2;
  for (const line of lines) {
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > BLOCK_MAX_BYTES) break;
    out.push(line);
    bytes += size;
  }
  out.push(...graph, REPEAT_NOTE);
  return out.join('\n');
}

/** The state directory of this user, so another account cannot plant a file in it. */
function stateDirectory() {
  const user = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return join(tmpdir(), `omc-grep-context-${user}`);
}

/** Creates the state directory with mode 0700; refuses one that is a link or belongs to another account. */
function ensurePrivateDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('grep context state is not a directory');
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error('grep context state belongs to another user');
  }
}

/** Writes a state file through a temporary file and a rename: a link at the path is replaced, never written through. */
function writePrivateFile(file, text) {
  ensurePrivateDirectory(dirname(file));
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

/** Removes the state files last written more than SWEEP_AGE_MS ago. Fails open. */
function sweepOldFiles(dir, now) {
  try {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (now - statSync(path).mtimeMs > SWEEP_AGE_MS) unlinkSync(path);
    }
  } catch {
    // Housekeeping only: a failed sweep leaves the files for the next one.
  }
}

function sessionFile(data) {
  const id = typeof data.session_id === 'string' && SESSION_ID.test(data.session_id) ? data.session_id : 'default';
  return join(stateDirectory(), `${id}.json`);
}

function readJson(file, fallback) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

/** True when the same search was annotated within REPEAT_WINDOW_MS. */
function isRepeat(file, key, now) {
  const seen = readJson(file, {});
  const at = seen[key];
  return typeof at === 'number' && now - at < REPEAT_WINDOW_MS;
}

/** Records the search as annotated, dropping entries older than the window. Fails open. */
function rememberSearch(file, key, now) {
  try {
    const seen = readJson(file, {});
    const kept = Object.fromEntries(Object.entries(seen).filter(([, at]) => now - at < REPEAT_WINDOW_MS));
    kept[key] = now;
    writePrivateFile(file, JSON.stringify(kept));
    sweepOldFiles(stateDirectory(), now);
  } catch {
    // The repeat rule is a convenience; a failed write only lets the next repeat through.
  }
}

/** True when the last search ended unavailable (ast-grep did not load) within MISSING_WINDOW_MS: its status is not renewed, so the window ends. */
function unavailableRecently(now) {
  const last = readJson(join(stateDirectory(), 'last.json'), null);
  return last?.status === 'unavailable' && now - Date.parse(last.at) < MISSING_WINDOW_MS;
}

/** Writes the status of the last search, read by `omc doctor grep-context`. Fails open. */
function recordLast(status, toolName, now) {
  try {
    writePrivateFile(join(stateDirectory(), 'last.json'), JSON.stringify({ status, tool: toolName, at: new Date(now).toISOString() }));
  } catch {
    // Diagnostics only: a failed write leaves the previous status in place.
  }
}

async function main() {
  const raw = await readStdin(2000);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return emit(null);
  }
  if (!switchOn('OMC_GREP_CONTEXT') || !data || typeof data !== 'object') return emit(null);
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const search = searchOfCall(data, cwd);
  if (search === null) return emit(null);
  const hits = hitsOf(search.text);
  if (hits.length === 0) return emit(null);

  const now = Date.now();
  if (unavailableRecently(now)) return emit(null);
  const file = sessionFile(data);
  if (isRepeat(file, search.key, now)) {
    recordLast('skipped-repeat', data.tool_name, now);
    return emit(null);
  }
  // A relative path joined to the wrong directory names the wrong function: without the directory the search ran in, no block.
  if (search.directory === null) {
    recordLast('skipped-cwd', data.tool_name, now);
    return emit(null);
  }
  const deadline = now + BUDGET_MS;
  const { status, lines, targets } = await annotate(hits, search.directory, deadline);
  recordLast(status, data.tool_name, now);
  if (status !== 'annotated') return emit(null);
  rememberSearch(file, search.key, now);
  // The graph is read from the index of the session directory, so a search moved out of that tree gets none.
  const graph = switchOn('OMC_GREP_GRAPH') && insideProject(cwd, search.directory) ? await graphLines(targets, cwd, deadline, search.directory) : [];
  return emit(blockOf(lines, graph));
}

main().catch(() => emit(null));
