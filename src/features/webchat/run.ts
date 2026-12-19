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
import { applyWebchatBlocks, parseWebchatBlocks } from './patch.js';

const POLL_INTERVAL_MS = 500;
export const COPIED_MESSAGE = 'Copied code context to clipboard';

export interface WebchatRunIo {
  buildPack(): string;
  copyClipboard(text: string): void;
  readClipboard(): string;
  /** Identity of the listed files; a change means the package is copied again. */
  fileSignature(): string;
  /** The next input line, or null when the input has ended. */
  nextLine(): Promise<string | null>;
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
  let blocks;
  try {
    blocks = parseWebchatBlocks(text);
  } catch (error) {
    io.log(`Not applied: ${message(error)}`);
    return true;
  }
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
  let signature = io.fileSignature();
  io.copyClipboard(io.buildPack());
  io.log(COPIED_MESSAGE);
  // The first read is the baseline: whatever the clipboard holds then is not offered.
  let seen = io.readClipboard();
  // The reason of the last failed read; a read that fails again for the same reason is not logged again.
  let readFailure: string | null = null;
  for (let poll = 0; options.maxPolls === undefined || poll < options.maxPolls; poll++) {
    await io.sleep(interval);
    const current = io.fileSignature();
    if (current !== signature) {
      signature = current;
      try {
        const next = io.buildPack();
        io.copyClipboard(next);
        io.log(COPIED_MESSAGE);
        // The clipboard now holds the package; it is not an answer, so it is not offered.
        seen = next;
      } catch (error) {
        io.log(`Not copied: ${message(error)}`);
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
