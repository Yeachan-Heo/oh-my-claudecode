import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type Dirent, type FSWatcher, existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { sanitizeReplyInput, sendReplyInjectionSteps } from '../../notifications/reply-listener.js';
import { type AiComment, buildAiCommentPrompt, detectAiComments } from './detect.js';

const MAX_FILE_BYTES = 1024 * 1024;
const IGNORED_DIRS = new Set(['.git', 'node_modules']);

/** The keys of the comments delivered so far, by file. */
type Delivered = Map<string, Set<string>>;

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
  /** Called once when the watch cannot cover the repository (out of watches or descriptors) and has stopped. */
  onFatal?: () => void;
}

export interface AiCommentWatchHandle {
  close(): void;
}

/**
 * Watches the repository and sends each new `AI!` and `AI?` comment once. A comment that is still in its
 * file is not sent again when its line moves. A comment that has left its file is forgotten, so the same
 * comment written again is sent again. Notes in the same file travel with it as context. A comment is
 * recorded as sent only after `deliver` succeeds.
 */
export function startAiCommentWatch(options: AiCommentWatchOptions): AiCommentWatchHandle {
  const { root, deliver } = options;
  const debounceMs = options.debounceMs ?? 300;
  const omcRel = relative(root, options.omcRoot);
  const statePath = join(options.omcRoot, 'state', 'watch', 'sent.json');
  const delivered = loadDelivered(statePath);
  const changed = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  // One watch per directory, keyed by its absolute path. A recursive watch would also cover node_modules and .git.
  const watchers = new Map<string, FSWatcher>();
  let stopped = false;

  const flush = () => {
    timer = undefined;
    const files = [...changed];
    changed.clear();
    for (const file of files) {
      try {
        processFile(root, omcRel, file, delivered, deliver, statePath);
      } catch (error) {
        // A file that cannot be read now must not end the watch.
        console.error(`omc watch comments: ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  const closeAll = () => {
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  };
  // Out of inotify watches or descriptors: some directories are no longer watched, so AI comments there would be missed without a sign.
  // The watch stops instead of running on with partial coverage.
  const stopForLimit = () => {
    if (stopped) return;
    stopped = true;
    console.error('omc watch comments: the watch stops, because it cannot cover every directory of the repository (raise fs.inotify.max_user_watches)');
    if (timer) clearTimeout(timer);
    closeAll();
    options.onFatal?.();
  };
  const isLimit = (error: NodeJS.ErrnoException) => error.code === 'ENOSPC' || error.code === 'EMFILE';
  const skipped = (abs: string) => IGNORED_DIRS.has(basename(abs));

  // A directory found after the start (`discovered`) was filled after the start too: its files are changed, and a watch that is still
  // registered for it (its removal and creation came before the event was read) is replaced.
  const watchDir = (dir: string, rel: string, discovered: boolean): void => {
    if (stopped) return;
    const previous = watchers.get(dir);
    if (previous !== undefined) {
      if (!discovered) return;
      previous.close();
      watchers.delete(dir);
    }
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, (_event, name) => {
        if (!name || stopped) return;
        const childRel = rel === '' ? name.toString() : join(rel, name.toString());
        changed.add(childRel);
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, debounceMs);
        const child = join(dir, name.toString());
        if (!existsSync(child)) {
          // A removed directory: its watch is released.
          for (const [path, old] of watchers) {
            if (path === child || path.startsWith(child + sep)) {
              old.close();
              watchers.delete(path);
            }
          }
          return;
        }
        if (skipped(child) || !isDirectory(child)) return;
        watchDir(child, childRel, true);
      });
    } catch (error) {
      // A directory that cannot be watched (no read permission, or removed after it was listed) is skipped; a limit stops the watch.
      if (isLimit(error as NodeJS.ErrnoException)) stopForLimit();
      else console.error(`omc watch comments: ${dir}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    watcher.on('error', (error: NodeJS.ErrnoException) => {
      console.error(`omc watch comments: ${error.message}`);
      if (isLimit(error)) stopForLimit();
    });
    watchers.set(dir, watcher);
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // A directory that cannot be listed (removed or not readable) has no children to watch here.
    }
    for (const entry of entries) {
      const child = join(dir, entry.name);
      const childRel = rel === '' ? entry.name : join(rel, entry.name);
      if (entry.isDirectory()) {
        if (!skipped(child)) watchDir(child, childRel, discovered);
      } else if (discovered) {
        changed.add(childRel);
      }
    }
    if (discovered && changed.size > 0) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, debounceMs);
    }
  };
  watchDir(root, '', false);

  return {
    close() {
      if (timer) clearTimeout(timer);
      closeAll();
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
  delivered: Delivered,
  deliver: (delivery: AiCommentDelivery) => boolean,
  statePath: string,
): void {
  if (rel.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment))) return;
  if (isUnder(rel, omcRel)) return;

  const content = readWatchedFile(root, rel);
  if (content === null) {
    // Deleted, ignored, binary or too large: it holds no comment to send, so its record is dropped.
    if (delivered.delete(rel)) saveDelivered(statePath, delivered);
    return;
  }

  const comments = detectAiComments(rel, content);
  const actions = keyComments(rel, comments).filter(({ comment }) => comment.kind !== 'note');
  const present = new Set(actions.map(({ key }) => key));
  const known = delivered.get(rel) ?? new Set<string>();
  let recordChanged = false;
  for (const key of known) {
    if (!present.has(key)) {
      known.delete(key);
      recordChanged = true;
    }
  }

  const fresh = actions.filter(({ key }) => !known.has(key));
  if (fresh.length > 0) {
    const prompt = buildAiCommentPrompt([{ file: rel, content, comments }]);
    let sent = false;
    let reason = '';
    try {
      sent = deliver({ prompt, trigger: fresh[0].comment });
    } catch (error) {
      reason = `: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (sent) {
      for (const { key, comment } of fresh) {
        known.add(key);
        // What was typed or sent into the session is shown here, so a comment from a file the user did not edit is visible.
        console.log(`omc watch comments: sent ${rel}:${comment.line}: ${comment.text}`);
      }
      recordChanged = true;
    } else {
      // The comments stay unrecorded, so the next change of the file delivers them again.
      console.error(`omc watch comments: delivery of ${rel} failed${reason}; it is retried on the next change of the file`);
    }
  }

  if (known.size > 0) delivered.set(rel, known);
  else delivered.delete(rel);
  if (recordChanged) saveDelivered(statePath, delivered);
}

/** The text of a file to read for comments, or null when it holds none: missing, ignored, binary or too large. */
function readWatchedFile(root: string, rel: string): string | null {
  let size: number;
  let isFile: boolean;
  try {
    const stats = statSync(join(root, rel));
    size = stats.size;
    isFile = stats.isFile();
  } catch {
    return null; // deleted before it was read
  }
  if (!isFile || size > MAX_FILE_BYTES) return null;
  if (isGitIgnored(root, rel)) return null;

  const bytes = readFileSync(join(root, rel));
  if (bytes.includes(0)) return null; // binary file
  return bytes.toString('utf8');
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false; // removed before it was read
  }
}

function isUnder(rel: string, dir: string): boolean {
  if (!dir || dir.startsWith('..') || isAbsolute(dir)) return false;
  return rel === dir || rel.startsWith(dir + sep);
}

function isGitIgnored(root: string, rel: string): boolean {
  const result = spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, stdio: 'ignore', windowsHide: true });
  return result.status === 0;
}

/**
 * Each comment with its key. The key is the file, the text and the occurrence of that text in the file,
 * not the line, so a comment keeps its key when lines move above it.
 */
function keyComments(file: string, comments: readonly AiComment[]): Array<{ key: string; comment: AiComment }> {
  const occurrences = new Map<string, number>();
  return comments.map((comment) => {
    const occurrence = occurrences.get(comment.text) ?? 0;
    occurrences.set(comment.text, occurrence + 1);
    const key = createHash('sha256').update(`${file}\n${comment.text}\n${occurrence}`).digest('hex').slice(0, 16);
    return { key, comment };
  });
}

function loadDelivered(statePath: string): Delivered {
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return new Map();
    return new Map(
      Object.entries(parsed).map(([file, keys]): [string, Set<string>] => [
        file,
        new Set(Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []),
      ]),
    );
  } catch {
    return new Map();
  }
}

function saveDelivered(statePath: string, delivered: Delivered): void {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const record = Object.fromEntries([...delivered].map(([file, keys]): [string, string[]] => [file, [...keys]]));
  writeFileSync(statePath, JSON.stringify(record), { mode: 0o600 });
}
