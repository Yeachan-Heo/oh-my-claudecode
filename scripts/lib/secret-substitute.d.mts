export interface RewriteOptions {
  dir?: string;
  now?: number;
}

/** `{ command }` with the markers replaced, `{ deny }` with the reason, or null when the command has no marker. */
export type RewriteResult = { command: string; deny?: undefined } | { deny: string; command?: undefined } | null;

export function hasSecretMarker(command: unknown): boolean;
export function denyModelSecretGet(command: unknown): string | null;
export function hostsIn(command: string): string[];
export function rewriteSecretCommand(command: string, options?: RewriteOptions): RewriteResult;
export function unwrapSecretProxy(command: string): string;
export function secretStoreDenial(
  toolName: string,
  toolInput: unknown,
  options?: { dir?: string; cwd?: string },
): string | null;
