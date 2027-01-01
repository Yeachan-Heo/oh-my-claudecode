#!/usr/bin/env node
// Local review of one calendar year from the owner's sessions: sessions, prompts, tokens, projects, the busiest day, the longest run
// of active days and the commits of the projects. Writes a self-contained HTML file to journey/ under the project's OMC state root
// and prints the figures as
// `key: value` lines. Nothing leaves the machine. Prompt text appears in the file only with --with-titles.
//
// Usage: year-review.mjs [--year YYYY] [--with-titles]
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { projectRootOf } from '../../owner-goals/scripts/lib/store.mjs';
import { gitLines, localDay, localTime, oneLine, readSessions } from './lib/journey.mjs';

hardenWindowsExeSearch();

const TITLE_CHARACTERS = 200;
const DAY_MS = 86_400_000;

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

// The session a subagent transcript (`agent-*.jsonl` under `<session>/subagents/`, at any depth) belongs to, or null for any other transcript.
function subagentOwnerOf(file) {
  const parts = file.split(sep);
  const at = parts.lastIndexOf('subagents');
  return at > 0 ? parts[at - 1] : null;
}

// Summarizes the year: the sessions and prompts of the year, the usage of the year (a repeated message id counted once) and the
// commits made in the year in the projects the sessions ran in. A session counts when it has an owner prompt in the year.
export async function summarizeYear(year, { sessions }) {
  const inYear = (ms) => localDay(ms).startsWith(`${year}-`);
  const counted = [];
  const prompts = [];
  for (const session of sessions) {
    const own = session.prompts.filter((prompt) => inYear(prompt.ms));
    if (own.length === 0) continue;
    counted.push({ session, own });
    prompts.push(...own);
  }
  const perDay = new Map();
  for (const prompt of prompts) perDay.set(localDay(prompt.ms), (perDay.get(localDay(prompt.ms)) ?? 0) + 1);
  let busiest = null;
  for (const [day, count] of [...perDay].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (busiest === null || count > busiest.count) busiest = { day, count };
  }
  const days = [...perDay.keys()].sort();
  let longest = 0;
  let run = 0;
  let previous = null;
  for (const day of days) {
    const ms = Date.parse(`${day}T00:00:00Z`);
    run = previous !== null && ms - previous === DAY_MS ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = ms;
  }
  // A counted session brings its own usage and that of its subagent transcripts, which hold most of its tokens.
  const countedSessions = new Set(counted.map(({ session }) => session));
  const countedIds = new Set([...countedSessions].map((session) => basename(session.file, '.jsonl')));
  const seen = new Set();
  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  for (const session of sessions) {
    const owner = subagentOwnerOf(session.file);
    if (owner === null ? !countedSessions.has(session) : !countedIds.has(owner)) continue;
    for (const row of session.usage) {
      if (!inYear(row.ms)) continue;
      if (row.messageId) {
        if (seen.has(row.messageId)) continue;
        seen.add(row.messageId);
      }
      for (const key of Object.keys(usage)) if (typeof row.usage[key] === 'number') usage[key] += row.usage[key];
    }
  }
  // Sessions whose directory is no longer a checkout name no project; the roots that fail to read are reported, not skipped.
  const roots = [...new Set(counted.filter(({ session }) => !session.unplaced).map(({ session }) => session.root).filter(Boolean))];
  const hashes = new Set();
  const unreadRoots = [];
  for (const root of roots) {
    try {
      // Each commit is dated here, in the same local years as the prompts: git's --since stops at the first older commit of its walk, and that
      // walk is not in date order, so a date filter in git drops commits.
      for (const line of gitLines(root, ['log', '--branches', '--format=%H %ct'])) {
        const [hash, epoch] = line.split(' ');
        if (inYear(Number(epoch) * 1000)) hashes.add(hash);
      }
    } catch (error) {
      unreadRoots.push(`${basename(root)}: ${error.message}`);
    }
  }
  return {
    year,
    sessions: counted.length,
    prompts: prompts.length,
    tokens: usage.input_tokens + usage.output_tokens,
    cache_tokens: usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
    projects: roots.map((root) => basename(root)).sort(),
    busiest_day: busiest,
    longest_streak_days: longest,
    commits: hashes.size,
    unplaced_transcripts: sessions.filter((session) => session.unplaced && session.prompts.some((prompt) => inYear(prompt.ms))).length,
    unread_roots: unreadRoots,
    titles: counted.map(({ own }) => {
      const prompt = own[0];
      const text = oneLine(prompt.text || '(no text)');
      return { when: `${localDay(prompt.ms)} ${localTime(prompt.ms)}`, text: text.length > TITLE_CHARACTERS ? `${text.slice(0, TITLE_CHARACTERS)}…` : text };
    }),
  };
}

// The HTML report: figures only, and the first prompt of each session when `withTitles` is set.
export function renderHtml(summary, { withTitles }) {
  const rows = [
    ['Sessions', summary.sessions],
    ['Prompts', summary.prompts],
    ['Tokens (input and output)', summary.tokens],
    ['Cache tokens', summary.cache_tokens],
    ['Projects', summary.projects.length],
    ['Busiest day', summary.busiest_day ? `${summary.busiest_day.day} (${summary.busiest_day.count} prompts)` : 'none'],
    ['Longest run of active days', summary.longest_streak_days],
    ['Commits in the repositories', summary.commits],
  ];
  const table = rows.map(([label, value]) => `<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`).join('\n');
  const projects = summary.projects.map((name) => `<li>${escapeHtml(name)}</li>`).join('\n');
  const titles = withTitles
    ? `<h2>First prompt of each session</h2>\n<ol>\n${summary.titles.map(({ when, text }) => `<li><time>${escapeHtml(when)}</time> ${escapeHtml(text)}</li>`).join('\n')}\n</ol>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Year ${escapeHtml(summary.year)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem}th{text-align:left;padding-right:2rem}td{padding:.2rem 0}</style>
</head>
<body>
<h1>Year ${escapeHtml(summary.year)}</h1>
<table>
${table}
</table>
<h2>Projects</h2>
<ul>
${projects}
</ul>
${titles}
</body>
</html>
`;
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: { year: { type: 'string' }, 'with-titles': { type: 'boolean', default: false } },
  });
  const year = values.year ?? String(new Date().getFullYear());
  if (!/^\d{4}$/.test(year)) throw new Error(`not a year: ${year}`);
  const summary = await summarizeYear(year, { sessions: await readSessions({ includeSubagents: true }) });
  if (summary.sessions === 0) {
    process.stdout.write(`no data: no sessions in ${year}\n`);
    return;
  }
  const cwd = process.cwd();
  // A root without `.git` is not a checkout (a bare repository): the state root is then the one of the working directory.
  const root = projectRootOf(cwd);
  const outDir = join(await resolveOmcStateRoot(root !== null && existsSync(join(root, '.git')) ? root : cwd), 'journey');
  mkdirSync(outDir, { recursive: true });
  const file = resolve(outDir, `year-${year}.html`);
  writeFileSync(file, renderHtml(summary, { withTitles: values['with-titles'] }));
  const busiest = summary.busiest_day ? `${summary.busiest_day.day} (${summary.busiest_day.count})` : 'none';
  process.stdout.write([
    `sessions: ${summary.sessions}`,
    `prompts: ${summary.prompts}`,
    `tokens: ${summary.tokens}`,
    `cache_tokens: ${summary.cache_tokens}`,
    `projects: ${summary.projects.length}`,
    `busiest_day: ${busiest}`,
    `longest_streak_days: ${summary.longest_streak_days}`,
    `commits: ${summary.commits}`,
    `unplaced_transcripts: ${summary.unplaced_transcripts}`,
    `unread_roots: ${summary.unread_roots.length}`,
    ...summary.unread_roots.map((line) => `unread_root: ${line}`),
    `file: ${file}`,
    '',
  ].join('\n'));
}

// realpath: argv keeps the path the script was started by (a symlink may be on it), while import.meta.url is the real file.
const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`year-review: ${error.message}\n`);
    process.exitCode = 1;
  });
}
