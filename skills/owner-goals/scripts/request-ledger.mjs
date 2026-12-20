#!/usr/bin/env node
// Ledger of overall requests for the owner-goals skill: sessions of the owner are grouped into requests inside one project root (the git
// common root, so worktrees of one repo share requests), and each request records its progress. Rules follow the request-progress skill of
// claude-mem (plugin/skills/request-progress/SKILL.md, Apache-2.0): one decision per session, `continue` only inside the same root, progress
// states with percent bands, and length limits on summaries, milestones and preferences. Stored in .omc/owner-goals/requests.json.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { isOwnerTyped, stripMemoryTags } from './lib/owner-prompts.mjs';
import { readJsonIfExists, storeDir, writeAtomic } from './lib/store.mjs';
import { listTranscripts, readTranscript } from '../../../scripts/lib/transcript-reader.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const DEFAULT_DAYS = 14;
const BATCH_SIZE = 20;
const STATES = ['shipped', 'in-progress', 'stalled', 'abandoned', 'unknown'];
const DECISIONS = ['continue', 'new', 'ignore'];
const LIMITS = { summary: 280, narrative: 1200, milestone: 200, milestones: 12, preferences: 10, story: 12_000, title: 120 };
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha = (text) => createHash('sha1').update(text).digest('hex');

// Percent bands of the source: 0 not started; 10 to 30 exploring or planning; 40 to 70 building; 80 to 95 in review or awaiting release;
// 100 shipped only.
export function percentAllowed(percent) {
  return Number.isInteger(percent) && (percent === 0 || percent === 100 || (percent >= 10 && percent <= 30) || (percent >= 40 && percent <= 70) || (percent >= 80 && percent <= 95));
}

// The git common root of a working directory: the main checkout for a worktree, the repository itself otherwise. Null outside git.
export function projectRootOf(cwd) {
  if (!cwd) return null;
  const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf-8' });
  if (result.status !== 0) return null;
  const common = resolve(cwd, result.stdout.trim());
  return realpathSync(basename(common) === '.git' ? dirname(common) : common);
}

const readLedger = () => readJsonIfExists(join(storeDir(), 'requests.json'), { schema: 1, requests: [], decisions: {} });
const writeLedger = (ledger) => writeAtomic(join(storeDir(), 'requests.json'), `${JSON.stringify(ledger, null, 2)}\n`);

// The owner's sessions of the window that have at least one owner prompt, each with its opening prompt. Oldest first.
export async function sessionsOf(days) {
  const sessions = new Map();
  for (const item of await listTranscripts({ days, codexDir: null })) {
    const { entries } = await readTranscript(item.file, { dedupeUserPrompts: true });
    const prompts = entries
      .filter((entry) => isOwnerTyped(entry) && entry.text)
      .map((entry) => ({ at: entry.ts ?? '', text: stripMemoryTags(entry.text) }))
      .filter((prompt) => prompt.text)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (prompts.length === 0) continue;
    const session = entries.find((entry) => entry.sessionId)?.sessionId ?? basename(item.file, '.jsonl');
    const cwd = entries.find((entry) => entry.cwd)?.cwd ?? null;
    const previous = sessions.get(session);
    if (previous && Date.parse(previous.firstAt) <= Date.parse(prompts[0].at)) continue;
    sessions.set(session, { session, cwd, projectRoot: projectRootOf(cwd), firstAt: prompts[0].at, opening: prompts[0].text });
  }
  return [...sessions.values()].sort((a, b) => Date.parse(a.firstAt) - Date.parse(b.firstAt));
}

const sessionView = (item) => ({ session: item.session, firstAt: item.firstAt, opening: item.opening.slice(0, 600), cwd: item.cwd, projectRoot: item.projectRoot });

export async function groupingInput(days) {
  const ledger = readLedger();
  const undecided = (await sessionsOf(days)).filter((item) => !ledger.decisions[item.session]);
  const counts = new Map();
  for (const item of undecided) counts.set(item.projectRoot, (counts.get(item.projectRoot) ?? 0) + 1);
  // The root with the most undecided sessions; a tie keeps the root of the earliest session.
  const chosen = undecided.length === 0
    ? null
    : [...counts.keys()].reduce((best, root) => (counts.get(root) > counts.get(best) ? root : best), undecided[0].projectRoot);
  const group = undecided.filter((item) => item.projectRoot === chosen);
  const batch = group.slice(0, BATCH_SIZE);
  return { root: chosen, sessions: batch.map(sessionView), remaining: undecided.length - batch.length };
}

function defaultTitle(opening) {
  return opening.split(/(?<=[.!?])\s/)[0].slice(0, LIMITS.title);
}

// Checks every decision before anything is written: each session is decided once, a decision never mixes roots, and `continue` joins a
// request of the same root.
export async function applyDecisions(input, days) {
  if (!isPlainObject(input) || !Array.isArray(input.decisions)) throw new Error('apply takes {"decisions": [...]}');
  const ledger = readLedger();
  const known = new Map((await sessionsOf(days)).map((item) => [item.session, item]));
  const decided = new Set();
  const added = [];
  for (const decision of input.decisions) {
    if (!isPlainObject(decision) || !DECISIONS.includes(decision.decision)) throw new Error('every decision needs decision: continue, new or ignore');
    if (!Array.isArray(decision.sessions) || decision.sessions.length === 0) throw new Error('every decision names its sessions');
    for (const session of decision.sessions) {
      if (!known.has(session)) throw new Error(`session ${session} is not an undecided session of the window`);
      if (ledger.decisions[session] || decided.has(session)) throw new Error(`session ${session} already has a decision`);
      decided.add(session);
    }
    const roots = new Set(decision.sessions.map((session) => known.get(session).projectRoot));
    if (roots.size > 1) throw new Error('a decision cannot join sessions of different roots');
    const root = [...roots][0];
    if (decision.sessions.length > 1 && root === null) throw new Error('sessions without a project root cannot be joined; decide them one by one');
    const at = new Date().toISOString();
    if (decision.decision === 'ignore') {
      for (const session of decision.sessions) ledger.decisions[session] = { decision: 'ignore', requestId: null, reason: String(decision.reason ?? ''), at };
      continue;
    }
    if (decision.decision === 'continue') {
      const request = ledger.requests.find((item) => item.id === decision.requestId);
      if (!request) throw new Error('continue needs the requestId of an existing request');
      if (request.root !== root) throw new Error('continue cannot join a request of another root');
      request.sessions.push(...decision.sessions.map((session) => ({ session, firstAt: known.get(session).firstAt })));
      for (const session of decision.sessions) ledger.decisions[session] = { decision: 'continue', requestId: request.id, at };
      continue;
    }
    const title = decision.title === undefined ? defaultTitle(known.get(decision.sessions[0]).opening) : String(decision.title).trim();
    if (!title || title.length > LIMITS.title) throw new Error(`a title is 1 to ${LIMITS.title} characters`);
    const id = `rq-${sha(`${root ?? ''}\n${decision.sessions[0]}`).slice(0, 12)}`;
    const request = { id, root, title, titled: false, createdAt: at, sessions: decision.sessions.map((session) => ({ session, firstAt: known.get(session).firstAt })) };
    ledger.requests.push(request);
    added.push(id);
    for (const session of decision.sessions) ledger.decisions[session] = { decision: 'new', requestId: id, at };
  }
  writeLedger(ledger);
  return { decided: decided.size, requests: added };
}

function tailOf(file, lines = 40) {
  return existsSync(file) ? readFileSync(file, 'utf-8').split('\n').filter(Boolean).slice(-lines) : null;
}

function gitLog(root, since) {
  const result = spawnSync('git', ['-C', root, 'log', `--since=${since}`, '--format=%h %s', '-n', '30'], { encoding: 'utf-8' });
  return result.status === 0 ? result.stdout.split('\n').filter(Boolean) : [];
}

// Open pull requests of the root when the gh tool is available and authenticated; null otherwise.
function pullRequestsOf(root) {
  const result = spawnSync('gh', ['pr', 'list', '--limit', '20', '--json', 'number,title,state,headRefName'], { cwd: root, encoding: 'utf-8', timeout: 15_000 });
  if (result.error || result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

export function show(id) {
  const request = readLedger().requests.find((item) => item.id === id);
  if (!request) throw new Error(`no request with id ${id}`);
  const root = request.root;
  const since = request.sessions.map((item) => item.firstAt).sort()[0] ?? request.createdAt;
  const stateDir = root ? join(root, '.omc', 'state') : null;
  const trails = stateDir && existsSync(stateDir)
    ? readdirSync(stateDir).filter((name) => /^decision-trail-.*\.tsv$/.test(name)).sort().map((name) => ({ file: name, lines: tailOf(join(stateDir, name)) }))
    : [];
  return {
    request,
    commits: root ? gitLog(root, since) : [],
    pullRequests: root ? pullRequestsOf(root) : null,
    evidence: {
      verificationLedger: stateDir ? tailOf(join(stateDir, 'verification-ledger.tsv')) : null,
      decisionTrails: trails,
    },
  };
}

export function groupTitles(input) {
  if (!isPlainObject(input) || !Array.isArray(input.titles)) throw new Error('record-titles takes {"titles": [{"request", "title"}]}');
  const ledger = readLedger();
  for (const item of input.titles) {
    const request = ledger.requests.find((candidate) => candidate.id === item?.request);
    if (!request) throw new Error('a title names a request that does not exist');
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const words = title.split(/\s+/).filter(Boolean).length;
    if (words < 5 || words > 7 || title.length > LIMITS.title) throw new Error('a title is 5 to 7 words, at most 120 characters');
    request.title = title;
    request.titled = true;
  }
  writeLedger(ledger);
  return { titled: input.titles.length };
}

export function recordProgress(input) {
  if (!isPlainObject(input)) throw new Error('record-progress takes a JSON object');
  const ledger = readLedger();
  const request = ledger.requests.find((item) => item.id === input.request);
  if (!request) throw new Error('record-progress names a request that does not exist');
  if (!STATES.includes(input.state)) throw new Error(`state is one of ${STATES.join(', ')}`);
  if (!percentAllowed(input.percent)) throw new Error('percent is 0, 10 to 30, 40 to 70, 80 to 95, or 100');
  if ((input.state === 'shipped') !== (input.percent === 100)) throw new Error('shipped is 100 percent, and 100 percent is shipped');
  const text = (value, limit) => {
    if (value === undefined) return '';
    if (typeof value !== 'string' || value.length > limit) throw new Error(`text is a string of at most ${limit} characters`);
    return value;
  };
  const list = (value, count, limit) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > count) throw new Error(`a list holds at most ${count} items`);
    return value.map((item) => text(item, limit));
  };
  request.progress = {
    state: input.state,
    percent: input.percent,
    summary: text(input.summary, LIMITS.summary),
    narrative: text(input.narrative, LIMITS.narrative),
    milestones: list(input.milestones, LIMITS.milestones, LIMITS.milestone),
    preferences: list(input.preferences, LIMITS.preferences, 1000),
    recordedAt: new Date().toISOString(),
  };
  writeLedger(ledger);
  return { request: request.id, state: input.state, percent: input.percent };
}

export function recordFocus(input) {
  if (!isPlainObject(input) || !Array.isArray(input.focus)) throw new Error('record-focus takes {"focus": [{"request", "focusId"}]}');
  const store = readJsonIfExists(join(storeDir(), 'owner-goals.json'), null);
  if (!store) throw new Error('no owner-goals.json: run save-goals first');
  const focusIds = new Set((store.focus_areas ?? []).map((area) => area.id));
  const ledger = readLedger();
  for (const item of input.focus) {
    const request = ledger.requests.find((candidate) => candidate.id === item?.request);
    if (!request) throw new Error('record-focus names a request that does not exist');
    if (!focusIds.has(item.focusId)) throw new Error('record-focus names a focus area that owner-goals.json does not hold');
    request.focusId = item.focusId;
  }
  writeLedger(ledger);
  return { focus: input.focus.length };
}

export function recordStory(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('record-story takes the story as markdown on stdin');
  if (text.length > LIMITS.story) throw new Error(`the story is at most ${LIMITS.story} characters`);
  writeAtomic(join(storeDir(), 'story.md'), text.endsWith('\n') ? text : `${text}\n`);
  return { story: join(storeDir(), 'story.md') };
}

const readStdin = () => readFileSync(0, 'utf-8');
const readJsonStdin = () => JSON.parse(readStdin());

export async function run(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { days: { type: 'string' } } });
  const [command, argument] = positionals;
  const days = values.days === undefined ? DEFAULT_DAYS : Number(values.days);
  if (!Number.isInteger(days) || days < 1) throw new Error('--days takes a whole number of days, 1 or more');
  switch (command) {
    case 'grouping-input': return groupingInput(days);
    case 'apply': if (argument !== '-') throw new Error('apply reads its decisions from stdin: apply -'); return applyDecisions(readJsonStdin(), days);
    case 'show': if (!argument) throw new Error('show takes a request id'); return show(argument);
    case 'title-input': return titleInput();
    case 'record-titles': return groupTitles(readJsonStdin());
    case 'record-progress': return recordProgress(readJsonStdin());
    case 'record-focus': return recordFocus(readJsonStdin());
    case 'record-story': return recordStory(readStdin());
    default: throw new Error('commands: grouping-input, apply -, show ID, title-input, record-titles -, record-progress -, record-focus -, record-story -');
  }
}

// Requests still waiting for a title of 5 to 7 words, with their opening asks and their progress.
export function titleInput() {
  const ledger = readLedger();
  return {
    requests: ledger.requests
      .filter((request) => !request.titled)
      .map((request) => ({ id: request.id, title: request.title, sessions: request.sessions, progress: request.progress ?? null })),
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  run(process.argv.slice(2)).then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
