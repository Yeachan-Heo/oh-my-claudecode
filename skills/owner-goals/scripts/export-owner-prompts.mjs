#!/usr/bin/env node
// Exports the prompts the owner typed in a window into the --out folder: owner-prompts.md (oldest first), excluded-agent-written-prompts.md
// (what the provenance check removed, for audit) and, with --since, new-owner-prompts.md. Claude Code transcripts and Codex interactive
// sessions are read. Ported from the owner-goals export of claude-mem (see lib/owner-prompts.mjs). Secrets are masked before writing.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { listTranscripts, readTranscript } from '../../../scripts/lib/transcript-reader.mjs';
import {
  CODEX_INJECTED_PREFIXES,
  MAXIMUM_PROMPT_CHARACTERS,
  OWNER_ENTRYPOINTS,
  agentWrittenPrompts,
  isOwnerTyped,
  localMinute,
  normalizeText,
  ownerTextOf,
  stripMemoryTags,
} from './lib/owner-prompts.mjs';

hardenWindowsExeSearch();

const DAY_MS = 86_400_000;
// Agent text written this many days before the window can still be the source of a prompt inside it.
const PROVENANCE_DAYS = 9;
const SINCE_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// Codex sources a person starts a session from. Other sources (exec, subagents, MCP servers) write their prompts as an agent does.
const CODEX_INTERACTIVE_SOURCES = ['cli', 'vscode'];

export function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      out: { type: 'string' },
      days: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      since: { type: 'string' },
      entrypoints: { type: 'string' },
    },
  });
  if (!values.out) throw new Error('--out DIR is required');
  const days = values.days === undefined ? 31 : Number(values.days);
  if (!Number.isInteger(days) || days < 1) throw new Error('--days takes a whole number of days, 1 or more');
  if (Boolean(values.start) !== Boolean(values.end)) throw new Error('--start and --end go together');
  for (const day of [values.start, values.end]) {
    if (day !== undefined && !DAY_PATTERN.test(day)) throw new Error('--start and --end take a day, YYYY-MM-DD');
  }
  if (values.since !== undefined && !SINCE_PATTERN.test(values.since)) throw new Error('--since takes a local minute, YYYY-MM-DD HH:MM');
  const entrypoints = values.entrypoints === undefined
    ? OWNER_ENTRYPOINTS
    : values.entrypoints.split(',').map((item) => item.trim()).filter(Boolean);
  return { out: resolve(values.out), days, start: values.start, end: values.end, since: values.since, entrypoints };
}

// Local midnight of a YYYY-MM-DD day, moved by `addDays`, in epoch milliseconds. The window ends at the midnight after --end, so --end is inside it.
function localMidnight(day, addDays = 0) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date + addDays).getTime();
}

export function windowOf(options, now) {
  if (!options.start) return { lower: now - options.days * DAY_MS, upper: Infinity, label: `last ${options.days} days` };
  const lower = localMidnight(options.start);
  const upper = localMidnight(options.end, 1);
  if (upper <= lower) throw new Error('--end must not be before --start');
  return { lower, upper, label: `${options.start} to ${options.end}` };
}

// Tool inputs and function arguments are stored as JSON text; provenance compares the text the owner would have seen.
const unescapeJsonText = (text) => text.replace(/\\n/g, '\n').replace(/\\"/g, '"');

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// One Codex session: its owner prompts when it is interactive, and the text its agent wrote (every session counts for provenance).
function readCodexSession(file) {
  const lines = readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim());
  const meta = parseLine(lines[0] ?? '')?.payload ?? {};
  const interactive = CODEX_INTERACTIVE_SOURCES.includes(meta.source) && meta.originator !== 'codex_exec';
  const records = lines.slice(1).map(parseLine).filter((record) => record && record.timestamp);
  // The owner's messages are the user_message events when the session has them. The response items carry the same messages beside injected
  // context (instructions, environment, shell commands, skills), so they are read only from a session without the events.
  const hasEvents = records.some((record) => record.type === 'event_msg' && record.payload?.type === 'user_message');
  const prompts = [];
  const chunks = [];
  const addPrompt = (epoch, text) => {
    const kept = stripMemoryTags(text);
    if (!interactive || !kept || CODEX_INJECTED_PREFIXES.some((prefix) => kept.startsWith(prefix))) return;
    prompts.push({ epoch, tool: 'codex', project: basename(meta.cwd || '?'), session: String(meta.id ?? basename(file, '.jsonl')), text: kept });
  };
  for (const record of records) {
    const epoch = Date.parse(record.timestamp);
    const payload = record.payload ?? {};
    if (record.type === 'event_msg') {
      if (payload.type === 'user_message') addPrompt(epoch, typeof payload.message === 'string' ? payload.message : '');
    } else if (record.type === 'response_item') {
      if (payload.role === 'user') {
        if (!hasEvents) {
          addPrompt(epoch, (Array.isArray(payload.content) ? payload.content : [])
            .filter((block) => block && block.type === 'input_text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join('\n'));
        }
      } else if (payload.type === 'message' && payload.role === 'assistant') {
        const text = (Array.isArray(payload.content) ? payload.content : []).map((block) => (block && block.text) || '').join(' ');
        chunks.push({ epoch, text: normalizeText(text) });
      } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const text = String(payload.arguments || payload.input || '');
        chunks.push({ epoch, text: normalizeText(unescapeJsonText(text)) });
      }
    }
  }
  return { prompts, chunks };
}

// One Claude Code transcript: the owner-typed user entries, and the text of its assistant records (text blocks and tool inputs) joined per
// record, so a fingerprint that spans blocks of one record is found.
async function readClaudeTranscript(file, entrypoints) {
  const { entries } = await readTranscript(file, { dedupeUserPrompts: true, withInput: true });
  const prompts = [];
  const records = new Map();
  const project = basename(dirname(file));
  for (const entry of entries) {
    const epoch = Date.parse(entry.ts ?? '');
    if (!Number.isFinite(epoch)) continue;
    if (entry.kind === 'user' && isOwnerTyped(entry, entrypoints)) {
      const text = stripMemoryTags(ownerTextOf(entry.text ?? '') ?? '');
      if (text) prompts.push({ epoch, tool: 'claude', project, session: entry.sessionId ?? basename(file, '.jsonl'), text });
    } else if (entry.role === 'assistant' && (entry.kind === 'text' || entry.kind === 'tool_use')) {
      const piece = entry.kind === 'text' ? entry.text ?? '' : unescapeJsonText(entry.input ?? '');
      const record = records.get(entry.ts) ?? { epoch, parts: [] };
      record.parts.push(piece);
      records.set(entry.ts, record);
    }
  }
  const chunks = [...records.values()].map((record) => ({ epoch: record.epoch, text: normalizeText(record.parts.join(' ')) }));
  return { prompts, chunks };
}

// Every transcript in the provenance window: prompts inside the window, and agent text for the provenance check. Agent text older than the
// provenance days before the window is dropped here, as it cannot be the source of a prompt inside the window.
export async function collectPrompts(options, window) {
  const provenanceStart = window.lower - PROVENANCE_DAYS * DAY_MS;
  const files = await listTranscripts({ since: provenanceStart, includeSubagents: true });
  const prompts = [];
  const seen = new Set();
  const chunks = [];
  for (const item of files) {
    const part = item.source === 'codex'
      ? readCodexSession(item.file)
      : await readClaudeTranscript(item.file, options.entrypoints);
    for (const prompt of part.prompts) {
      // A forked or branched session copies its earlier turns, with the same timestamps, into a transcript of its own: one copy counts.
      const key = `${prompt.tool}\u0000${prompt.epoch}\u0000${prompt.text}`;
      if (prompt.epoch >= window.lower && prompt.epoch < window.upper && !seen.has(key)) {
        seen.add(key);
        prompts.push(prompt);
      }
    }
    for (const chunk of part.chunks) if (chunk.epoch >= provenanceStart) chunks.push(chunk);
  }
  return { prompts: prompts.sort((a, b) => a.epoch - b.epoch), chunks };
}

// The prompt as it is written: trimmed when it is very long, then with secrets masked.
function renderedText(text) {
  let kept = text;
  if (text.length > MAXIMUM_PROMPT_CHARACTERS) {
    const trimmed = text.length - MAXIMUM_PROMPT_CHARACTERS;
    kept = `${text.slice(0, MAXIMUM_PROMPT_CHARACTERS)}\n\n[... ${trimmed} more characters, mostly pasted material, trimmed]`;
  }
  return maskSecrets(kept, { keepGitHashes: true });
}

export function sectionsOf(prompts, chunks, since) {
  const owner = [];
  const excluded = [];
  const fresh = [];
  const written = agentWrittenPrompts(prompts, chunks);
  for (const prompt of prompts) {
    const minute = localMinute(prompt.epoch);
    const header = `## ${minute} · ${prompt.tool} · ${prompt.project}\nsession \`${prompt.session.slice(0, 8)}\`\n\n`;
    if (written.has(prompt)) {
      excluded.push(`${header}${renderedText(prompt.text)}\n`);
      continue;
    }
    owner.push(`${header}${renderedText(prompt.text)}\n`);
    if (since && minute >= since) fresh.push(owner[owner.length - 1]);
  }
  return { owner, excluded, fresh };
}

const render = (title, sections) => `# ${title}\n\n${sections.length} prompts, oldest first.\n\n${sections.join('\n---\n\n')}`;

function writeOutput(out, name, text) {
  writeFileSync(join(out, name), text, { mode: 0o600 });
}

// Adds the output folder to the checkout's local exclude file when git would otherwise track it. The entry is the output folder itself, or the
// owner-goals store (.omc/owner-goals) when the output folder sits inside it, because the store holds the quotes too. A folder outside the
// checkout, or the checkout itself, gets no entry. Reports to stderr.
function keepOutOfGit(out) {
  const git = (args) => spawnSync('git', ['-C', out, ...args], { encoding: 'utf-8' });
  if (git(['rev-parse', '--is-inside-work-tree']).status !== 0) return;
  if (git(['check-ignore', '-q', '.']).status === 0) return;
  const top = realpathSync(git(['rev-parse', '--show-toplevel']).stdout.trim());
  const inside = relative(top, realpathSync(out)).split(sep).join('/');
  if (inside === '' || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return;
  const folder = /^\.omc\/owner-goals(\/|$)/.test(inside) ? '.omc/owner-goals' : inside;
  const exclude = resolve(out, git(['rev-parse', '--git-path', 'info/exclude']).stdout.trim());
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `\n/${folder}/\n`);
  process.stderr.write(`added /${folder}/ to ${exclude} so the prompts stay out of git\n`);
}

export async function main(argv) {
  const options = parseOptions(argv);
  const window = windowOf(options, Date.now());
  mkdirSync(options.out, { recursive: true });
  keepOutOfGit(options.out);
  const { prompts, chunks } = await collectPrompts(options, window);
  const { owner, excluded, fresh } = sectionsOf(prompts, chunks, options.since);
  writeOutput(options.out, 'owner-prompts.md', render(`Owner prompts (typed by the owner, not written by an agent), ${window.label}`, owner));
  writeOutput(options.out, 'excluded-agent-written-prompts.md', render('Excluded: prompts an agent wrote first (audit file)', excluded));
  const summary = { out: options.out, window: window.label, owner_prompts: owner.length, excluded_agent_written: excluded.length };
  if (options.since) {
    writeOutput(options.out, 'new-owner-prompts.md', render(`Owner prompts since ${options.since}`, fresh));
    summary.new_prompts = fresh.length;
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
