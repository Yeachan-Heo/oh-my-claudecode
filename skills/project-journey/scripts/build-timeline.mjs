#!/usr/bin/env node
// Builds the timeline of one project from its commits, the owner's session boundaries, the decision trails and the verification
// ledger. Times are local. Prints one JSON summary line; `--usage` also writes the token usage by ISO week.
//
// Usage: build-timeline.mjs --out DIR [--project NAME] [--usage]
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { keepFilesOutOfGit, projectRootOf } from '../../owner-goals/scripts/lib/store.mjs';
import {
  dayHeading,
  estimateTokens,
  gitLines,
  isoWeekOf,
  localDay,
  localTime,
  oneLine,
  ownLedgerRows,
  readSessions,
  stateDirsOf,
  tsvFilesIn,
  tsvRows,
} from './lib/journey.mjs';

hardenWindowsExeSearch();

// Above this many estimated tokens the timeline needs the owner's consent before it is read by a subagent.
export const CONSENT_TOKENS = 100_000;

const KIND_ORDER = { commit: 0, session: 1, decision: 2, verify: 3 };

// One event per commit on the local branches (`--branches`), so refs the repository keeps for other purposes stay out.
export function commitEvents(root) {
  return gitLines(root, ['log', '--branches', '--no-color', '--format=%at%x09%h%x09%s']).map((line) => {
    const [at, hash, ...subject] = line.split('\t');
    return { ms: Number(at) * 1000, kind: 'commit', title: oneLine(`${hash} ${subject.join('\t')}`) };
  });
}

// Start and end of each session that has an owner prompt, numbered S1, S2 ... in order of their first prompt.
export function sessionEvents(sessions) {
  const events = [];
  sessions.forEach((session, index) => {
    const first = session.prompts[0];
    if (!first) return;
    const label = `S${index + 1}`;
    events.push({ ms: first.ms, kind: 'session', title: `${label} start: ${oneLine(first.text || '(no text)')}` });
    if (session.lastText) events.push({ ms: session.lastText.ms, kind: 'session', title: `${label} end: ${oneLine(session.lastText.text || '(no text)')}` });
  });
  return events;
}

// Rows of the verification ledger (`verify`) and of every decision trail (`decision`) in the state directories, and the verification rows of
// the workspace register that belong to this repository (`registerRows`, from `ownLedgerRows`). Both files are tab-separated with a header
// row, and a row whose timestamp cell is not a timestamp is skipped. A decision row reads `ts task decision rejected evidence`: the task cell
// is a JSON identity and stays out of the title, which is made of the decision, what was rejected and the evidence.
export function stateEvents(stateDirs, registerRows = null) {
  const events = [];
  for (const dir of stateDirs) {
    events.push(...verifyEvents(tsvRows(join(dir, 'verification-ledger.tsv'))));
    for (const file of tsvFilesIn(dir, /^decision-trail-.*\.tsv$/)) {
      const [trailHeader = [], ...trailRows] = tsvRows(file);
      for (const row of trailRows) {
        const cell = (name) => (row[trailHeader.indexOf(name)] ?? '').trim();
        const ms = Date.parse(cell('ts'));
        if (!Number.isFinite(ms)) continue;
        events.push({ ms, kind: 'decision', title: oneLine(['decision', 'rejected', 'evidence'].map(cell).filter(Boolean).join(' | ')) });
      }
    }
  }
  if (registerRows !== null) events.push(...verifyEvents(registerRows));
  return events;
}

// The `verify` events of a verification ledger given as its rows, header first.
function verifyEvents([header = [], ...ledgerRows]) {
  const events = [];
  for (const row of ledgerRows) {
    const cell = (name) => (row[header.indexOf(name)] ?? '').trim();
    const ms = Date.parse(cell('ts'));
    if (!Number.isFinite(ms)) continue;
    const ref = cell('ref');
    events.push({ ms, kind: 'verify', title: oneLine(`${cell('verdict')}: ${cell('evidence')}${ref ? ` (${ref})` : ''}`) });
  }
  return events;
}

// The timeline file: a header with the counts, the sources and the token estimate of the body, then one heading per local day and
// one row per event (`HH:MM kind title`). Sources without events are named as `none`.
export function renderTimeline({ project, events, sources }) {
  const days = new Map();
  for (const event of events) {
    const day = localDay(event.ms);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(`${localTime(event.ms)} ${event.kind} ${event.title}`);
  }
  const body = days.size === 0
    ? 'No events in the sources.\n'
    : [...days].map(([day, rows]) => `### ${dayHeading(day)}\n\n${rows.join('\n')}\n`).join('\n');
  const tokens = estimateTokens(body);
  const count = (value) => (value > 0 ? String(value) : 'none');
  const header = [
    `# Timeline: ${project}`,
    '',
    `Events: ${events.length}. Sources: commits ${count(sources.commits)}, sessions ${count(sources.sessions)}, `
      + `decisions ${count(sources.decisions)}, verifications ${count(sources.verifications)}. `
      + `Tokens: ${tokens} (bytes/4 of the body). needs_consent:${tokens > CONSENT_TOKENS}`,
    '',
  ].join('\n');
  return { text: `${header}\n${body}`, tokens, needsConsent: tokens > CONSENT_TOKENS };
}

// Token usage per ISO week and scope. A message id counts once; subagent rows (`sidechain`) are summed on their own rows.
export function renderUsage({ project, sessions }) {
  const seen = new Set();
  const totals = new Map();
  const keys = new Set();
  for (const session of sessions) {
    for (const row of session.usage) {
      if (row.messageId) {
        if (seen.has(row.messageId)) continue;
        seen.add(row.messageId);
      }
      const { year, week } = isoWeekOf(localDay(row.ms));
      const label = `${year}-W${String(week).padStart(2, '0')}`;
      const scope = row.isSidechain ? 'sidechain' : 'main';
      const id = `${label}\t${scope}`;
      if (!totals.has(id)) totals.set(id, { week: label, scope, sums: {} });
      const sums = totals.get(id).sums;
      for (const [key, value] of Object.entries(row.usage)) {
        if (typeof value !== 'number') continue;
        keys.add(key);
        sums[key] = (sums[key] ?? 0) + value;
      }
    }
  }
  const columns = [...keys].sort();
  const rows = [...totals.values()]
    .sort((a, b) => (a.week < b.week ? -1 : a.week > b.week ? 1 : a.scope.localeCompare(b.scope)))
    .map((row) => `| ${row.week} | ${row.scope} | ${columns.map((key) => row.sums[key] ?? 0).join(' | ')} |`);
  return [
    `# Usage by ISO week: ${project}`,
    '',
    'A repeated message id counts once. Subagent (sidechain) rows have their own rows.',
    '',
    `| week | scope | ${columns.join(' | ')} |`,
    `|---|---|${columns.map(() => '---').join('|')}|`,
    ...rows,
    '',
  ].join('\n');
}

export async function buildProject({ root, project }) {
  const stats = {};
  const sessions = await readSessions({ root, includeSubagents: true, stats });
  const sources = { commits: 0, sessions: 0, decisions: 0, verifications: 0 };
  const commits = commitEvents(root);
  const sessionRows = sessionEvents(sessions);
  const { dirs, register } = await stateDirsOf(root);
  const state = stateEvents(dirs, register === null ? null : ownLedgerRows(root, join(register, 'verification-ledger.tsv')));
  sources.commits = commits.length;
  sources.sessions = sessions.filter((session) => session.prompts.length > 0).length;
  sources.decisions = state.filter((event) => event.kind === 'decision').length;
  sources.verifications = state.filter((event) => event.kind === 'verify').length;
  const events = [...commits, ...sessionRows, ...state].sort(
    (a, b) => a.ms - b.ms || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
  );
  const timeline = renderTimeline({ project, events, sources });
  return { ...timeline, events, sources, sessions, stats };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: { out: { type: 'string' }, project: { type: 'string' }, usage: { type: 'boolean', default: false } },
  });
  if (!values.out) throw new Error('usage: build-timeline.mjs --out DIR [--project NAME] [--usage]');
  const cwd = process.cwd();
  const root = projectRootOf(cwd);
  if (!root) throw new Error('not inside a git repository');
  const project = values.project ?? basename(root);
  const outDir = resolve(values.out);
  const built = await buildProject({ root, project });
  mkdirSync(outDir, { recursive: true });
  keepFilesOutOfGit(outDir, ['timeline.md', ...(values.usage ? ['usage.md'] : [])]);
  const file = join(outDir, 'timeline.md');
  writeFileSync(file, built.text, { mode: 0o600 });
  if (values.usage) writeFileSync(join(outDir, 'usage.md'), renderUsage({ project, sessions: built.sessions }), { mode: 0o600 });
  process.stdout.write(`${JSON.stringify({
    file,
    events: built.events.length,
    tokens: built.tokens,
    needs_consent: built.needsConsent,
    sources: built.sources,
    transcripts_read: built.stats.transcripts_read,
    unplaced_transcripts: built.stats.unplaced_transcripts,
  })}\n`);
}

// realpath: argv keeps the path the script was started by (a symlink may be on it), while import.meta.url is the real file.
const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`build-timeline: ${error.message}\n`);
    process.exitCode = 1;
  });
}
