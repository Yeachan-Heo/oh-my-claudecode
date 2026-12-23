import { type SpawnSyncOptions, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type Dirent, type FSWatcher, type Stats, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, watch, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { tmuxSpawn } from '../../cli/tmux-utils.js';
import { sanitizeReplyInput, sendReplyInjectionSteps } from '../../notifications/reply-listener.js';
import { loadAdvisorInput } from '../webchat/advisor-input.js';
import { type AiComment, buildAiCommentPrompt, detectAiComments, stripControl } from './detect.js';

const MAX_FILE_BYTES = 1024 * 1024;
/** The longest prompt sent to a session. A group of comments is split into batches that each stay within it. */
const MAX_PROMPT_CHARS = 8000;
/** A file that keeps changing is read this long after its first change, even while its quiet time never ends. */
const MAX_DEBOUNCE_WAIT_MS = 2000;
const IGNORED_DIRS = new Set(['.git', 'node_modules']);
/** Panes that run one of these are shells: text typed into them runs as commands. Lower case, without an .exe suffix. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'ash', 'pwsh', 'powershell', 'cmd', 'nu', 'xonsh', 'elvish']);
/** A directory that cannot be watched for one of these reasons is skipped, and the watch goes on. */
const SKIPPED_DIRECTORY_ERRORS = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

/** The keys of the comments delivered so far, by file. */
type Delivered = Map<string, Set<string>>;

/** `uncommitted`: the line differs from HEAD. `committed`: a commit holds the line (pulled, checked out or merged in). */
export type AiCommentOrigin = 'uncommitted' | 'committed';

/** One batch for a sink: the prompt and the first comment that triggered it. */
export interface AiCommentDelivery {
  prompt: string;
  trigger: AiComment;
  origin: AiCommentOrigin;
}

export interface AiCommentWatchOptions {
  /** Repository root that is watched. */
  root: string;
  /** Omc state root; `<omcRoot>/state/watch/sent.json` records delivered comments. */
  omcRoot: string;
  /** Delivers one batch to the session. Returns false when the delivery failed. */
  deliver: (delivery: AiCommentDelivery) => boolean;
  /** Quiet time before changed files are read. Default 300 ms. */
  debounceMs?: number;
  /** Called once when the watch cannot cover the repository (out of watches or descriptors) and has stopped. */
  onFatal?: () => void;
  /** Also send comments on lines that a commit holds. Default false: only comments on lines that differ from HEAD are sent. */
  includeCommitted?: boolean;
}

export interface AiCommentWatchHandle {
  close(): void;
}

interface FileContext {
  root: string;
  rootReal: string;
  omcRel: string;
  statePath: string;
  delivered: Delivered;
  deliver: AiCommentWatchOptions['deliver'];
  includeCommitted: boolean;
  /** Directories already logged as repositories of their own. */
  reported: Set<string>;
}

/**
 * Watches the repository and sends each new `AI!`, `AI?` and `AI` comment once. A comment that is still in its
 * file is not sent again when its line moves. A comment that has left its file is forgotten, so the same
 * comment written again is sent again. Notes in the same file travel with it as context. A comment is
 * recorded as sent only after `deliver` succeeds. A comment on a line that HEAD already holds is not sent
 * unless `includeCommitted` is set.
 */
export function startAiCommentWatch(options: AiCommentWatchOptions): AiCommentWatchHandle {
  const { root, deliver } = options;
  const debounceMs = options.debounceMs ?? 300;
  const omcRel = relative(root, options.omcRoot);
  const statePath = join(options.omcRoot, 'state', 'watch', 'sent.json');
  let rootReal = root;
  try {
    rootReal = realpathSync(root);
  } catch {
    // watchTree reports a root that cannot be watched.
  }
  // Directories already logged as repositories of their own (see reportNested).
  const reported = new Set<string>();
  const context: FileContext = {
    root,
    rootReal,
    omcRel,
    statePath,
    delivered: loadDelivered(statePath),
    deliver,
    includeCommitted: options.includeCommitted === true,
    reported,
  };
  const changed = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let firstChange: number | undefined;
  // One watch per directory, keyed by its absolute path. A recursive watch would also cover node_modules and .git.
  const watchers = new Map<string, FSWatcher>();
  // The directories git ignores, found once: their watches would cost inotify watches and deliver nothing.
  const ignored = ignoredDirectories(root);
  let stopped = false;

  const flush = () => {
    timer = undefined;
    firstChange = undefined;
    const files = [...changed];
    changed.clear();
    for (const file of files) {
      try {
        processFile(context, file);
      } catch (error) {
        // A file that cannot be read now must not end the watch.
        console.error(`omc watch comments: ${file}: ${errorMessage(error)}`);
      }
    }
  };
  // The quiet time restarts with each change, but the first change is read within MAX_DEBOUNCE_WAIT_MS even when the changes never pause.
  const schedule = () => {
    const now = Date.now();
    if (firstChange === undefined) firstChange = now;
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, Math.max(0, Math.min(debounceMs, firstChange + MAX_DEBOUNCE_WAIT_MS - now)));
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

  /** Releases the watch of dir and of the directories below it: a directory that is gone, or made again, has a watch of the old one. */
  const unwatch = (dir: string) => {
    for (const [path, watcher] of watchers) {
      if (path === dir || path.startsWith(dir + sep)) {
        watcher.close();
        watchers.delete(path);
      }
    }
  };

  const skipDirectory = (rel: string, fresh: boolean): boolean => {
    if (IGNORED_DIRS.has(basename(rel))) return true;
    if (ignored.has(rel)) return true;
    // A directory with a .git entry is a repository or a worktree of its own: git in the root does not see the files in it.
    if (existsSync(join(root, rel, '.git'))) {
      reportNested(reported, rel);
      return true;
    }
    // A directory made while the watch runs was not in the listing: git decides for it.
    return fresh && isGitIgnored(root, `${rel}/`);
  };

  const attach = (dir: string, rel: string): void => {
    const watcher = watch(dir, (_event, name) => {
      if (!name || stopped) return;
      onChild(dir, rel, name.toString());
    });
    watcher.on('error', (error: NodeJS.ErrnoException) => {
      console.error(`omc watch comments: ${error.message}`);
      if (isLimit(error)) stopForLimit();
      else unwatch(dir);
    });
    watchers.set(dir, watcher);
  };

  // Starts the watch of dir and of the directories below it. A directory that cannot be watched for a reason in
  // SKIPPED_DIRECTORY_ERRORS is skipped; any other error is thrown. A directory that an event reports (fresh) also has
  // its files read: a file written before the watch of its directory started produces no event of its own.
  const watchTree = (dir: string, rel: string, fresh: boolean): void => {
    if (!isWithinRealRoot(rootReal, dir)) return;
    try {
      attach(dir, rel);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== undefined && SKIPPED_DIRECTORY_ERRORS.has(code)) {
        console.error(`omc watch comments: ${rel || '.'} is not watched: ${errorMessage(error)}`);
        return;
      }
      throw error;
    }
    for (const entry of listDirectory(dir)) {
      const childRel = rel === '' ? entry.name : join(rel, entry.name);
      if (entry.isFile()) {
        if (fresh) {
          changed.add(childRel);
          schedule();
        }
      } else if (entry.isDirectory() && !skipDirectory(childRel, fresh)) {
        watchTree(join(dir, entry.name), childRel, fresh);
      }
    }
  };

  const onChild = (dir: string, rel: string, name: string) => {
    const childRel = rel === '' ? name : join(rel, name);
    const child = join(dir, name);
    unwatch(child);
    const entry = lstatOrNull(child);
    if (entry === null) {
      // Removed: the change clears the delivered record of a file that is gone.
      changed.add(childRel);
      schedule();
      return;
    }
    // A symbolic link is neither watched nor read: its target can lie outside the repository.
    if (entry.isSymbolicLink()) return;
    if (entry.isDirectory()) {
      if (skipDirectory(childRel, true) || !isWithinRealRoot(rootReal, child)) return;
      changed.add(childRel);
      schedule();
      try {
        watchTree(child, childRel, true);
      } catch (error) {
        if (isLimit(error as NodeJS.ErrnoException)) stopForLimit();
        else console.error(`omc watch comments: ${childRel} is not watched: ${errorMessage(error)}`);
      }
      return;
    }
    if (!entry.isFile() || !isWithinRealRoot(rootReal, child)) return;
    changed.add(childRel);
    schedule();
  };

  try {
    watchTree(root, '', false);
  } catch (error) {
    // A limit hit while the directories are walked: the watch cannot start, so it stops with the same exit code as a later limit.
    if (isLimit(error as NodeJS.ErrnoException)) stopForLimit();
    else {
      closeAll();
      throw error;
    }
  }

  return {
    close() {
      if (timer) clearTimeout(timer);
      closeAll();
    },
  };
}

/** Sends one prompt to a tmux pane as typed text followed by Enter. Refused, with a message, when the pane runs a shell or tmux does not name its command. */
export function deliverToTmuxPane(paneId: string, prompt: string): boolean {
  const command = paneCommand(paneId);
  if (command === null) {
    console.error(`omc watch comments: pane ${paneId} does not say which command it runs; nothing was typed into it.`);
    return false;
  }
  if (SHELLS.has(command)) {
    console.error(`omc watch comments: pane ${paneId} runs ${command}, a shell; nothing was typed into it. Pass --pane of the pane that runs the agent.`);
    return false;
  }
  return sendReplyInjectionSteps(paneId, [
    { kind: 'literal', value: sanitizeReplyInput(prompt) },
    { kind: 'key', value: 'Enter' },
  ]);
}

/**
 * The command a tmux pane runs (pane_current_command), lower case without a path or .exe suffix, or null when tmux does not say.
 * It asks the same tmux server the send goes to (stripTmux, as sendReplyInjectionSteps does): a TMUX variable naming another server would
 * answer for a pane the send never reaches.
 */
function paneCommand(paneId: string): string | null {
  const result = tmuxSpawn(['display-message', '-p', '-t', paneId, '#{pane_current_command}'], { stripTmux: true, timeout: 2000, windowsHide: true });
  if (result.error || result.status !== 0) return null;
  const name = String(result.stdout).trim().replace(/^-/, '').split(/[\\/]/).pop() ?? '';
  const command = name.toLowerCase().replace(/\.exe$/, '');
  return command === '' ? null : command;
}

function processFile(context: FileContext, rel: string): void {
  if (rel.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment))) return;
  if (isUnder(rel, context.omcRel)) return;
  const { root, statePath, delivered } = context;
  // A file of a repository nested in this one is not this repository's: git here does not see its lines.
  const nested = nestedRepositoryOf(root, rel);
  if (nested !== null) {
    reportNested(context.reported, nested);
    return;
  }

  const content = readWatchedFile(root, rel, context.rootReal);
  if (content === null) {
    // Deleted, binary or too large: it holds no comment to send, so its record is dropped; a directory that is gone
    // also drops the records of its descendants, so a file recreated there is delivered again.
    if (clearDelivered(delivered, rel)) saveDelivered(statePath, delivered);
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
  // git runs only for a file that holds a comment not yet sent: most files hold none.
  if (fresh.length > 0 && !isGitIgnored(root, rel)) {
    const uncommitted = uncommittedLines(root, rel);
    if (uncommitted === null) {
      // The changed lines are unknown (a git or buffer failure): fail closed instead of treating every line as uncommitted.
      console.error(`omc watch comments: the diff of ${rel} from HEAD failed; its comments are not sent`);
      if (known.size > 0) delivered.set(rel, known);
      else delivered.delete(rel);
      if (recordChanged) saveDelivered(statePath, delivered);
      return;
    }
    const originOf = (line: number): AiCommentOrigin => (uncommitted === 'all' || uncommitted.has(line) ? 'uncommitted' : 'committed');
    const sendable = fresh.filter(({ comment }) => context.includeCommitted || originOf(comment.line) === 'uncommitted');
    if (sendable.length > 0) {
      // Notes are context only. Delivered actions stay in the file's text as unmarked context, but are not marked for action again.
      // Masked before the lines are split and cut: a secret can span lines or start in column 0, and the masking keeps the line count.
      const masked = maskFile(content, comments);
      const notes = comments.filter((comment) => comment.kind === 'note');
      // Committed and uncommitted requests go in separate deliveries: the origin says whether the session may act on the batch.
      // A note travels only with the batch of its own origin: a note on a committed line in an uncommitted batch would be marked as a request.
      for (const origin of ['committed', 'uncommitted'] as const) {
        const group = sendable.filter(({ comment }) => originOf(comment.line) === origin);
        if (group.length === 0) continue;
        const groupNotes = notes.filter((note) => originOf(note.line) === origin);
        const batches = batchRequests(rel, masked, groupNotes, group);
        let failed = false;
        for (const batch of batches) {
          let sent = false;
          let reason = '';
          try {
            sent = context.deliver({ prompt: batch.prompt, trigger: batch.requests[0].comment, origin });
          } catch (error) {
            reason = `: ${errorMessage(error)}`;
          }
          if (!sent) {
            // The comments of this batch and of the batches after it stay unrecorded, so the next change of the file delivers them again.
            console.error(`omc watch comments: delivery of ${rel} failed${reason}; it is retried on the next change of the file`);
            failed = true;
            break;
          }
          for (const { key, comment } of batch.requests) {
            known.add(key);
            // What was typed or sent into the session is shown here, so a comment from a commit the user did not write is visible.
            const tag = origin === 'committed' ? ' (committed line)' : '';
            console.log(`omc watch comments: sent ${stripControl(rel)}:${comment.line}${tag}: ${maskSecrets(stripControl(comment.text))}`);
          }
          recordChanged = true;
        }
        if (failed) break;
      }
    }
  }

  if (known.size > 0) delivered.set(rel, known);
  else delivered.delete(rel);
  if (recordChanged) saveDelivered(statePath, delivered);
}

/** The text of a file to read for comments, or null when it holds none: missing, a link, outside the root, binary or too large. */
function readWatchedFile(root: string, rel: string, rootReal: string): string | null {
  const absolute = join(root, rel);
  const entry = lstatOrNull(absolute);
  if (entry === null || !entry.isFile() || !isWithinRealRoot(rootReal, absolute)) return null;
  let size: number;
  let isFile: boolean;
  try {
    const stats = statSync(absolute);
    size = stats.size;
    isFile = stats.isFile();
  } catch {
    return null; // deleted before it was read
  }
  if (!isFile || size > MAX_FILE_BYTES) return null;

  let bytes: Buffer;
  try {
    bytes = readFileSync(absolute);
  } catch {
    return null;
  }
  if (bytes.includes(0)) return null; // binary file
  return bytes.toString('utf8');
}

/** The entries of a directory; none when it cannot be listed (removed or not readable). */
function listDirectory(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null; // removed before it was read
  }
}

/** True when path resolves (through any links) inside the repository root; false when it does not exist. */
function isWithinRealRoot(rootReal: string, path: string): boolean {
  try {
    const real = realpathSync(path);
    const base = rootReal.endsWith(sep) ? rootReal : (rootReal + sep);
    return real === rootReal || real.startsWith(base);
  } catch {
    return false;
  }
}

function isLimit(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOSPC' || error.code === 'EMFILE';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnder(rel: string, dir: string): boolean {
  if (!dir || dir.startsWith('..') || isAbsolute(dir)) return false;
  return rel === dir || rel.startsWith(dir + sep);
}

/** `git check-ignore` runs in the repository root. A path with a trailing slash is a directory. */
function isGitIgnored(root: string, rel: string): boolean {
  const options: SpawnSyncOptions = { cwd: root, stdio: 'ignore', windowsHide: true };
  return spawnSync('git', ['check-ignore', '-q', '--', rel], options).status === 0;
}

/** The directories (relative, slash-separated) that git ignores and holds no tracked file; empty outside a repository. */
function ignoredDirectories(root: string): Set<string> {
  const result = spawnSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) return new Set();
  const dirs = String(result.stdout)
    .split('\n')
    .filter((line) => line.endsWith('/'))
    .map((line) => line.slice(0, -1));
  return new Set(dirs);
}

/**
 * The lines of a file that differ from HEAD, or `all` when HEAD does not hold the file (untracked, or no commit yet):
 * every line of such a file is uncommitted.
 */
function uncommittedLines(root: string, rel: string): Set<number> | 'all' | null {
  const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', rel], { cwd: root, stdio: 'ignore', windowsHide: true });
  if (tracked.error || tracked.status === null) return null;
  if (tracked.status === 1) return 'all'; // confirmed not in the index: untracked
  if (tracked.status !== 0) return null;
  const head = changedLines(root, rel, 'HEAD');
  if (head === null || head === 'all' || !mergeInProgress(root)) return head;
  // A merge that is not committed has brought lines into the file: they differ from HEAD but equal MERGE_HEAD, so they are committed.
  const merge = changedLines(root, rel, 'MERGE_HEAD');
  if (merge === null) return null;
  if (merge === 'all') return head;
  return new Set([...head].filter((line) => merge.has(line)));
}

/** The lines of rel that differ from ref in the working tree; `all` when ref has no commit yet; null when git fails. */
function changedLines(root: string, rel: string, ref: string): Set<number> | 'all' | null {
  const diff = spawnSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--unified=0', '--no-color', ref, '--', rel], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (diff.error || diff.status === null) return null;
  if (diff.status !== 0) {
    // An unborn branch has no HEAD: the lines of a tracked file are still uncommitted. Any other failure is unknown.
    const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, stdio: 'ignore', windowsHide: true });
    return ref === 'HEAD' && !head.error && head.status === 1 ? 'all' : null;
  }
  const lines = new Set<number>();
  for (const match of String(diff.stdout).matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let i = 0; i < count; i++) lines.add(start + i);
  }
  return lines;
}

/**
 * The text with the secrets that advisor-input's patterns find replaced by [REDACTED]. A replacement keeps the newlines of its match, so
 * the line numbers of the text do not move. A hit can hide another one, so the text is searched again until no hit is left.
 */
function maskSecrets(text: string): string {
  const lib = loadAdvisorInput();
  let masked = text;
  for (let hits = lib.secretsInText(masked); hits.length > 0; hits = lib.secretsInText(masked)) {
    for (const hit of hits) {
      masked = masked.split(hit).join(`[REDACTED]${'\n'.repeat(hit.split('\n').length - 1)}`);
    }
  }
  return masked;
}

/**
 * The text with its secrets masked (see maskSecrets). A masked block can take the line of an AI request inside it: that line then shows
 * the masked text of the request alone, so the session still gets the request. Only requests and questions get their text back: a note
 * inside a masked block stays masked. The line is compared with the masked text, so a secret in the comment keeps the code before it.
 */
function maskFile(content: string, comments: readonly AiComment[]): string {
  const lines = maskSecrets(content).split(/\r?\n/);
  for (const comment of comments) {
    if (comment.kind === 'note') continue;
    const masked = maskSecrets(comment.text);
    if (!lines[comment.line - 1].includes(masked)) lines[comment.line - 1] = masked;
  }
  return lines.join('\n');
}

/** A request with its key (see keyComments). */
interface KeyedComment {
  key: string;
  comment: AiComment;
}

/** One delivery: its prompt and the requests the prompt shows. */
interface Batch {
  prompt: string;
  requests: KeyedComment[];
}

const promptLength = (prompt: string): number => Array.from(prompt).length;

/**
 * Splits a group of requests into batches whose prompts stay within MAX_PROMPT_CHARS. A batch keeps the notes of the origin while they fit
 * with its requests; they are left out only of a batch that they make too long for one request.
 */
function batchRequests(file: string, content: string, notes: readonly AiComment[], group: readonly KeyedComment[]): Batch[] {
  const promptWith = (requests: readonly KeyedComment[], withNotes: readonly AiComment[]): string =>
    buildAiCommentPrompt([{ file, content, comments: [...withNotes, ...requests.map(({ comment }) => comment)] }]);
  const fits = (prompt: string): boolean => promptLength(prompt) <= MAX_PROMPT_CHARS;
  const keepsNotes = (requests: readonly KeyedComment[]): boolean => fits(promptWith(requests, notes));
  const groups: KeyedComment[][] = [];
  let current: KeyedComment[] = [];
  for (const request of group) {
    if (current.length > 0) {
      // A batch that keeps its notes takes only a request that still fits with them. A batch without them takes only a request that does
      // not fit with its notes alone, and that fits without them.
      const joins = keepsNotes(current) ? keepsNotes([...current, request]) : !keepsNotes([request]) && fits(promptWith([...current, request], []));
      if (joins) {
        current.push(request);
        continue;
      }
      groups.push(current);
    }
    current = [request];
  }
  if (current.length > 0) groups.push(current);
  return groups.map((requests) => ({ prompt: promptWith(requests, keepsNotes(requests) ? notes : []), requests }));
}

/** True while a merge that is not committed is in progress (MERGE_HEAD exists). */
function mergeInProgress(root: string): boolean {
  return spawnSync('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: root, stdio: 'ignore', windowsHide: true }).status === 0;
}

/** The directory between the root and rel that holds a repository of its own (a .git entry), or null when none does. */
function nestedRepositoryOf(root: string, rel: string): string | null {
  const parts = rel.split(sep);
  for (let depth = 1; depth < parts.length; depth++) {
    if (existsSync(join(root, ...parts.slice(0, depth), '.git'))) return parts.slice(0, depth).join(sep);
  }
  return null;
}

/** Logs once that a directory is left out because it is a repository of its own: git in the root does not see its files. */
function reportNested(reported: Set<string>, dir: string): void {
  if (reported.has(dir)) return;
  reported.add(dir);
  console.error(`omc watch comments: ${stripControl(dir)} is a repository of its own (a submodule or a worktree); its AI comments are not sent`);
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

/** Removes the delivered record of rel and of every path below it; true when anything was removed. */
function clearDelivered(delivered: Delivered, rel: string): boolean {
  let changed = false;
  const prefixes = [`${rel}${sep}`, `${rel}/`];
  for (const key of [...delivered.keys()]) {
    if (key === rel || prefixes.some((prefix) => key.startsWith(prefix))) {
      delivered.delete(key);
      changed = true;
    }
  }
  return changed;
}

/** The record of sent comments. A missing record is empty; a record that cannot be read stops the watch, so nothing is sent a second time. */
function loadDelivered(statePath: string): Delivered {
  let text: string;
  try {
    text = readFileSync(statePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${statePath} cannot be read (${errorMessage(error)}); move it aside to forget the sent comments`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${statePath} is not a record of sent comments; move it aside to forget them`);
  }
  return new Map(
    Object.entries(parsed).map(([file, keys]): [string, Set<string>] => [
      file,
      new Set(Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []),
    ]),
  );
}

function saveDelivered(statePath: string, delivered: Delivered): void {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const record = Object.fromEntries([...delivered].map(([file, keys]): [string, string[]] => [file, [...keys]]));
  // Written under a temporary name and renamed: a write cut short leaves the previous record, not a partial one.
  const temporary = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
  renameSync(temporary, statePath);
}
