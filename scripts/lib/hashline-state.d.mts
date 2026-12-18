/** Types of hashline-state.mjs: the Read tag line and the record of the lines a Read showed. */

export function hashlineTagLine(displayPath: string, text: string): string;

export function recordHashlineView(options: {
  cwd: string;
  sessionId: string | undefined;
  filePath: string;
  offset?: number;
  limit?: number;
}): void;

export function forgetHashlineView(options: { cwd: string; sessionId: string | undefined; filePath: string }): void;

export function unseenLines(options: {
  cwd: string;
  sessionId: string | undefined;
  filePath: string;
  text: string;
  lines: number[];
}): number[];

export function hashlineForRead(options: {
  cwd: string;
  sessionId: string | undefined;
  displayPath: string;
  filePath: string;
  offset?: unknown;
  limit?: unknown;
}): string;
