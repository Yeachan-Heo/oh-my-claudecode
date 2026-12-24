#!/usr/bin/env node
// Exports the prompts the owner typed in a window into the --out folder: owner-prompts.md (oldest first), excluded-agent-written-prompts.md
// (what the provenance check removed, for audit) and, with --since, new-owner-prompts.md. Claude Code transcripts and Codex interactive
// sessions are read. Ported from the owner-goals export of claude-mem (see lib/owner-prompts.mjs). Secrets are masked before writing.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { listTranscripts } from '../../../scripts/lib/transcript-reader.mjs';
import {
  DAY_MS,
  MAXIMUM_PROMPT_CHARACTERS,
  agentWrittenPrompts,
  localMinute,
  provenanceStartOf,
  readOwnerTranscripts,
} from './lib/owner-prompts.mjs';

hardenWindowsExeSearch();

const SINCE_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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
  return { out: resolve(values.out), days, start: values.start, end: values.end, since: values.since };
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

// Every transcript in the provenance window: prompts inside the window, and agent text for the provenance check (see readOwnerTranscripts).
export async function collectPrompts(window) {
  const files = await listTranscripts({ since: provenanceStartOf(window.lower), includeSubagents: true });
  return readOwnerTranscripts(files, window);
}

// The prompt as it is written: secrets masked first, then trimmed when it is still very long. A cut before the masking can split a secret
// into a fragment too short for its pattern, and the fragment would be written.
function renderedText(text) {
  const masked = maskSecrets(text, { keepGitHashes: true });
  if (masked.length <= MAXIMUM_PROMPT_CHARACTERS) return masked;
  const trimmed = masked.length - MAXIMUM_PROMPT_CHARACTERS;
  return `${masked.slice(0, MAXIMUM_PROMPT_CHARACTERS)}\n\n[... ${trimmed} more characters, mostly pasted material, trimmed]`;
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
  const { prompts, chunks } = await collectPrompts(window);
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
