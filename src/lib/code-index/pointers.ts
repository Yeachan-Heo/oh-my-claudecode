/**
 * Index pointers for a task prompt: up to three definitions that the request most likely means, as one block of text for
 * the model to read. The rules follow the issue-code-pointers guide of loom (Apache-2.0): the request is the text of the
 * prompt without its task wrapper and without sentences about the way of working; secrets are redacted; a prompt that
 * asks for no action, a low-confidence match and a close second candidate give no block. The block only points at
 * definitions; it never tells the model to edit anything. Off unless OMC_CODE_POINTERS=1 (prompt hook) or
 * OMC_CODE_POINTERS_AGENTS=1 (subagent prompts).
 */

import { lexicalSearch, type CodeItem } from './graph.js';
import { openCodeIndex, refreshCodeIndex } from './refresh.js';
import { isTestPath } from './test-paths.js';
import { getWorktreeRoot } from '../worktree-paths.js';

export const POINTER_HEADER =
  'Index pointers for this prompt, candidates: Read a line range to check one, search if none fits:';
/** Time limit of one pointer block, in milliseconds. Past it, the prompt goes on without a block. */
export const POINTER_DEADLINE_MS = 2500;
/**
 * Most names of the repository that a pointer block lists. A larger repository gets no block: its listing and stat-s run
 * synchronously, so a limit on the deadline alone would not bound the hook.
 */
export const POINTER_MAX_FILES = 20_000;
const REQUEST_MAX_CHARS = 2000;
const MAX_POINTERS = 3;
const CANDIDATE_LIMIT = 5;
/** A request that names no action (fix, add, change, ...) is a question or a thank-you: no pointers. */
const ACTION_WORD = /\b(fix|add|change|implement|refactor|update|remove|rename|write|create|build|debug|support|move|split|replace|optimi[sz]e|handle|make|improve|migrate|delete|extend|wire|port)\b/i;
const WORKING_STYLE_SENTENCE =
  /^(always|never|please\s+(keep|be|use|write|reply|answer|respond|format)|keep\s|be\s+(concise|brief)|use\s+(english|polish|markdown|tabs|spaces)|reply\s|answer\s|respond\s|format\s|do\s+not\s+(add|use)\s+(emoji|comments))/i;
const SECRET = /\b(?:xai-|sk-|ghp_|gho_|ghu_|ghs_|glpat-|xox[abprs]-|AKIA|AIza)[-_A-Za-z0-9]{8,}/g;

export function codePointersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_CODE_POINTERS === '1';
}

export function codePointersAgentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_CODE_POINTERS_AGENTS === '1';
}

/** The request in the prompt: wrappers and working-style sentences removed, secrets redacted, cut to 2000 characters. */
export function promptQuery(prompt: string): string {
  const unwrapped = prompt.replace(/<\/?(task|issue)\b[^>]*>/gi, ' ');
  const kept = unwrapped
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '' && !WORKING_STYLE_SENTENCE.test(sentence));
  return kept.join(' ').replace(SECRET, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, REQUEST_MAX_CHARS);
}

/**
 * The pointer block for a prompt, or '' when there is none. Refreshes the index first, so it may parse changed files.
 * Throws when the project is not a git repository; pointerBlockWithin turns that into no block.
 */
export async function pointerBlock(
  root: string,
  prompt: string,
  maxFiles: number = POINTER_MAX_FILES,
  signal?: AbortSignal,
): Promise<string> {
  const query = promptQuery(prompt);
  if (query === '' || !ACTION_WORD.test(query)) return '';
  // The index belongs to the worktree: a prompt from a subdirectory uses the index of the worktree root.
  const repository = getWorktreeRoot(root);
  if (repository === null) throw new Error(`Not a git repository: ${root}`);
  await refreshCodeIndex(repository, maxFiles, signal);
  if (signal?.aborted) return '';
  const db = openCodeIndex(repository);
  try {
    const wantsTests = /\btests?\b|\bspecs?\b/i.test(query);
    const wantsDocs = /\bdocs?\b|\bdocumentation\b|\breadme\b/i.test(query);
    const candidates = lexicalSearch(db, query, { limit: 50, defsOnly: true }).filter(
      (item) =>
        item.epistemic === 'name-match' &&
        (wantsTests || !isTestPath(item.path)) &&
        (wantsDocs || !item.path.endsWith('.md')),
    );
    const top = candidates.slice(0, CANDIDATE_LIMIT);
    if (top.length === 0) return '';
    if (top.length >= 2 && top[0].score - top[1].score < 1) return '';
    return [POINTER_HEADER, ...top.slice(0, MAX_POINTERS).map(pointerLine)].join('\n');
  } finally {
    db.close();
  }
}

function pointerLine(item: CodeItem): string {
  return `- ${item.path}:${item.line}-${item.endLine} ${item.name ?? ''}`.trimEnd();
}

/**
 * pointerBlock with a time limit. Any failure, or a block that is not ready within deadlineMs, gives ''. The elapsed time is
 * checked as well as the timer: a refresh that only uses synchronous work (git ls-files, the database) never yields to the
 * timer, so it would otherwise finish first and be used after the deadline. At the limit the work is aborted: no further
 * parse batch starts and a batch running in a worker is terminated. Batches already stored stay in the index.
 */
export async function pointerBlockWithin(
  root: string,
  prompt: string,
  deadlineMs: number = POINTER_DEADLINE_MS,
  maxFiles: number = POINTER_MAX_FILES,
): Promise<string> {
  const started = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('');
    }, deadlineMs);
  });
  try {
    const block = await Promise.race([pointerBlock(root, prompt, maxFiles, controller.signal), deadline]);
    return Date.now() - started >= deadlineMs ? '' : block;
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
