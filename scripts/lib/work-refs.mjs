/* global process */
/**
 * Work references (ESM): the issue and PR numbers a live OMC session works on, and the other live sessions that share them.
 *
 * Each session keeps one JSON file under the global state root with the numbers its prompts and branch name, so a second
 * live session on the same number can be told about it. A teleported worktree keeps a file of its own with no session id;
 * it is live while its directory exists. The keyword detector calls these functions only when workRefsOn() is true.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { readRegularFile } from './regular-file.mjs';
import { pidAlive } from './remote-runs.mjs';
import { compareStartIdentity, recordedStartIdentity } from './state-lock.mjs';
import { sharedProjectDir } from './state-root.mjs';

const SCHEMA_VERSION = 1;
/** Distinct numbers kept per record; the newest stay. */
const MAX_REFS = 10;
/** Only this many leading characters of a prompt are read. */
const PROMPT_LIMIT = 4000;
/** A work word counts only when it starts within this many characters before the number. */
const INTENT_WINDOW = 40;
/** A dead record last written longer ago than this (by file time) is removed on the next write. */
const STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** Limit of the git call that reads the origin remote. */
const GIT_TIMEOUT_MS = 500;
const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const SOURCES = new Set(['prompt', 'branch', 'teleport']);
const INTENTS = new Set(['work', 'mention']);

/** The switch OMC_WORK_REFS: on only when it is exactly '1'. Any other value, or none, leaves the hook without effect. */
export function workRefsOn(env = process.env) {
  return env.OMC_WORK_REFS === '1';
}

// Work words, whole words only. Letter boundaries use \p{L}, because \b does not see Polish letters.
const WORK_WORD = /(?<!\p{L})(?:fix|implement|resolve|solve|close|work\s+on|start|take|continue|finish|address|handle|review|napraw|popraw|zrób|zaimplementuj|rozwiąż|dokończ|kontynuuj|weź|pracuj\s+nad|zajmij\s+się|zrecenzuj)(?!\p{L})/giu;
const SENTENCE_BREAK = /[.!?;\n]/;
// https://host/owner/repo/issues/N, /pull/N, GitLab /-/merge_requests/N. Group 1 is the repository, group 2 the number.
const URL_REF = /https?:\/\/\S*?\/([^\s/]+)(?:\/-)?\/(?:issues|pull|merge_requests)\/(\d{1,6})(?![\p{L}\p{N}])/giu;
// owner/repo#N. Group 2 is the repository, group 3 the number.
const SLUG_REF = /(?<![\w.\-/])([\w.-]+)\/([\w.-]+)#(\d{1,6})(?![\p{L}\p{N}])/gu;
// issue, PR, pull request, MR or zgłoszenie followed by the number, with or without #.
const KEYWORD_REF = /(?<!\p{L})(?:issue|PR|pull\s+request|MR|zgłoszenie)(?!\p{L})(?:\s+#?|#)(\d{1,6})(?![\p{L}\p{N}])/giu;
// #N with 2 to 5 digits, not followed by a letter or digit.
const BARE_REF = /#(\d{2,5})(?![\p{L}\p{N}])/gu;
const NUMBER_FORMS = [
  { re: URL_REF, number: 2, repo: 1 },
  { re: SLUG_REF, number: 3, repo: 2 },
  { re: KEYWORD_REF, number: 1, repo: null },
  { re: BARE_REF, number: 1, repo: null },
];
const BRANCH_REF = /^(?:fix|issue|issues|pr|gh|bug|feat|feature|hotfix)[/-](\d{1,6})(?:[-_/]|$)/;

/** The intent of the number that starts at `start`: a work word in the same sentence, at most INTENT_WINDOW characters before it, after `floor`. */
function workWordBefore(text, start, floor) {
  const sentence = text.slice(floor, start).split(SENTENCE_BREAK).pop();
  const near = sentence.length - INTENT_WINDOW;
  for (const match of sentence.matchAll(WORK_WORD)) {
    if (match.index >= near) return true;
  }
  return false;
}

/** Every number reference in `text`, in order. A match inside an earlier one (such as #N in owner/repo#N) is dropped. */
function numberRefs(text) {
  const all = [];
  for (const form of NUMBER_FORMS) {
    for (const match of text.matchAll(form.re)) {
      all.push({
        start: match.index,
        end: match.index + match[0].length,
        number: Number(match[form.number]),
        repo: form.repo === null ? null : match[form.repo].toLowerCase(),
      });
    }
  }
  all.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  let end = 0;
  for (const ref of all) {
    if (ref.start < end) continue;
    kept.push(ref);
    end = ref.end;
  }
  return kept;
}

/**
 * The number a prompt names: { number, repo, intent } or null. `repo` is the lower-case repository name when the text names one, else null.
 * A work word in the same sentence before a number makes it 'work'; the first 'work' number wins. Without one, a single number is 'mention'.
 */
export function refFromPrompt(text) {
  if (typeof text !== 'string') return null;
  const scope = text.slice(0, PROMPT_LIMIT);
  let floor = 0;
  const refs = numberRefs(scope).map((ref) => {
    const intent = workWordBefore(scope, ref.start, floor) ? 'work' : 'mention';
    floor = ref.end;
    return { number: ref.number, repo: ref.repo, intent };
  });
  if (refs.length === 0) return null;
  const work = refs.find((ref) => ref.intent === 'work');
  if (work) return work;
  const distinct = new Set(refs.map((ref) => `${ref.repo ?? ''}#${ref.number}`));
  return distinct.size === 1 ? refs[0] : null;
}

/** The number in a branch name such as fix/123-login: { number, repo: null, intent: 'work' } or null. */
export function refFromBranch(name) {
  if (typeof name !== 'string') return null;
  const match = BRANCH_REF.exec(name);
  return match ? { number: Number(match[1]), repo: null, intent: 'work' } : null;
}

/**
 * The repository name of a directory: the last part of its origin URL without `.git`, in lower case, so a fork and the main
 * repository match. Without an origin, the lower-case name of the shared project directory.
 */
export function repoName(directory) {
  const fromOrigin = originRepoName(directory);
  if (fromOrigin !== null) return fromOrigin;
  return basename(sharedProjectDir(directory)).toLowerCase();
}

function originRepoName(directory) {
  let url;
  try {
    url = execFileSync('git', ['-C', directory, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    });
  } catch {
    return null;
  }
  const last = url.trim().replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:\\]/).pop();
  return last ? last.toLowerCase() : null;
}

function workRefsDir() {
  return getGlobalOmcStatePath('work-refs');
}

function sessionFile(sessionId) {
  return join(workRefsDir(), `session-${sessionId}.json`);
}

function worktreeFile(cwd) {
  const digest = createHash('sha256').update(resolve(cwd)).digest('hex').slice(0, 16);
  return join(workRefsDir(), `worktree-${digest}.json`);
}

function isSafeSessionId(sessionId) {
  return typeof sessionId === 'string' && SAFE_SESSION_ID.test(sessionId);
}

/** A ref as a caller gives it: a number, an intent, a source, and a repository that may be null. */
function isRefInput(ref) {
  return ref !== null && typeof ref === 'object' && Number.isSafeInteger(ref.number) && ref.number > 0
    && INTENTS.has(ref.intent) && SOURCES.has(ref.source)
    && (ref.repo === undefined || ref.repo === null || typeof ref.repo === 'string');
}

/** A ref as read from disk. A malformed entry is dropped, not repaired. */
function isStoredRef(ref) {
  return ref !== null && typeof ref === 'object' && Number.isSafeInteger(ref.number) && ref.number > 0
    && typeof ref.repo === 'string' && INTENTS.has(ref.intent) && SOURCES.has(ref.source) && typeof ref.at === 'string';
}

/** The record at `path`, or null when the file is missing, unreadable, or not a work-refs record of this schema. */
function readRecord(path) {
  let value;
  try {
    value = JSON.parse(readRegularFile(path));
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.schema_version !== SCHEMA_VERSION || typeof value.cwd !== 'string') return null;
  if (value.session_id !== null && typeof value.session_id !== 'string') return null;
  if (!Array.isArray(value.refs)) return null;
  return {
    ...value,
    refs: value.refs.filter(isStoredRef),
    notified: Array.isArray(value.notified) ? value.notified.filter((key) => typeof key === 'string') : [],
  };
}

function writeRecord(path, record) {
  atomicWriteFileSync(path, `${JSON.stringify({ schema_version: SCHEMA_VERSION, ...record }, null, 2)}\n`);
}

function recordPaths() {
  let names;
  try {
    names = readdirSync(workRefsDir());
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith('.json') && !name.startsWith('.')).map((name) => join(workRefsDir(), name));
}

function readAllRecords() {
  return recordPaths().map((path) => readRecord(path)).filter((record) => record !== null);
}

/** A session lives while its host pid is alive and is not another process now. A worktree record lives while its directory exists. */
function isLive(record) {
  if (record.session_id === null) return existsSync(record.cwd);
  return typeof record.pid === 'number' && pidAlive(record.pid) && compareStartIdentity(record.pid, record.pid_start) !== 'other';
}

const refKey = (ref) => `${ref.repo}#${ref.number}`;

/** Adds `ref`, or replaces the entry of the same number. A work entry is never replaced by a mention. The newest MAX_REFS stay. */
function mergeRef(refs, ref) {
  const existing = refs.find((item) => refKey(item) === refKey(ref));
  if (existing?.intent === 'work' && ref.intent === 'mention') return refs;
  return [...refs.filter((item) => refKey(item) !== refKey(ref)), ref].slice(-MAX_REFS);
}

/** Removes dead records last written more than STALE_MS ago. An unreadable file is left alone. */
function removeStaleRecords() {
  const cutoff = Date.now() - STALE_MS;
  for (const path of recordPaths()) {
    let mtime;
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (mtime >= cutoff) continue;
    const record = readRecord(path);
    if (record === null || isLive(record)) continue;
    try {
      unlinkSync(path);
    } catch {
      // Already gone: another writer removed it first.
    }
  }
}

/**
 * Records a number that the session `sessionId` works on or mentions. `pid` is the host process of the session, `ref` is
 * { number, repo, intent, source }; a missing repo is the name of the repository of `cwd`. Returns the stored entry, or null
 * when nothing was recorded (an invalid id, ref or pid). A work entry stays work when a mention of the same number follows.
 */
export function recordWorkRef({ sessionId, cwd, pid, ref }) {
  if (!isSafeSessionId(sessionId) || !isRefInput(ref) || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const path = sessionFile(sessionId);
  const current = readRecord(path);
  const stored = {
    number: ref.number,
    repo: ref.repo ?? repoName(cwd),
    intent: ref.intent,
    source: ref.source,
    at: new Date().toISOString(),
  };
  const refs = mergeRef(current?.refs ?? [], stored);
  writeRecord(path, {
    session_id: sessionId,
    cwd: resolve(cwd),
    pid,
    pid_start: recordedStartIdentity(pid),
    refs,
    notified: current?.notified ?? [],
  });
  removeStaleRecords();
  return refs.find((item) => refKey(item) === refKey(stored));
}

/**
 * Records that the teleported worktree at `cwd` works on `number`. The record has no session; it is live while `cwd` exists.
 * `repo` defaults to the name of the repository of `cwd`. Returns the stored entry, or null for an invalid number.
 */
export function recordWorktreeRef({ cwd, number, repo }) {
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const path = worktreeFile(cwd);
  const stored = { number, repo: repo ?? repoName(cwd), intent: 'work', source: 'teleport', at: new Date().toISOString() };
  const refs = mergeRef(readRecord(path)?.refs ?? [], stored);
  writeRecord(path, { session_id: null, cwd: resolve(cwd), pid: null, pid_start: null, refs, notified: [] });
  removeStaleRecords();
  return refs.find((item) => refKey(item) === refKey(stored));
}

/**
 * The live refs that match `number` and `repo` (both optional), newest first. Each item is
 * { sessionId, cwd, number, repo, intent, source, at }; sessionId is null for a teleported worktree.
 * Dead records and unreadable files are skipped.
 */
export function findWorkRefs({ number, repo } = {}) {
  const wantNumber = number === undefined ? null : Number(number);
  const wantRepo = repo === undefined ? null : String(repo).toLowerCase();
  const found = [];
  for (const record of readAllRecords()) {
    if (!isLive(record)) continue;
    for (const ref of record.refs) {
      if (wantNumber !== null && ref.number !== wantNumber) continue;
      if (wantRepo !== null && ref.repo !== wantRepo) continue;
      found.push({
        sessionId: record.session_id,
        cwd: record.cwd,
        number: ref.number,
        repo: ref.repo,
        intent: ref.intent,
        source: ref.source,
        at: ref.at,
      });
    }
  }
  return found.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/**
 * The other live sessions that hold one of `refs` (same number and repository) when either side has a work intent.
 * A pair is reported once: it is written to the `notified` list of `sessionId`. Returns
 * [{ sessionId, cwd, number, repo, theirIntent }], where theirIntent is the other session's intent for the number.
 */
export function claimConflicts({ sessionId, refs }) {
  if (!isSafeSessionId(sessionId)) return [];
  const path = sessionFile(sessionId);
  const own = readRecord(path);
  if (own === null) return [];
  const notified = new Set(own.notified);
  const others = readAllRecords().filter((record) => record.session_id !== null && record.session_id !== sessionId && isLive(record));
  const conflicts = [];
  for (const ref of refs) {
    if (!isStoredRef(ref)) continue;
    for (const record of others) {
      for (const theirs of record.refs) {
        if (theirs.number !== ref.number || theirs.repo !== ref.repo) continue;
        if (ref.intent !== 'work' && theirs.intent !== 'work') continue;
        const key = JSON.stringify([ref.repo, ref.number, record.session_id]);
        if (notified.has(key)) continue;
        notified.add(key);
        conflicts.push({ sessionId: record.session_id, cwd: record.cwd, number: ref.number, repo: ref.repo, theirIntent: theirs.intent });
      }
    }
  }
  if (conflicts.length > 0) writeRecord(path, { ...own, notified: [...notified] });
  return conflicts;
}
