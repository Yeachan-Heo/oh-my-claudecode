/**
 * Read-only scan for sessions a restart interrupted (E11-02b). A session is interrupted when its run ledger has a `start`
 * edge with no `end` edge and either the machine booted again since that start, or its transcript has been idle for ten
 * minutes with no `claude --resume <sid>` process running. The kind says what the transcript ends with.
 *
 * The scan never writes. The recovery records come from scripts/lib/session-recover.mjs (written by the hooks).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  bootTimeNow,
  globalStateRoot,
  readJsonLinesFile,
  readRecoverRecord,
  recoverIndexPath,
} from '../../../scripts/lib/session-recover.mjs';

/** A boot time that differs by more than this many seconds from the recorded one means the machine restarted. */
export const BOOT_CHANGE_TOLERANCE_SECONDS = 120;
/** A transcript untouched for this long, with no resumed process, counts as an interrupted turn. */
export const TRANSCRIPT_IDLE_MS = 10 * 60_000;

export type RecoverKind = 'interrupted_turn' | 'interrupted_prompt' | 'degraded_history';
export type RecoverReason = 'boot-changed' | 'transcript-idle';

export interface RecoverCandidate {
  sessionId: string;
  kind: RecoverKind;
  reason: RecoverReason;
  projectRoot: string;
  omcRoot: string;
  cwd: string;
  transcriptPath?: string;
  permissionMode: string | null;
  pluginRoot: string | null;
}

export interface ScanOptions {
  globalRoot?: string;
  bootTime?: number;
  nowMs?: number;
  /** Command lines of running processes that mention claude; null when they cannot be listed. */
  claudeProcessArgs?: () => string[] | null;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function listClaudeProcessArgs(): string[] | null {
  try {
    return execFileSync('ps', ['-eo', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      .split('\n')
      .filter((line) => line.includes('claude'));
  } catch {
    return null;
  }
}

interface OpenStart {
  sessionId: string;
  bootTime?: number;
}

/** Sessions whose latest start edge has no end edge, in ledger order, per run and session. */
function openStarts(omcRoot: string): OpenStart[] {
  const open = new Map<string, OpenStart>();
  for (const row of readJsonLinesFile(join(omcRoot, 'state', 'runs', 'ledger.jsonl'))) {
    const entry = asObject(row);
    if (!entry || typeof entry.sessionId !== 'string') continue;
    const key = `${String(entry.run)}\0${entry.sessionId}`;
    if (entry.event === 'start') {
      open.set(key, { sessionId: entry.sessionId, bootTime: typeof entry.bootTime === 'number' ? entry.bootTime : undefined });
    } else if (entry.event === 'end') {
      open.delete(key);
    }
  }
  return [...open.values()];
}

function lastTranscriptRow(path: string | undefined): JsonObject | undefined {
  if (!path || !existsSync(path)) return undefined;
  try {
    const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0);
    if (lines.length === 0) return undefined;
    return asObject(JSON.parse(lines[lines.length - 1]));
  } catch {
    return undefined;
  }
}

/** A user row that carries no tool result: the prompt got no answer. */
function isUnansweredPrompt(row: JsonObject): boolean {
  const message = asObject(row.message);
  if (row.type !== 'user' && message?.role !== 'user') return false;
  const content = message?.content;
  return !(Array.isArray(content) && content.some((part) => asObject(part)?.type === 'tool_result'));
}

function classify(transcriptPath: string | undefined): RecoverKind {
  const last = lastTranscriptRow(transcriptPath);
  if (!last) return 'degraded_history';
  return isUnansweredPrompt(last) ? 'interrupted_prompt' : 'interrupted_turn';
}

function transcriptIdle(path: string | undefined, nowMs: number): boolean {
  if (!path || !existsSync(path)) return false;
  try {
    return statSync(path).mtimeMs <= nowMs - TRANSCRIPT_IDLE_MS;
  } catch {
    return false;
  }
}

export function scanRecoverableSessions(options: ScanOptions = {}): RecoverCandidate[] {
  const globalRoot = options.globalRoot ?? globalStateRoot();
  const bootTime = options.bootTime ?? bootTimeNow();
  const nowMs = options.nowMs ?? Date.now();
  const processArgs = options.claudeProcessArgs ?? listClaudeProcessArgs;
  let running: string[] | null | undefined;
  // A session that a live `claude --resume <sid>` process holds is not interrupted; an unlistable process table is
  // treated the same way, so the idle rule never claims a running session.
  const resumedElsewhere = (sessionId: string): boolean => {
    if (running === undefined) running = processArgs();
    if (running === null) return true;
    return running.some((args) => args.includes('--resume') && args.includes(sessionId));
  };

  const seen = new Set<string>();
  const found: RecoverCandidate[] = [];
  for (const row of readJsonLinesFile(recoverIndexPath(globalRoot))) {
    const project = asObject(row);
    const projectRoot = project?.projectRoot;
    const omcRoot = project?.omcRoot;
    if (typeof projectRoot !== 'string' || typeof omcRoot !== 'string') continue;
    for (const start of openStarts(omcRoot)) {
      if (seen.has(start.sessionId)) continue;
      const record = readRecoverRecord(omcRoot, start.sessionId);
      const transcriptPath = typeof record?.transcript_path === 'string' ? record.transcript_path : undefined;
      const bootChanged = start.bootTime !== undefined && Math.abs(bootTime - start.bootTime) > BOOT_CHANGE_TOLERANCE_SECONDS;
      let reason: RecoverReason | undefined = bootChanged ? 'boot-changed' : undefined;
      if (!reason && transcriptIdle(transcriptPath, nowMs) && !resumedElsewhere(start.sessionId)) reason = 'transcript-idle';
      if (!reason) continue;
      seen.add(start.sessionId);
      found.push({
        sessionId: start.sessionId,
        kind: classify(transcriptPath),
        reason,
        projectRoot,
        omcRoot,
        cwd: typeof record?.cwd === 'string' ? record.cwd : projectRoot,
        transcriptPath,
        permissionMode: typeof record?.permission_mode === 'string' ? record.permission_mode : null,
        pluginRoot: typeof record?.pluginRoot === 'string' ? record.pluginRoot : null,
      });
    }
  }
  return found;
}
