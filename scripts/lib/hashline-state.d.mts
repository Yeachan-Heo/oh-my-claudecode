/** Types of hashline-state.mjs: the Read tag line and the check of long lines. */

export function hashlineTagLine(displayPath: string, text: string): string;

export function unseenLines(options: { text: string; lines: number[] }): number[];

export function hashlineForRead(options: { displayPath: string; filePath: string }): string;
