/**
 * Remember-request signs: a one-time mark that the user asked to remember something in a session of a project. The prompt
 * decides whether the mark is made, and its text is never stored. A mark holds the project storage key, the session identifier
 * and the time it was made. Clones with one identifier have different storage keys, so a mark never crosses between them. The
 * next save in the same session consumes it, and it expires after SIGN_LIFETIME_MS. Without a session there is no mark, so the
 * save waits for an explicit approval. The file is in the global OMC state, is written under a file lock and atomically with
 * mode 0600, and is never overwritten when it cannot be read.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { projectStorageKey, registerProject, resolveProject } from './projects.js';

interface UserRequest {
  /** Storage key of the project, see projectStorageKey. */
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
// The first line of a prompt is the marker `omc: remember`, or starts with a remember word of en, pl, de, es, tr, ar, ja or zh.
// Anything else, including a remember word later in the text, makes no mark: the entry then waits for an explicit approval.
// Spaced languages end a word at a letter boundary. Japanese and Chinese have no spaces, so their forms are listed: a Chinese
// form is not a request when the past, question or modifier particle follows; a Japanese form may not be followed by kana or kanji.
const MARKER_LINE = /^omc:\s*remember(?!\p{L})/iu;
const REMEMBER_START =
  /^(?:remember|zapamiętaj|zapamietaj|pamiętaj|pamietaj|merk dir|merke dir|merken sie sich|recuerda|recuerde|acuérdate|hatırla|hatirla|hatırlayın|hatirlayin|تذكر|تذكري|تذكروا)(?!\p{L})|^(?:请|帮我)?记住(?![了过的吗么呢])|^(?:覚えておいてください|覚えておいてね|覚えておいて|覚えてください|覚えてね|覚えてて|覚えといて|覚えて)(?![\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}])/iu;
// Arabic vowel marks and tatweel do not change a word, so they are removed before matching. A question ends with a question mark.
const ARABIC_MARKS = /[\u0640\u064B-\u065F\u0670]/g;
const QUESTION_END = /[?？؟]$/u;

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

function isRememberRequest(prompt: string): boolean {
  const firstLine = (prompt.split(/\r?\n/, 1)[0] ?? '').normalize('NFC').replace(ARABIC_MARKS, '').trim();
  if (MARKER_LINE.test(firstLine)) return true;
  return !QUESTION_END.test(firstLine) && REMEMBER_START.test(firstLine);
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

/**
 * Makes the mark for the project of the directory and session when the prompt asks to remember. Returns false, and writes
 * nothing, when there is no valid session or the prompt is not such a request. Replaces an earlier mark of the same session.
 * Registers the project without consent when it is new. The prompt text is not stored.
 */
export function recordUserRequest(root: string, sessionId: string | undefined, prompt: string): boolean {
  if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) return false;
  if (!isRememberRequest(prompt)) return false;
  const storageKey = projectStorageKey(registerProject(root));
  return mutateStore((store) => {
    const now = Date.now();
    store.requests = store.requests.filter(
      (request) => isLive(request, now) && (request.storageKey !== storageKey || request.sessionId !== sessionId),
    );
    store.requests.push({ storageKey, sessionId, createdAt: new Date(now).toISOString() });
    return true;
  });
}

/**
 * Consumes the mark of the project of the directory and session. Returns true at most once per mark, and only while the mark
 * has not expired. Expired marks are removed. Returns false without a valid session or for an unregistered project.
 */
export function consumeUserRequest(root: string, sessionId: string | undefined): boolean {
  if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) return false;
  const project = resolveProject(root);
  if (project === null) return false;
  const storageKey = projectStorageKey(project);
  return mutateStore((store) => {
    const now = Date.now();
    const found = store.requests.find((request) => request.storageKey === storageKey && request.sessionId === sessionId);
    store.requests = store.requests.filter((request) => isLive(request, now) && request !== found);
    return found !== undefined && isLive(found, now);
  });
}
