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
import { existsSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
/** A session record that is not live and was last written longer ago than this (by its written_at) is removed on the next write. */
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
const WORK_WORD = /(?<!\p{L})(?:fixes|closes|fix|implement|resolve|solve|close|work\s+on|start|continue|finish|address|handle|review|napraw|popraw|zrób|zaimplementuj|rozwiąż|dokończ|kontynuuj|weź|pracuj\s+nad|zajmij\s+się|zrecenzuj)(?!\p{L})/giu;
// A dot ends a sentence only when a space or the end follows it, so a dot inside a file name (config.json) does not.
const SENTENCE_BREAK = /[!?;\n]|\.(?!\S)/;
// A work word right after one of these is a prohibition, not work: 'nie pracuj nad #45' names a number the user leaves alone.
const NEGATION_BEFORE = /(?<!\p{L})(?:nie|bez|not|never|no|without|don['’]?t|do\s+not)\s*$/iu;
// https://host/owner/repo/issues/N, /pull/N, GitLab /-/merge_requests/N. Group 1 is the repository, group 2 the number.
const URL_REF = /https?:\/\/\S*?\/([^\s/]+)(?:\/-)?\/(?:issues|pull|merge_requests)\/(\d{1,6})(?![\p{L}\p{N}])/giu;
// owner/repo#N. Group 2 is the repository, group 3 the number.
const SLUG_REF = /(?<![\w.\-/])([\w.-]+)\/([\w.-]+)#(\d{1,6})(?![\p{L}\p{N}])/gu;
// issue, PR, pull request, MR or zgłoszenie followed by the number, with or without #.
const KEYWORD_REF = /(?<!\p{L})(?:issue|PR|pull\s+request|MR|zgłoszenie)(?!\p{L})(?:\s+#?|#)(\d{1,6})(?![\p{L}\p{N}])/giu;
// #N with 2 to 5 digits, not followed by a letter or digit, and not glued to a word, a path, a dot or an entity (page.html#12, index.#12, &#333;).
const BARE_REF = /(?<![\p{L}\p{N}&/.])#(\d{2,5})(?![\p{L}\p{N}])/gu;
// A colour word right before the # ("color #333", "color: #333", "kolor na #333") or right after it ("#333 jako kolor") makes the # a colour, not a number.
const COLOUR_BEFORE = /(?<!\p{L})(?:colou?r|kolor\p{L}*|barw\p{L}*|background|tło)(?:\s+(?:na|to|is|=)|\s*[:=])?\s*$/iu;
const COLOUR_AFTER = /^\s*(?:jako|as)\s+(?:a\s+)?(?:colou?r|kolor\p{L}*)(?!\p{L})/iu;
const isColour = (text, start, end) => COLOUR_BEFORE.test(text.slice(0, start)) || COLOUR_AFTER.test(text.slice(end));
const NUMBER_FORMS = [
  { re: URL_REF, number: 2, repo: 1 },
  { re: SLUG_REF, number: 3, repo: 2 },
  { re: KEYWORD_REF, number: 1, repo: null },
  { re: BARE_REF, number: 1, repo: null, skip: isColour },
];
const BRANCH_REF = /^(?:fix|issue|issues|pr|gh|bug|feat|feature|hotfix)[/-](\d{1,6})(?:[-_/]|$)/;

/** The intent of the number that starts at `start`: a work word in the same sentence, at most INTENT_WINDOW characters before it, after `floor`. */
function workWordBefore(text, start, floor) {
  const sentence = text.slice(floor, start).split(SENTENCE_BREAK).pop();
  const near = sentence.length - INTENT_WINDOW;
  for (const match of sentence.matchAll(WORK_WORD)) {
    if (match.index >= near && !NEGATION_BEFORE.test(sentence.slice(0, match.index))) return true;
  }
  return false;
}

/** Every number reference in `text`, in order. A match inside an earlier one (such as #N in owner/repo#N) is dropped. */
function numberRefs(text) {
  const all = [];
  for (const form of NUMBER_FORMS) {
    for (const match of text.matchAll(form.re)) {
      const end = match.index + match[0].length;
      if (form.skip?.(text, match.index, end)) continue;
      all.push({
        start: match.index,
        end,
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
 * repository match. Without an origin, the full path of the shared project directory: two directories with the same name and no
 * origin are two projects, so they do not match. A path always holds a separator and an origin name never does, so the two never collide.
 */
export function repoName(directory) {
  const fromOrigin = originRepoName(directory);
  if (fromOrigin !== null) return fromOrigin;
  return sharedProjectDir(directory);
}

function originRepoName(directory) {
  let url;
  try {
    url = execFileSync('git', ['-C', directory, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
      windowsHide: true,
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

/** The directory through its symlinks when it exists, so the path git reports and the path teleport was given name one record. */
function canonicalDir(directory) {
  try {
    return realpathSync(directory);
  } catch {
    return resolve(directory);
  }
}

function worktreeFile(cwd) {
  const digest = createHash('sha256').update(canonicalDir(cwd)).digest('hex').slice(0, 16);
  return join(workRefsDir(), `worktree-${digest}.json`);
}

/** The root of the checkout that holds `directory`: the nearest directory with a `.git` entry (a file in a linked worktree). Null outside git. */
function checkoutRootOf(directory) {
  let cursor = resolve(directory);
  while (true) {
    if (existsSync(join(cursor, '.git'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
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
  if (typeof value.written_at !== 'string' || !Number.isFinite(Date.parse(value.written_at))) return null;
  if (value.session_id !== null && !(Number.isSafeInteger(value.pid) && value.pid > 0)) return null;
  return {
    ...value,
    refs: value.refs.filter(isStoredRef),
    notified: Array.isArray(value.notified) ? value.notified.filter((key) => typeof key === 'string') : [],
  };
}

/** Writes exactly the fields of the schema, so no value read from disk is copied into the file by accident. */
function writeRecord(path, record) {
  const { session_id, cwd, pid, pid_start, written_at, refs, notified } = record;
  const fields = { schema_version: SCHEMA_VERSION, session_id, cwd, pid, pid_start, written_at, refs, notified };
  atomicWriteFileSync(path, `${JSON.stringify(fields, null, 2)}\n`);
}

/** The start identity of each pid, read once per pid in this process: a read may start ps or PowerShell. */
const startIdentities = new Map();

function startIdentityOf(pid) {
  if (!startIdentities.has(pid)) startIdentities.set(pid, recordedStartIdentity(pid));
  return startIdentities.get(pid);
}

/** Writes a session record for host process `pid` now. Its start identity is read here, and its write time is later than every sibling. */
function writeSessionRecord(path, { sessionId, cwd, pid, refs, notified }) {
  const pidStart = startIdentityOf(pid);
  const written_at = nextWrittenAt(readAllRecords(), `${pid}:${pidStart ?? ''}`);
  writeRecord(path, { session_id: sessionId, cwd: resolve(cwd), pid, pid_start: pidStart, written_at, refs, notified });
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

/** Every readable record, each with its file `path`. */
function readAllRecords() {
  return recordPaths().flatMap((path) => {
    const record = readRecord(path);
    return record === null ? [] : [{ ...record, path }];
  });
}

/**
 * True when the host process of a session record is alive and is not another process now. A record without a start identity, or one
 * whose identity cannot be read now, counts as alive, as compareStartIdentity reads it.
 */
function processAlive(record) {
  if (!pidAlive(record.pid)) return false;
  const recorded = record.pid_start ?? '';
  const current = startIdentityOf(record.pid);
  if (recorded === '' || current === null || current === recorded) return true;
  return compareStartIdentity(record.pid, recorded) !== 'other';
}

/**
 * A record is live when its directory exists (a worktree record) or its host process is alive (a session record). Callers check
 * currentRecords first, so a superseded session record is not live. Reads process state: call it only for records that matter.
 */
function isLive(record) {
  if (record.session_id === null) return existsSync(record.cwd);
  return processAlive(record);
}

/** The key of a session record's host process: a process that starts again gets another key. */
const processKey = (record) => `${record.pid}:${record.pid_start ?? ''}`;

/**
 * The records that are not superseded. Several session records of one host process (a /clear or a /resume in the same process)
 * all name that process; only the one written last is current. Worktree records are always current. Reads no process state.
 */
function currentRecords(records) {
  const newest = new Map();
  for (const record of records) {
    if (record.session_id === null) continue;
    const key = processKey(record);
    const seen = newest.get(key);
    if (seen === undefined || Date.parse(record.written_at) > Date.parse(seen.written_at)) newest.set(key, record);
  }
  return new Set(records.filter((record) => record.session_id === null || newest.get(processKey(record)) === record));
}

/** The write time of a new record: now, but later than every session record of the same host process, so the newest is never a tie. */
function nextWrittenAt(records, key) {
  let at = Date.now();
  for (const record of records) {
    if (record.session_id !== null && processKey(record) === key) at = Math.max(at, Date.parse(record.written_at) + 1);
  }
  return new Date(at).toISOString();
}

const refKey = (ref) => `${ref.repo}#${ref.number}`;

/** Adds `ref`, or replaces the entry of the same number. A work entry is never replaced by a mention. The newest MAX_REFS stay. */
function mergeRef(refs, ref) {
  const existing = refs.find((item) => refKey(item) === refKey(ref));
  if (existing?.intent === 'work' && ref.intent === 'mention') return refs;
  return [...refs.filter((item) => refKey(item) !== refKey(ref)), ref].slice(-MAX_REFS);
}

/**
 * True when `path` is missing (stat gives ENOENT) while its parent directory exists. A parent that is missing too means a disk that
 * is not mounted, so nothing is gone for good; any other stat error also keeps the path.
 */
function directoryGone(path) {
  try {
    statSync(path);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT' && existsSync(dirname(path));
  }
}

/**
 * Removes the record of a teleported worktree whose directory is gone (see directoryGone), and each session record that was last
 * written more than STALE_MS ago and whose host process is not alive. A replaced record of a live process stays: its session
 * returns to it by /resume. An unreadable file is left alone.
 */
function removeStaleRecords() {
  const cutoff = Date.now() - STALE_MS;
  for (const record of readAllRecords()) {
    const stale = record.session_id === null
      ? directoryGone(record.cwd)
      : Date.parse(record.written_at) < cutoff && !processAlive(record);
    if (!stale) continue;
    try {
      unlinkSync(record.path);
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
  writeSessionRecord(path, { sessionId, cwd, pid, refs, notified: current?.notified ?? [] });
  removeStaleRecords();
  return refs.find((item) => refKey(item) === refKey(stored));
}

/**
 * Keeps a session live at a prompt that names no number. Its record is written again only when its host pid, the start identity of
 * that pid, or its directory changed, or when a newer record of the same host process exists (a return to this session by /resume). A session without a record of its
 * own (after /clear) gets an empty one when another session record of its host process exists; otherwise it writes nothing.
 * Returns true when it wrote.
 */
export function touchWorkSession({ sessionId, cwd, pid }) {
  if (!isSafeSessionId(sessionId) || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const path = sessionFile(sessionId);
  const own = readRecord(path);
  const dir = resolve(cwd);
  const records = readAllRecords();
  if (own === null) {
    if (!hasSiblingOfProcess(records, sessionId, pid)) return false;
  } else {
    const key = processKey(own);
    const newerSibling = records.some((record) => record.session_id !== null && record.session_id !== sessionId
      && processKey(record) === key && Date.parse(record.written_at) > Date.parse(own.written_at));
    // A pid that another process took since the record was written names another host: the record is written again for this one.
    const sameHost = own.pid === pid && (own.pid_start ?? '') === (startIdentityOf(pid) ?? '');
    if (sameHost && own.cwd === dir && !newerSibling) return false;
  }
  writeSessionRecord(path, { sessionId, cwd: dir, pid, refs: own?.refs ?? [], notified: own?.notified ?? [] });
  removeStaleRecords();
  return true;
}

/**
 * True when a session record other than `sessionId` names the host process that `pid` is now. The start identity is read only
 * when a record has the same pid, so a prompt without a number costs no process check unless a sibling exists.
 */
function hasSiblingOfProcess(records, sessionId, pid) {
  const others = records.filter((record) => record.session_id !== null && record.session_id !== sessionId && record.pid === pid);
  if (others.length === 0) return false;
  const pidStart = startIdentityOf(pid) ?? '';
  return others.some((record) => (record.pid_start ?? '') === pidStart);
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
  const written_at = new Date().toISOString();
  writeRecord(path, { session_id: null, cwd: resolve(cwd), pid: null, pid_start: null, written_at, refs, notified: [] });
  removeStaleRecords();
  return refs.find((item) => refKey(item) === refKey(stored));
}

/**
 * The numbers that the teleported worktree holding `directory` names, for the session that works in it: the record of the checkout
 * root above `directory`. Each is { number, repo, intent: 'work', source: 'teleport' }; none outside a checkout or without a record.
 */
export function worktreeRefsOf(directory) {
  const root = checkoutRootOf(directory);
  if (root === null) return [];
  const record = readRecord(worktreeFile(root));
  if (record === null || record.session_id !== null) return [];
  return record.refs.map((ref) => ({ number: ref.number, repo: ref.repo, intent: 'work', source: 'teleport' }));
}

/**
 * The live refs that match `number` and `repo` (both optional), newest first. Each item is
 * { sessionId, cwd, number, repo, intent, source, at }; sessionId is null for a teleported worktree.
 * Dead records and unreadable files are skipped.
 */
export function findWorkRefs({ number, repo } = {}) {
  const wantNumber = number === undefined ? null : Number(number);
  const wantRepo = repo === undefined ? null : String(repo).toLowerCase();
  const records = readAllRecords();
  const current = currentRecords(records);
  const found = [];
  for (const record of records) {
    if (!current.has(record)) continue;
    // Filter by number and repository first: a liveness check can start a process, so it runs only for a record that matches.
    const refs = record.refs.filter((ref) => (wantNumber === null || ref.number === wantNumber) && (wantRepo === null || ref.repo === wantRepo));
    if (refs.length === 0 || !isLive(record)) continue;
    for (const ref of refs) {
      found.push({ sessionId: record.session_id, cwd: record.cwd, number: ref.number, repo: ref.repo, intent: ref.intent, source: ref.source, at: ref.at });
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
  const records = readAllRecords();
  const current = currentRecords(records);
  const others = records.filter((record) => record.session_id !== null && record.session_id !== sessionId && current.has(record));
  const conflicts = [];
  for (const ref of refs) {
    if (!isStoredRef(ref)) continue;
    for (const record of others) {
      // Match first; a liveness check runs only for a record that holds the number, as in findWorkRefs.
      const matches = record.refs.filter((theirs) => theirs.number === ref.number && theirs.repo === ref.repo
        && (ref.intent === 'work' || theirs.intent === 'work'));
      if (matches.length === 0 || !isLive(record)) continue;
      for (const theirs of matches) {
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
