import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type FSWatcher, mkdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { sanitizeReplyInput, sendReplyInjectionSteps } from '../../notifications/reply-listener.js';
import { type AiComment, buildAiCommentPrompt, detectAiComments } from './detect.js';

const MAX_FILE_BYTES = 1024 * 1024;
const IGNORED_DIRS = new Set(['.git', 'node_modules']);

/** One batch for a sink: the prompt and the first comment that triggered it. */
export interface AiCommentDelivery {
  prompt: string;
  trigger: AiComment;
}

export interface AiCommentWatchOptions {
  /** Repository root that is watched recursively. */
  root: string;
  /** Omc state root; `<omcRoot>/state/watch/sent.json` records delivered comments. */
  omcRoot: string;
  /** Delivers one batch to the session. Returns false when the delivery failed. */
  deliver: (delivery: AiCommentDelivery) => boolean;
  /** Quiet time before changed files are read. Default 300 ms. */
  debounceMs?: number;
}

export interface AiCommentWatchHandle {
  close(): void;
}

/**
 * Watches the repository and sends each new `AI!` and `AI?` comment once.
 * Notes in the same file travel with it as context. A comment is recorded as
 * sent only after `deliver` succeeds.
 */
export function startAiCommentWatch(options: AiCommentWatchOptions): AiCommentWatchHandle {
  const { root, deliver } = options;
  const debounceMs = options.debounceMs ?? 300;
  const omcRel = relative(root, options.omcRoot);
  const statePath = join(options.omcRoot, 'state', 'watch', 'sent.json');
  const sent = loadSent(statePath);
  const changed = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  const flush = () => {
    timer = undefined;
    const files = [...changed];
    changed.clear();
    for (const file of files) {
      processFile(root, omcRel, file, sent, deliver, statePath);
    }
  };

  const watcher: FSWatcher = watch(root, { recursive: true }, (_event, name) => {
    if (!name) return;
    changed.add(name.toString());
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  });

  return {
    close() {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}

/** Sends one prompt to a tmux pane as typed text followed by Enter. */
export function deliverToTmuxPane(paneId: string, prompt: string): boolean {
  return sendReplyInjectionSteps(paneId, [
    { kind: 'literal', value: sanitizeReplyInput(prompt) },
    { kind: 'key', value: 'Enter' },
  ]);
}

function processFile(
  root: string,
  omcRel: string,
  rel: string,
  sent: Set<string>,
  deliver: (delivery: AiCommentDelivery) => boolean,
  statePath: string,
): void {
  if (rel.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment))) return;
  if (isUnder(rel, omcRel)) return;

  let size: number;
  let isFile: boolean;
  try {
    const stats = statSync(join(root, rel));
    size = stats.size;
    isFile = stats.isFile();
  } catch {
    return; // deleted before it was read
  }
  if (!isFile || size > MAX_FILE_BYTES) return;
  if (isGitIgnored(root, rel)) return;

  const bytes = readFileSync(join(root, rel));
  if (bytes.includes(0)) return; // binary file
  const content = bytes.toString('utf8');

  const comments = detectAiComments(rel, content);
  const fresh = comments.filter((comment) => comment.kind !== 'note' && !sent.has(keyOf(comment)));
  if (fresh.length === 0) return;

  const prompt = buildAiCommentPrompt([{ file: rel, content, comments }]);
  if (!deliver({ prompt, trigger: fresh[0] })) return;
  for (const comment of fresh) sent.add(keyOf(comment));
  saveSent(statePath, sent);
}

function isUnder(rel: string, dir: string): boolean {
  if (!dir || dir.startsWith('..') || isAbsolute(dir)) return false;
  return rel === dir || rel.startsWith(dir + sep);
}

function isGitIgnored(root: string, rel: string): boolean {
  const result = spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, stdio: 'ignore' });
  return result.status === 0;
}

function keyOf(comment: AiComment): string {
  return createHash('sha256')
    .update(`${comment.file}\n${comment.line}\n${comment.text}`)
    .digest('hex')
    .slice(0, 16);
}

function loadSent(statePath: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'));
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveSent(statePath: string, sent: Set<string>): void {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  writeFileSync(statePath, JSON.stringify([...sent]), { mode: 0o600 });
}
