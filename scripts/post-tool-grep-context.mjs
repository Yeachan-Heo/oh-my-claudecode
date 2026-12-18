#!/usr/bin/env node
/* global process, console */
// OMC grep context hook (PostToolUse on Bash and Grep). Off unless OMC_GREP_CONTEXT=1.
// For each grep result line "path:line:text" it adds the function, method or class that holds
// the line as additional context. The tool output is not changed. Lines without a number (grep
// run without -n) add nothing. The hook always exits 0 and answers with continue: true.

import { basename, join, resolve, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { tokenizeBash, wordValue } from './lib/shell-parse.mjs';

// The annotation has 2500 ms of the 5 s hook budget; the rest is left to read the payload and answer.
const BUDGET_MS = 2500;
const MAX_LINES = 40;
const BLOCK_MAX_BYTES = 2000;
const SEARCH_COMMANDS = new Set(['grep', 'rg', 'ugrep']);
const HIT_LINE = /^(.+?):([1-9]\d*):/;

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

/** The text of the search result, or null when the call is not a search whose output the hook reads. */
function searchText(data) {
  const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};
  const response = data.tool_response && typeof data.tool_response === 'object' ? data.tool_response : {};
  if (data.tool_name === 'Bash') {
    if (typeof input.command !== 'string' || !endsInSearch(input.command)) return null;
    return typeof response.stdout === 'string' ? response.stdout : null;
  }
  if (data.tool_name === 'Grep') {
    if (response.mode !== 'content' || typeof response.content !== 'string') return null;
    return response.content;
  }
  return null;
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

/** One line per hit that a symbol holds. Returns no lines when no file could be read. */
async function annotate(hits, cwd, deadline) {
  const enclosing = await loadEnclosingSymbols();
  if (!enclosing) return [];
  const linesByFile = new Map();
  for (const { file, line } of hits) {
    if (!linesByFile.has(file)) linesByFile.set(file, []);
    linesByFile.get(file).push(line);
  }
  const lines = [];
  for (const [file, numbers] of linesByFile) {
    if (Date.now() > deadline) break;
    const result = enclosing.enclosingSymbols(resolve(cwd, file), numbers);
    if (result.status !== 'ok') continue;
    for (const line of numbers) {
      const symbol = result.symbols.get(line);
      if (!symbol) continue;
      const what = symbol.kind === 'class' ? 'w klasie' : 'w funkcji';
      lines.push(`${file}:${line} ${what} ${symbol.name} (linie ${symbol.startLine}-${symbol.endLine})`);
    }
  }
  return lines;
}

/** The block the model reads: the heading and as many lines as fit BLOCK_MAX_BYTES. */
function blockOf(lines) {
  const out = ['[Kontekst wyszukiwania OMC]'];
  let bytes = Buffer.byteLength(out[0]);
  for (const line of lines) {
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > BLOCK_MAX_BYTES) break;
    out.push(line);
    bytes += size;
  }
  return out.join('\n');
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
  const text = searchText(data);
  if (text === null) return emit(null);
  const hits = hitsOf(text);
  if (hits.length === 0) return emit(null);
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const lines = await annotate(hits, cwd, Date.now() + BUDGET_MS);
  return emit(lines.length > 0 ? blockOf(lines) : null);
}

main().catch(() => emit(null));
