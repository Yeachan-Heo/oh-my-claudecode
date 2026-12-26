/**
 * Memory capture (OMC_MEMORY_CAPTURE=1): reads the user's words of the turns since the last run and writes the lines
 * that match a trigger to the memory inbox as candidates. Nothing is written to a trusted store here.
 *
 * The run state is .omc/state/sessions/<session>/memory-capture.json: the transcript offset read so far, the turn count and
 * the switch of the transcript at that offset. A candidate already waiting in the inbox (same normalized text) is not added again.
 *
 * The inbox idea follows the candidate review of oh-my-pi (docs/mnemosyne-memory-backend.md) and openclaw
 * (docs/plugins/memory-lancedb.md), both MIT. No text or code was copied from them.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot, resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { offRecordCommand, offRecordMarkedSync, offRecordSwitchOn } from '../../../scripts/lib/off-record-gate.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { resolveAnchoredProjectMemoryRoot } from '../project-memory/root.js';
import { appendInboxRows, candidateIdOf, normalizedText, readInbox, withInboxLock, type InboxRow } from './inbox.js';
import { redactSecrets } from '../memory-recall/gate.js';
import { captureTriggerPatterns } from './triggers.js';
import { readTranscriptLines, triggerLines, userRawText, userWordsOf } from './transcript.js';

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
  /** Triggered lines of the user's words at `offset` that an earlier run already examined. */
  skip: number;
  /** Turns seen since the state was created. */
  turns: number;
  /** True when the transcript at `offset` is off-record: an `omc: off-record` message without an `omc: on-record` after it. */
  offRecord: boolean;
}

/** True when memory capture is on: OMC_MEMORY_CAPTURE=1. */
export function memoryCaptureEnabled(): boolean {
  // A team worker's prompts are the leader's orders, not the user's words (memory-recall.mjs skips workers the same way).
  return process.env.OMC_MEMORY_CAPTURE === '1' && !process.env.OMC_TEAM_WORKER;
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Character ranges of the stored secret literals in text, longest match first as maskStoredSecretsIn replaces them. */
function storedSecretRanges(text: string, literals: readonly string[]): Array<[number, number]> {
  const sorted = literals.filter(literal => literal.length > 0).sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return [];
  const pattern = new RegExp(sorted.map(escapeRegExp).join('|'), 'g');
  return [...text.matchAll(pattern)].map(match => {
    const start = match.index ?? 0;
    return [start, start + match[0].length];
  });
}

function readState(path: string): CaptureState {
  if (!existsSync(path)) return { offset: 0, skip: 0, turns: 0, offRecord: false };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<CaptureState>;
    return {
      offset: nonNegativeInteger(raw.offset),
      skip: nonNegativeInteger(raw.skip),
      turns: nonNegativeInteger(raw.turns),
      offRecord: raw.offRecord === true,
    };
  } catch {
    return { offset: 0, skip: 0, turns: 0, offRecord: false };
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
  // A stored secret store that cannot be read: nothing is captured or written, so the lines are taken again once it reads.
  const secrets = loadSecretLiterals();
  if (secrets.notice) return { added: 0 };

  const root = resolveAnchoredProjectMemoryRoot(input.cwd);
  const everyTurns = captureEveryTurns();
  return withInboxLock(root, () => {
    const statePaths = resolveSessionStatePaths('memory-capture', input.sessionId, root, { fileName: 'memory-capture.json' });
    const state = readState(statePaths.effectiveRead);
    const turns = state.turns + 1;
    // An off-record session keeps nothing. Its new lines are passed over, so they do not come back after `omc: on-record`.
    const marked = offRecordMarkedSync(input.sessionId);
    if (!marked && turns % everyTurns !== 0) {
      writeState(statePaths.effectiveWrite, { ...state, turns });
      return { added: 0 };
    }

    const chunk = readTranscriptLines(transcript, state.offset);
    // The first line of the chunk is the line the state starts at, unless a capped backlog began somewhere else.
    const firstSkip = chunk.starts[0] === state.offset ? state.skip : 0;
    const triggers = captureTriggerPatterns(configuredTriggers(root));
    const known = new Set(readInbox(root).map(row => normalizedText(row.text)));
    const now = new Date().toISOString();
    const cap = CANDIDATES_PER_TURN * everyTurns;
    const rows: InboxRow[] = [];
    // The switch of a line is the one the transcript gives it: `omc: off-record` and `omc: on-record` are user messages in
    // it, so a turn that never reached its Stop hook (interrupted, API error) stays off-record. The run starts from the
    // switch stored at the offset.
    const recording = offRecordSwitchOn();
    // A capped read skips the prefix between the checkpoint and the first line read, so the switch it left is unknown.
    // Stay off-record until an explicit `omc: on-record` in the text read establishes the status of later lines.
    let off = state.offRecord || (recording && chunk.capped);
    // The next run starts at the first candidate this run did not examine. A candidate that was added, skipped as known
    // or held a secret counts as examined, so an accepted or rejected candidate never comes back.
    let offset = chunk.offset;
    let skip = 0;
    scan: for (let index = 0; index < chunk.lines.length; index += 1) {
      // The switch is read from the message as the user wrote it, as keyword-detector reads the prompt: the filters that
      // drop a message from the candidates (untrusted data, pasted text) do not hide the switch.
      const raw = userRawText(chunk.lines[index]);
      if (raw === null) continue;
      const command = recording ? offRecordCommand(raw) : undefined;
      if (command !== undefined) {
        off = command === 'off';
        continue;
      }
      // Off-record lines are passed over; they do not come back after `omc: on-record`.
      if (marked || off) continue;
      const rawWords = userWordsOf(raw);
      if (rawWords === null) continue;
      const words = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(rawWords) : rawWords;
      const secretRanges = storedSecretRanges(words, secrets.literals);
      const items = triggerLines(words, triggers);
      for (let at = index === 0 ? firstSkip : 0; at < items.length; at += 1) {
        if (rows.length === cap) {
          offset = chunk.starts[index];
          skip = at;
          break scan;
        }
        const item = items[at];
        const key = normalizedText(item.text);
        // A line that holds a secret is not kept: the inbox is a plain file in the project. A stored secret value counts as a secret,
        // even one with a newline that spans lines after the message is split.
        // The checks read the whole message or line, so a secret crossing the candidate character cap is still caught.
        const overlapsStoredSecret = secretRanges.some(([start, end]) => start < item.end && end > item.start);
        if (known.has(key) || overlapsStoredSecret || redactSecrets(item.full) !== item.full || maskStoredSecretsIn(item.full, secrets.literals) !== item.full) continue;
        known.add(key);
        rows.push({
          id: candidateIdOf(item.text),
          time: now,
          session: input.sessionId,
          text: item.text,
          trigger: item.trigger,
          status: 'candidate',
        });
      }
    }

    // The rows go in before the offset moves on: a run that stops between the two adds nothing twice.
    appendInboxRows(root, rows);
    writeState(statePaths.effectiveWrite, { offset, skip, turns, offRecord: off });
    return { added: rows.length };
  });
}
