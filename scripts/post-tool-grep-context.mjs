#!/usr/bin/env node
/* global process, console */
// OMC grep context hook (PostToolUse on Bash and Grep). Off unless OMC_GREP_CONTEXT=1.
// For each grep result line "path:line:text" it adds the function, method or class that holds
// the line as additional context. The tool output is not changed. Lines without a number (grep
// run without -n) add nothing. The same search within 10 minutes of an annotated one adds nothing,
// so a model that repeats it gets the raw result. The hook always exits 0 and answers with continue: true.

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { tokenizeBash, wordValue } from './lib/shell-parse.mjs';

// The annotation has 2500 ms of the 5 s hook budget; the rest is left to read the payload and answer.
const BUDGET_MS = 2500;
const MAX_LINES = 40;
const BLOCK_MAX_BYTES = 2000;
const REPEAT_WINDOW_MS = 10 * 60 * 1000;
const SEARCH_COMMANDS = new Set(['grep', 'rg', 'ugrep']);
const HIT_LINE = /^(.+?):([1-9]\d*):/;
const REPEAT_NOTE = 'Powtórzone to samo zapytanie w ciągu 10 minut nie dostanie tego bloku.';
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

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

/** True when the last command of the last pipeline of a Bash command is grep, rg or ugrep. */
function endsInSearch(command) {
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0) return false;
  let stage = [];
  for (const token of parsed.tokens) {
    if (token.type === 'op') stage = [];
    else if (token.type === 'word') stage.push(token);
  }
  if (stage.length === 0) return false;
  return SEARCH_COMMANDS.has(basename(wordValue(stage[0], command)));
}

/**
 * The text of the search result and the key of the search, or null when the call is not a search whose
 * output the hook reads. The key is the sha256 of the command, or of the Grep inputs that select the search.
 */
function searchOf(data) {
  const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};
  const response = data.tool_response && typeof data.tool_response === 'object' ? data.tool_response : {};
  if (data.tool_name === 'Bash') {
    if (typeof input.command !== 'string' || !endsInSearch(input.command)) return null;
    if (typeof response.stdout !== 'string') return null;
    return { text: response.stdout, key: keyOf({ command: input.command }) };
  }
  if (data.tool_name === 'Grep') {
    if (response.mode !== 'content' || typeof response.content !== 'string') return null;
    const { pattern, path, glob, type, output_mode: outputMode } = input;
    return { text: response.content, key: keyOf({ pattern, path, glob, type, output_mode: outputMode }) };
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

async function loadEnclosingSymbols() {
  try {
    return await import(pathToFileURL(join(pluginRoot, 'dist', 'features', 'enclosing-symbol', 'index.js')).href);
  } catch {
    return null;
  }
}

/**
 * The status of one search and one line per hit that a symbol holds. Statuses: annotated, no-symbol (every
 * readable hit is outside a symbol), skipped-unsupported, skipped-size, unavailable (ast-grep does not load),
 * error, timeout (the budget ran out; no line is kept).
 */
async function annotate(hits, cwd, deadline) {
  const enclosing = await loadEnclosingSymbols();
  if (!enclosing) return { status: 'unavailable', lines: [] };
  const linesByFile = new Map();
  for (const { file, line } of hits) {
    if (!linesByFile.has(file)) linesByFile.set(file, []);
    linesByFile.get(file).push(line);
  }
  const lines = [];
  let skipped = null;
  let readable = false;
  for (const [file, numbers] of linesByFile) {
    if (Date.now() > deadline) return { status: 'timeout', lines: [] };
    const result = enclosing.enclosingSymbols(resolve(cwd, file), numbers);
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
    }
  }
  if (lines.length > 0) return { status: 'annotated', lines };
  if (readable) return { status: 'no-symbol', lines: [] };
  return { status: skipped ?? 'error', lines: [] };
}

/** The block the model reads: the heading, as many lines as fit, and the note on repeats. */
function blockOf(lines) {
  const out = ['[Kontekst wyszukiwania OMC]'];
  let bytes = Buffer.byteLength(out[0]) + Buffer.byteLength(REPEAT_NOTE) + 2;
  for (const line of lines) {
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > BLOCK_MAX_BYTES) break;
    out.push(line);
    bytes += size;
  }
  out.push(REPEAT_NOTE);
  return out.join('\n');
}

function stateDirectory() {
  return join(tmpdir(), 'omc-grep-context');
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
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(kept));
  } catch {
    // The repeat rule is a convenience; a failed write only lets the next repeat through.
  }
}

/** Writes the status of the last search, read by `omc doctor grep-context`. Fails open. */
function recordLast(status, toolName, now) {
  try {
    mkdirSync(stateDirectory(), { recursive: true });
    writeFileSync(
      join(stateDirectory(), 'last.json'),
      JSON.stringify({ status, tool: toolName, at: new Date(now).toISOString() }),
    );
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
  const search = searchOf(data);
  if (search === null) return emit(null);
  const hits = hitsOf(search.text);
  if (hits.length === 0) return emit(null);

  const now = Date.now();
  const file = sessionFile(data);
  if (isRepeat(file, search.key, now)) {
    recordLast('skipped-repeat', data.tool_name, now);
    return emit(null);
  }
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const { status, lines } = await annotate(hits, cwd, now + BUDGET_MS);
  recordLast(status, data.tool_name, now);
  if (status !== 'annotated') return emit(null);
  rememberSearch(file, search.key, now);
  return emit(blockOf(lines));
}

main().catch(() => emit(null));
