/**
 * Memory capture (OMC_MEMORY_CAPTURE=1): reads the user's words of the turns since the last run and writes the lines
 * that match a trigger to the memory inbox as candidates. Nothing is written to a trusted store here.
 *
 * The run state is .omc/state/sessions/<session>/memory-capture.json: the transcript offset read so far and the turn
 * count. A candidate already waiting in the inbox (same normalized text) is not added again.
 *
 * The inbox idea follows the candidate review of oh-my-pi (docs/mnemosyne-memory-backend.md) and openclaw
 * (docs/plugins/memory-lancedb.md), both MIT. No text or code was copied from them.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot, resolveOmcPath } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { resolveProjectMemoryRoot } from '../project-memory/root.js';
import { appendInboxRows, candidateIdOf, normalizedText, readInbox, withInboxLock, type InboxRow } from './inbox.js';
import { redactSecrets } from '../memory-recall/gate.js';
import { captureTriggerPatterns } from './triggers.js';
import { readTranscriptLines, triggerLines, userWords } from './transcript.js';

/** Candidates kept per turn. A run that covers N turns (OMC_MEMORY_CAPTURE_EVERY_N) keeps up to N times this. */
const CANDIDATES_PER_TURN = 3;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The worktree path segment the other hooks strip from a transcript path. */
const WORKTREE_SEGMENT = /--claude-worktrees-[^/\\]+/;

export interface CaptureInput {
  cwd: string;
  sessionId: string;
  transcriptPath: string | undefined;
}

export interface CaptureResult {
  /** Candidates written to the inbox by this run. */
  added: number;
}

interface CaptureState {
  /** The transcript offset after the last run that read it. */
  offset: number;
  /** Turns seen since the state was created. */
  turns: number;
}

/** True when memory capture is on: OMC_MEMORY_CAPTURE=1. */
export function memoryCaptureEnabled(): boolean {
  return process.env.OMC_MEMORY_CAPTURE === '1';
}

/** OMC_MEMORY_CAPTURE_EVERY_N: a run every N turns, a whole number from 1. Default 1. */
export function captureEveryTurns(): number {
  const raw = process.env.OMC_MEMORY_CAPTURE_EVERY_N?.trim();
  if (raw === undefined || raw === '') return 1;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`OMC_MEMORY_CAPTURE_EVERY_N must be a whole number from 1; got "${raw}"`);
  return Number(raw);
}

/** The transcript file: the path as given, or the same file without the worktree path segment. */
function resolveTranscriptFile(transcriptPath: string): string | undefined {
  for (const candidate of [transcriptPath, transcriptPath.replace(WORKTREE_SEGMENT, '')]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** memory.captureTriggers of the project .omc-config.json, else of the active Claude config directory. */
function configuredTriggers(root: string): unknown {
  for (const path of [join(getOmcRoot(root), '.omc-config.json'), join(getClaudeConfigDir(), '.omc-config.json')]) {
    if (!existsSync(path)) continue;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as { memory?: { captureTriggers?: unknown } };
      if (raw?.memory?.captureTriggers !== undefined) return raw.memory.captureTriggers;
    } catch {
      // An unreadable config leaves the built-in triggers.
    }
  }
  return undefined;
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function readState(path: string): CaptureState {
  if (!existsSync(path)) return { offset: 0, turns: 0 };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<CaptureState>;
    return { offset: nonNegativeInteger(raw.offset), turns: nonNegativeInteger(raw.turns) };
  } catch {
    return { offset: 0, turns: 0 };
  }
}

function writeState(path: string, state: CaptureState): void {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, JSON.stringify(state));
}

/**
 * Captures the candidates of the new turns of one session. Returns the number written; 0 when the switch is off,
 * the session id is not a plain identifier, the transcript is missing, or this turn is not one of every N.
 */
export async function captureMemoryCandidates(input: CaptureInput): Promise<CaptureResult> {
  if (!memoryCaptureEnabled() || !SESSION_ID.test(input.sessionId) || !input.transcriptPath) return { added: 0 };
  const transcript = resolveTranscriptFile(input.transcriptPath);
  if (!transcript) return { added: 0 };

  const root = resolveProjectMemoryRoot(input.cwd);
  const everyTurns = captureEveryTurns();
  return withInboxLock(root, () => {
    const statePath = resolveOmcPath(`state/sessions/${input.sessionId}/memory-capture.json`, root);
    const state = readState(statePath);
    const turns = state.turns + 1;
    if (turns % everyTurns !== 0) {
      writeState(statePath, { offset: state.offset, turns });
      return { added: 0 };
    }

    const chunk = readTranscriptLines(transcript, state.offset);
    const triggers = captureTriggerPatterns(configuredTriggers(root));
    const known = new Set(readInbox(root).map(row => normalizedText(row.text)));
    const now = new Date().toISOString();
    const cap = CANDIDATES_PER_TURN * everyTurns;
    const rows: InboxRow[] = [];
    let offset = chunk.offset;
    for (let index = 0; index < chunk.lines.length && rows.length < cap; index += 1) {
      const words = userWords(chunk.lines[index]);
      if (words === null) continue;
      for (const item of triggerLines(words, triggers)) {
        const key = normalizedText(item.text);
        // A line that holds a secret is not kept: the inbox is a plain file in the project.
        if (known.has(key) || redactSecrets(item.text) !== item.text) continue;
        known.add(key);
        rows.push({
          id: candidateIdOf(item.text),
          time: now,
          session: input.sessionId,
          text: item.text,
          trigger: item.trigger,
          status: 'candidate',
        });
        if (rows.length === cap) {
          // At the cap the offset stays at the start of this line: the next run reads the rest of the transcript,
          // and the candidates of this line that are already in the inbox are skipped there.
          offset = chunk.starts[index];
          break;
        }
      }
    }

    // The rows go in before the offset moves on: a run that stops between the two adds nothing twice.
    appendInboxRows(root, rows);
    writeState(statePath, { offset, turns });
    return { added: rows.length };
  });
}
