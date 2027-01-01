import { readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readCodexRolloutTail, type CodexRolloutTail } from './codex-rollout-tail.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import type { TeamConfig, WorkerInfo } from './types.js';
import { codexHomeOfWorker, resolveWorkerConversation } from './worker-conversation.js';
import { loadWorkerLaunchAttempt } from './worker-launch-ack.js';

/** A usage limit a Codex turn ran into: when it was hit, and when the limit resets when the rollout says so. */
export interface CodexUsageLimit {
  limited: boolean;
  at?: string;
  resetsAt?: string;
}

const USAGE_LIMIT_CODE = 'usage_limit_exceeded';
/** A window at this use or more is the limit that was hit. */
const FULL_WINDOW_PERCENT = 100;
/** When no window is full, the fullest window counts from this use up. */
const NEAR_FULL_WINDOW_PERCENT = 90;
const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID = new RegExp(`^${UUID_SOURCE}$`, 'i');

/**
 * The rollouts of a conversation under `<home>/sessions`: the file named with its id, and the further parts
 * (`_<uuid>` after the id) in plain or `.zst` form. An id that is not a UUID has none.
 */
export function findCodexConversationFiles(home: string, sessionId: string): string[] {
  if (!UUID.test(sessionId)) return [];
  const name = new RegExp(`^rollout-.*-${sessionId}(?:_${UUID_SOURCE})?\\.jsonl(?:\\.zst)?$`, 'i');
  return rolloutFiles(join(home, 'sessions')).filter((path) => name.test(basename(path)));
}

/** Regular files under `dir`, recursively, whose name starts with `rollout-`. Symbolic links are skipped. */
function rolloutFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...rolloutFiles(path));
    else if (entry.isFile() && entry.name.startsWith('rollout-')) found.push(path);
  }
  return found;
}

/** The most recently modified of the paths; null when none can be stat'ed. */
function newestOf(paths: string[]): string | null {
  let newest: { path: string; mtimeMs: number } | null = null;
  for (const path of paths) {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (newest === null || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
  }
  return newest?.path ?? null;
}

/**
 * The newest rollout of the worker's current conversation, read at its end. Null when the worker runs over ACP, the conversation
 * is not a Codex one, its home or rollout cannot be told, or the newest rollout is compressed (`.zst`), which is not read.
 */
export async function readCodexWorkerTail(
  config: Pick<TeamConfig, 'name'>,
  worker: WorkerInfo,
  cwd: string,
): Promise<{ path: string; tail: CodexRolloutTail } | null> {
  if (worker.launch_descriptor?.transport === 'acp') return null;
  const conversation = await resolveWorkerConversation(config, worker, cwd);
  if (conversation === null || conversation.provider !== 'codex') return null;
  const home = codexHomeOfWorker(worker);
  if (home === null) return null;
  const newest = newestOf(findCodexConversationFiles(home, conversation.session_id));
  if (newest === null || newest.endsWith('.zst')) return null;
  const tail = readCodexRolloutTail(newest);
  return tail === null ? null : { path: newest, tail };
}

/**
 * Whether the worker's current Codex conversation hit a usage limit since its current launch started, and when it resets.
 * No rollout, no launch record, or no launch start: no limit.
 */
export async function readCodexWorkerLimit(
  config: Pick<TeamConfig, 'name' | 'instance_id'>,
  worker: WorkerInfo,
  cwd: string,
  nowMs: number,
): Promise<CodexUsageLimit> {
  const found = await readCodexWorkerTail(config, worker, cwd);
  if (found === null) return { limited: false };
  const startedAtMs = await currentLaunchStartMs(config, worker, cwd);
  if (startedAtMs === undefined) return { limited: false };
  return codexUsageLimitOf(found.tail, { startedAtMs, nowMs });
}

/** When the worker's current launch attempt was created; undefined when that attempt cannot be loaded. */
async function currentLaunchStartMs(
  config: Pick<TeamConfig, 'name' | 'instance_id'>,
  worker: WorkerInfo,
  cwd: string,
): Promise<number | undefined> {
  const { instance_id: instanceId } = config;
  const { launch_attempt_id: attemptId, pane_id: paneId, worker_cli: provider } = worker;
  if (instanceId === undefined || attemptId === undefined || paneId === undefined || provider === undefined) return undefined;
  try {
    const attempt = await loadWorkerLaunchAttempt({
      cwd,
      teamName: config.name,
      instanceId,
      workerName: worker.name,
      paneId,
      provider,
      attemptId,
      runtimeCliPath: resolveRuntimeCliPath(),
    });
    return attempt !== null && attempt.attempt_id === attemptId ? Date.parse(attempt.created_at) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A usage limit the rollout's turn ran into at or after `startedAtMs`, from its already read tail: a failed turn or a separate
 * error event with the usage-limit code. The reset is the latest reset of the windows that were full at the error (or the
 * fullest one from 90% up); it is absent when a selected window has no reset time. A reset that is already past means no
 * limit. A null tail (no rollout could be read) is no limit.
 */
export function codexUsageLimitOf(
  tail: CodexRolloutTail | null,
  { startedAtMs, nowMs }: { startedAtMs: number; nowMs: number },
): CodexUsageLimit {
  if (tail === null) return { limited: false };
  const hits = [
    tail.state === 'failed' && tail.error === USAGE_LIMIT_CODE ? tail.at : null,
    tail.errorEvent?.code === USAGE_LIMIT_CODE ? tail.errorEvent.at : null,
  ].filter((at): at is string => at !== null && Date.parse(at) >= startedAtMs);
  if (hits.length === 0) return { limited: false };
  const at = hits.reduce((latest, next) => (Date.parse(next) > Date.parse(latest) ? next : latest));
  const resetMs = resetOf(tail.windows, Date.parse(at));
  if (resetMs === undefined) return { limited: true, at };
  if (resetMs <= nowMs) return { limited: false };
  return { limited: true, at, resetsAt: new Date(resetMs).toISOString() };
}

/**
 * The reset of the limit hit at `errorMs`: the windows not reset before the error that are full, or else the fullest of them
 * from 90% up. Undefined when none is selected or a selected window has no reset time; otherwise the latest reset (epoch ms).
 */
function resetOf(windows: CodexRolloutTail['windows'], errorMs: number): number | undefined {
  const pending = windows.filter((window) => window.resetsAt === null || window.resetsAt > errorMs);
  const full = pending.filter((window) => window.usedPercent >= FULL_WINDOW_PERCENT);
  const fullest = Math.max(-Infinity, ...pending.map((window) => window.usedPercent));
  const selected = full.length > 0
    ? full
    : fullest >= NEAR_FULL_WINDOW_PERCENT
      ? pending.filter((window) => window.usedPercent === fullest)
      : [];
  if (selected.length === 0) return undefined;
  let latest = -Infinity;
  for (const window of selected) {
    if (window.resetsAt === null) return undefined;
    latest = Math.max(latest, window.resetsAt);
  }
  return latest;
}
