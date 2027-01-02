/**
 * Remember-request signs: a one-time mark that the user asked to remember something in a session. The prompt
 * decides whether the mark is made or ended, and its text is never stored. A mark is keyed by the storage key of a project, or by
 * GLOBAL_STORAGE_KEY for the library of a directory in no project, and holds the session identifier
 * and the time it was made. Clones with one identifier have different storage keys, so a mark never crosses between them. The
 * next save in the same session consumes it, and it expires after SIGN_LIFETIME_MS. Without a session there is no mark, so the
 * save waits for an explicit approval. The file is in the global OMC state, is written under a file lock and atomically with
 * mode 0600, and is never overwritten when it cannot be read.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { GLOBAL_STORAGE_KEY } from './approvals.js';
import { projectStorageKey, registerProject, resolveProject } from './projects.js';

interface UserRequest {
  /** Storage key of the project, see projectStorageKey, or GLOBAL_STORAGE_KEY for the library. */
  storageKey: string;
  sessionId: string;
  /** ISO time the mark was made. */
  createdAt: string;
}

interface UserRequestStore {
  schemaVersion: 1;
  requests: UserRequest[];
}

/** Thrown when the store is damaged. The store is left unchanged and no mark is granted. */
export class UserRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserRequestError';
  }
}

const SIGN_LIFETIME_MS = 30 * 60 * 1000;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
// The first line of a prompt is the marker `omc: remember`, or a remember request of en, pl, de, es, tr, ar, ja or zh. Any other
// prompt makes no mark and ends the mark of its session: a mark holds only for the turn of its request. A question mark followed
// by a space, another mark, the end of the line or a Han character makes the first line a question, not a request, and so does a
// closing quote or bracket that ends the line; a full-width question mark always does. A colon or a comma right after the remember word
// makes a request whatever the marks.
// Spaced languages end a word at a letter boundary. Japanese and Chinese have no spaces, so their forms are listed: a Chinese
// form is a request only before a referent (这, 那, 它, 一下, 吧, 以后, 我们), a colon or comma, or the end of the line; a Japanese
// form may not be followed by kana or kanji. Turkish and Japanese put the verb last, so their forms also count at the end of the
// first line, after final punctuation.
const MARKER_LINE = /^omc:\s*remember(?!\p{L})/iu;
// A polite word of eight languages may come before the remember word, with spaces or punctuation between.
const POLITE = String.raw`(?:(?:please|proszę|bitte|por favor|lütfen|من فضلك|请|帮我|お願い(?:します)?)[\s,，、]*)?`;
// English "remember" is a request only before this, that, it and similar words, before a colon or a comma, or at the end of the
// line: "remember me" and "remember-me" are not.
const EN_REMEMBER = String.raw`remember(?=\s+(?:this|that|these|those|it|the|to|about|we|i|our|my|all|always|never|for)(?!\p{L})|\s*[:,]|$)`;
const SPACED_REMEMBER = String.raw`(?:zapamiętaj|zapamietaj|pamiętaj|pamietaj|merk dir|merke dir|merken sie sich|recuerda|recuerde|acuérdate|hatırla|hatirla|hatırlayın|hatirlayin|تذكر|تذكري|تذكروا)(?!\p{L})`;
const ZH_REMEMBER = String.raw`记住(?=[:：,，、]|这|那|它|一下|吧|以后|我们|$)(?!.*[了吗么呢]$)`;
const JA_FORMS = String.raw`覚えておいてください|覚えておいてね|覚えておいて|覚えてください|覚えてね|覚えてて|覚えといて|覚えて`;
const REMEMBER_START = new RegExp(
  String.raw`^${POLITE}(?:${EN_REMEMBER}|${SPACED_REMEMBER}|${ZH_REMEMBER}|(?:${JA_FORMS})(?![\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]))`,
  'iu',
);
const REMEMBER_END = new RegExp(String.raw`(?:^|\s)(?:hatırla|hatirla|hatırlayın|hatirlayin)$|(?:${JA_FORMS})$`, 'iu');
// A remember word followed by a report that something does not work is a complaint, not a request: "Remember my password checkbox is
// broken". A colon or a comma after the word makes a request, so "Remember: the export is broken" stays one.
const FAULT_EN = String.raw`\b(?:(?:is|are)\s+(?:broken|not\s+working)|(?:does|do|did)\s+not\s+(?:work|save|persist)|(?:doesn['’]t|don['’]t|didn['’]t|isn['’]t|aren['’]t)\s+(?:work|working|save|persist)|stopped\s+working)\b`;
const FAULT_OTHER = String.raw`nie\s+(?:działa|dziala|działają|dzialaja|działał|dzialal|zapisuje)|zepsut\p{L}*|funktioniert\s+nicht|geht\s+nicht|ist\s+kaputt|sind\s+kaputt|speichert\s+nicht|no\s+(?:funciona|sirve|guarda)|est[áa]\s+(?:roto|rota)|çalışmıyor|calismiyor|çalışmadı|calismadi|bozuk|bozuldu|kaydetmiyor|لا\s+(?:يعمل|تعمل|يحفظ|تحفظ)|مكسور|معطل|壊れて|動かない|動きません|うまくいかない|保存されない|保存できない|坏了|失效|不能用|不工作|没用|有问题|不起作用`;
const FAULT = new RegExp(String.raw`(?:${FAULT_EN}|${FAULT_OTHER})`, 'iu');
// A word that introduces the content of a request, after the remember word: "Remember that we don't save secrets in logs" is a
// request, and so is "记住以后不能用npm". 这, 那 and 它 are not listed: they name a referent, and "记住这个按钮失效" is a complaint.
const CONTENT_INTRODUCER = new RegExp(String.raw`^\s*(?:(?:that|to|że|dass|que|ki|أن)(?!\p{L})|以后|我们)`, 'iu');
// Final punctuation does not change a word, so it is removed before REMEMBER_END is matched.
const FINAL_PUNCTUATION = /[\s.!。．！…]+$/;
// Arabic vowel marks and tatweel do not change a word, so they are removed before matching.
const ARABIC_MARKS = /\u0640|[\u064B-\u065F\u0670]/g;
// A question mark inside a word, as in a URL (?limit=10) or user?.name, does not make a question. A question mark followed by a closing
// quote or bracket makes a question only when that closer ends the line: "Delete?" or (?) inside a line does not.
const QUESTION_MARK = /[?؟](?=[\s?!]|$|\p{Script=Han})|[?؟](?=["'”’»)\]]+$)|？/u;

const requestSchema = z.object({
  storageKey: z.string().min(1),
  sessionId: z.string().regex(SESSION_ID_PATTERN),
  createdAt: z.string().min(1),
});

const storeSchema = z.object({ schemaVersion: z.literal(1), requests: z.array(requestSchema) });

const STORE_FILE = 'user-requests.json';
const STORE_LOCK_TIMEOUT_MS = 5000;

export function userRequestStorePath(): string {
  return getGlobalOmcStatePath('memory', STORE_FILE);
}

// The text after a remember word is a fault report, not a request, unless it starts with a word that introduces the content.
function reportsFault(tail: string): boolean {
  return !CONTENT_INTRODUCER.test(tail) && FAULT.test(tail);
}

export function isRememberRequest(prompt: string): boolean {
  const firstLine = (prompt.split(/\r?\n/, 1)[0] ?? '').normalize('NFC').replace(ARABIC_MARKS, '').trim();
  if (MARKER_LINE.test(firstLine)) return true;
  const start = REMEMBER_START.exec(firstLine);
  // A colon or a comma right after the remember word makes a request, even when the line also has a question mark:
  // "Remember: is it broken?"
  if (start !== null && /^[:：,，、]/.test(firstLine.slice(start[0].length))) return true;
  if (QUESTION_MARK.test(firstLine)) return false;
  if (start !== null && !reportsFault(firstLine.slice(start[0].length))) return true;
  return REMEMBER_END.test(firstLine.replace(FINAL_PUNCTUATION, ''));
}

function readStore(): UserRequestStore {
  const path = userRequestStorePath();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, requests: [] };
    throw new UserRequestError(`user request store cannot be read: ${path}`);
  }
  const damaged = new UserRequestError(`user request store is damaged; it is left unchanged and grants no mark: ${path}`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw damaged;
  }
  const parsed = storeSchema.safeParse(json);
  if (!parsed.success) throw damaged;
  return parsed.data;
}

// Runs mutate on the store under the file lock and writes the store back. A throw from mutate writes nothing.
function mutateStore<T>(mutate: (store: UserRequestStore) => T): T {
  const path = userRequestStorePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLockSync(
    lockPathFor(path),
    () => {
      const store = readStore();
      const result = mutate(store);
      atomicWriteJsonSync(path, store, undefined, undefined, true);
      return result;
    },
    { timeoutMs: STORE_LOCK_TIMEOUT_MS },
  );
}

function isLive(request: UserRequest, now: number): boolean {
  const age = now - Date.parse(request.createdAt);
  return age >= 0 && age < SIGN_LIFETIME_MS;
}

// Removes the mark of the storage key and session from the store, and the expired marks.
function dropMark(store: UserRequestStore, storageKey: string, sessionId: string, now: number): void {
  store.requests = store.requests.filter(
    (request) => isLive(request, now) && (request.storageKey !== storageKey || request.sessionId !== sessionId),
  );
}

/**
 * Makes the mark for the project of the directory and session when the prompt asks to remember. A prompt that is not such a
 * request ends the mark of that session and project, and returns false. Returns false, and writes nothing, when there is no
 * valid session. Replaces an earlier mark of the same session. Registers the project without consent when it is new. The prompt
 * text is not stored.
 */
export function recordUserRequest(root: string, sessionId: string | undefined, prompt: string): boolean {
  if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) return false;
  if (!isRememberRequest(prompt)) {
    endMark(root, sessionId);
    return false;
  }
  return recordUnder(projectStorageKey(registerProject(root)), sessionId);
}

/**
 * Makes the library mark of a directory in no project (the home directory, a filesystem root or a folder outside git) when the prompt
 * asks to remember. Its key is GLOBAL_STORAGE_KEY: a save from a directory in no project consumes it, to the library or to the folder's
 * own memory, and a save in a project does not. A prompt that is not such a request ends the library mark of its session and returns
 * false. Returns false, and writes nothing, when there is no valid session.
 */
export function recordLibraryRequest(sessionId: string | undefined, prompt: string): boolean {
  if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) return false;
  if (!isRememberRequest(prompt)) {
    endUnder(GLOBAL_STORAGE_KEY, sessionId);
    return false;
  }
  return recordUnder(GLOBAL_STORAGE_KEY, sessionId);
}

// Makes the mark under the storage key and session, replacing an earlier mark of the same key and session.
function recordUnder(storageKey: string, sessionId: string): boolean {
  return mutateStore((store) => {
    const now = Date.now();
    dropMark(store, storageKey, sessionId, now);
    store.requests.push({ storageKey, sessionId, createdAt: new Date(now).toISOString() });
    return true;
  });
}

// Ends the mark under the storage key and session. Without a store there is no mark, so none is written.
function endUnder(storageKey: string, sessionId: string): void {
  if (!existsSync(userRequestStorePath())) return;
  mutateStore((store) => dropMark(store, storageKey, sessionId, Date.now()));
}

// Ends the mark of the project of the directory and session. An unregistered project has no mark, so the store is not written.
function endMark(root: string, sessionId: string): void {
  const project = resolveProject(root);
  if (project === null) return;
  endUnder(projectStorageKey(project), sessionId);
}

/**
 * Consumes the mark of the project of the directory and session. Returns true at most once per mark, and only while the mark
 * has not expired. Expired marks are removed. Returns false without a valid session or for an unregistered project.
 */
export function consumeUserRequest(root: string, sessionId: string | undefined): boolean {
  if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) return false;
  const project = resolveProject(root);
  if (project === null) return false;
  return consumeUnder(projectStorageKey(project), sessionId);
}

/**
 * Consumes the library mark of the session, the one recordLibraryRequest made. Returns true at most once per mark, and only while the
 * mark has not expired. Returns false without a valid session.
 */
export function consumeLibraryRequest(sessionId: string | undefined): boolean {
  if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) return false;
  return consumeUnder(GLOBAL_STORAGE_KEY, sessionId);
}

// Consumes the mark under the storage key and session. Expired marks are removed.
function consumeUnder(storageKey: string, sessionId: string): boolean {
  return mutateStore((store) => {
    const now = Date.now();
    const found = store.requests.find((request) => request.storageKey === storageKey && request.sessionId === sessionId);
    store.requests = store.requests.filter((request) => isLive(request, now) && request !== found);
    return found !== undefined && isLive(found, now);
  });
}
