/**
 * `omc webchat run`: keeps the clipboard in step with the chat.
 *
 * Copies the context once at start and again whenever a listed file changes. Then it
 * reads the clipboard every poll. The first read is a baseline and is never applied.
 * When the text changes and holds at least one block, the changes are listed and the
 * next input line decides: an empty line applies them, anything else skips them.
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { applyWebchatBlocks, parseWebchatAnswer, skippedMessage } from './patch.js';

const POLL_INTERVAL_MS = 500;
export const COPIED_MESSAGE = 'Copied code context to clipboard';
const OSC52_MESSAGE = 'Sent code context to the terminal clipboard (OSC 52).';

/** The log line for a copy: the method that took the text (copyClipboardText names it). */
const copiedLine = (method: string): string => (method === 'OSC 52' ? OSC52_MESSAGE : COPIED_MESSAGE);

export interface WebchatRunIo {
  buildPack(): string;
  /** Puts the text on the clipboard; returns the method used. */
  copyClipboard(text: string): string;
  readClipboard(): string;
  /** Identity of the listed files; a change means the package is copied again. */
  fileSignature(): string;
  /** The next input line, or null when the input has ended. */
  nextLine(): Promise<string | null>;
  /** True once the input is closed: the run then stops at its next poll. */
  closed?(): boolean;
  log(message: string): void;
  sleep(ms: number): Promise<void>;
}

export interface WebchatRunOptions {
  intervalMs?: number;
  /** Stop after this many polls (tests); unlimited when omitted. */
  maxPolls?: number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Lists the changes of a text and waits for the answer. Returns false when the input has ended. */
async function offerAnswer(root: string, text: string, io: WebchatRunIo): Promise<boolean> {
  // The clipboard read blocks, so input typed during it is still in the terminal. One turn of the loop reads it into the queue before the prompt
  // is armed, and nextLine drops it: a stray Enter cannot apply the changes.
  await io.sleep(0);
  let parsed;
  try {
    parsed = parseWebchatAnswer(text, { root });
  } catch (error) {
    io.log(`Not applied: ${message(error)}`);
    return true;
  }
  for (const skip of parsed.skipped) io.log(`Warning: ${skippedMessage(skip)}`);
  const { blocks } = parsed;
  if (blocks.length === 0) return true;
  let changes;
  try {
    changes = applyWebchatBlocks(root, blocks, { dryRun: true });
  } catch (error) {
    io.log(`Not applied: ${message(error)}`);
    return true;
  }
  io.log('Changes found in the clipboard:');
  for (const change of changes) io.log(`  ${change.action}: ${change.path}`);
  io.log('Press Enter to apply them, or type anything else to skip.');
  const answer = await io.nextLine();
  if (answer === null) {
    io.log('Input closed; nothing applied.');
    return false;
  }
  if (answer.trim() !== '') {
    io.log('Skipped.');
    return true;
  }
  try {
    applyWebchatBlocks(root, blocks, { dryRun: false });
    io.log('Applied.');
  } catch (error) {
    io.log(`Apply failed: ${message(error)}`);
  }
  return true;
}

export async function runWebchatLoop(root: string, io: WebchatRunIo, options: WebchatRunOptions = {}): Promise<void> {
  const interval = options.intervalMs ?? POLL_INTERVAL_MS;
  // The reason of the last failed read; a read that fails again for the same reason is not logged again.
  let readFailure: string | null = null;
  // The reason of the last failed copy; a copy that fails again for the same reason is not logged again.
  let copyFailure: string | null = null;
  let signature = io.fileSignature();
  io.log(copiedLine(io.copyClipboard(io.buildPack())));
  // The first read is the baseline: whatever the clipboard holds then is not offered. A reader that fails now is logged and read again.
  let seen: string | null = null;
  try {
    seen = io.readClipboard();
  } catch (error) {
    readFailure = message(error);
    io.log(`Clipboard not read: ${readFailure}`);
  }
  for (let poll = 0; options.maxPolls === undefined || poll < options.maxPolls; poll++) {
    await io.sleep(interval);
    if (io.closed?.() === true) {
      io.log('Input closed; stopped.');
      return;
    }
    const current = io.fileSignature();
    if (current !== signature) {
      try {
        const next = io.buildPack();
        io.log(copiedLine(io.copyClipboard(next)));
        signature = current;
        // The clipboard now holds the package; it is not an answer, so it is not offered.
        seen = next;
        copyFailure = null;
      } catch (error) {
        // The signature is kept until a copy succeeds, so the next poll copies again; a failure that repeats is logged once.
        const reason = message(error);
        if (reason !== copyFailure) io.log(`Not copied: ${reason}`);
        copyFailure = reason;
      }
    }
    let text: string;
    try {
      text = io.readClipboard();
    } catch (error) {
      // A failed read ends this poll only; the next poll reads again.
      const reason = message(error);
      if (reason !== readFailure) io.log(`Clipboard not read: ${reason}`);
      readFailure = reason;
      continue;
    }
    readFailure = null;
    // No baseline yet (the first read failed): the first text read now is the baseline, so a block already there is not offered.
    if (seen === null) {
      seen = text;
      continue;
    }
    if (text === seen) continue;
    seen = text;
    if (!(await offerAnswer(root, text, io))) return;
  }
}

/** Identity of the listed files: path, modification time and size; a missing file has its own identity. */
export function fileSignature(root: string, files: string[]): string {
  return files
    .map((file) => {
      try {
        const stats = statSync(join(root, file));
        return `${file}:${stats.mtimeMs}:${stats.size}`;
      } catch {
        return `${file}:missing`;
      }
    })
    .join('\n');
}
