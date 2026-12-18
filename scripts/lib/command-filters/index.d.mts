// Loosely typed: the registry is exercised with invalid input by its tests.
export interface CommandFilter {
  id: string;
  match: RegExp;
  apply: (text: string) => string;
  fixtures: Array<{ file: string; command: string }>;
}

export function registerCommandFilter(filter: any): void;
export function filterFor(command: string): { id: string; apply: (text: string) => string } | null;
export function commandFilters(): CommandFilter[];
export function runCommandFilter(command: string, text: string): { id: string; text: string } | null;
