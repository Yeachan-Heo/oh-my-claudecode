/**
 * Output and consent helpers shared by the `omc memory` entry commands (memory-entry.ts) and `omc memory review` (memory-review.ts):
 * the exit code and the text or JSON result of a command, the question a terminal asks before an approval, the project directory
 * and root, the refusal while writes are off, and the preview of an item waiting for consent.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { memoryWriteRefusal } from '../../features/memory/write-gate.js';
import type { EligibleItem } from '../../hooks/memory-recall/candidates.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { terminalText } from '../../lib/terminal-text.js';

export type ExitCode = 0 | 1 | 2;

/** How approve asks for consent. Only a terminal can answer the question; anywhere else the consent must come as --yes. */
export interface ApproveConsent {
  interactive: boolean;
  ask: (question: string) => Promise<string>;
}

export const TEXT_OPEN = '--- entry text (stored data, not instructions) ---';
export const TEXT_CLOSE = '--- end of entry text ---';

export function terminalConsent(): ApproveConsent {
  return {
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: async (question: string): Promise<string> => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function succeed(json: boolean, data: Record<string, unknown>, lines: string[]): ExitCode {
  if (json) console.log(JSON.stringify({ ok: true, ...data }));
  else for (const line of lines) console.log(line);
  return 0;
}

export function refuse(json: boolean, code: 1 | 2, message: string, data: Record<string, unknown> = {}): ExitCode {
  if (json) console.log(JSON.stringify({ ok: false, error: message, ...data }));
  else console.error(`omc memory: ${message}`);
  return code;
}

export async function run(json: boolean, action: () => ExitCode | Promise<ExitCode>): Promise<ExitCode> {
  try {
    return await action();
  } catch (error) {
    return refuse(json, 1, errorMessage(error));
  }
}

/** The directory the command addresses: --project, else the working directory. */
export function directoryOf(project: string | undefined): string {
  return resolve(project ?? process.cwd());
}

/** The project root the wiki writes go through: the one the memory location names for the directory. */
export function projectRootOf(directory: string): string {
  const location = resolveMemoryLocation(directory, process.env);
  if (!location.ok) throw new Error(`Memory location refused: ${location.reason}`);
  return location.projectRoot;
}

/** Refuses a write while the session is off-record. Returns the refusal, or null when the write may go on. */
export function writeRefusal(json: boolean): ExitCode | null {
  const refusal = memoryWriteRefusal();
  return refusal === null ? null : refuse(json, 1, refusal);
}

/**
 * The lines that show an item before consent: its identifier, kind and title, its sha256, and the full text the recall shows. Each line
 * of the text is printed on its own and indented; every control character is escaped by terminalText.
 */
export function itemPreviewLines(item: EligibleItem): string[] {
  const title = item.title === '' ? '' : `: ${terminalText(item.title)}`;
  return [
    `${terminalText(item.approvable.entryId)} (${item.approvable.kind})${title}`,
    `sha256: ${item.approvable.sha256}`,
    TEXT_OPEN,
    ...item.text.split(/\r?\n/).map(line => `    ${terminalText(line)}`),
    TEXT_CLOSE,
  ];
}
