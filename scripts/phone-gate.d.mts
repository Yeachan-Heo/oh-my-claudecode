/** Types of the phone session hook (scripts/phone-gate.mjs), used by src/phone. */

/**
 * The kinds of a refused action: an irreversible one, opening the phone's key file, or an inner command (run by a shell or a
 * remote host) that cannot be read.
 */
export type IrreversibleKind = 'message' | 'payment' | 'delete' | 'production' | 'publish' | 'secrets' | 'unreadable';

/** The kind of a refused action of a tool call, or null when the call may run. `secretsFile` is the path of the key file. */
export function classifyIrreversible(
  call?: { toolName?: string; toolInput?: unknown },
  secretsFile?: string | null,
): IrreversibleKind | null;

/** Runs one gate with its arguments (`irreversible` or `incoming`). Returns the hook output, or null for no decision. */
export function runPhoneGate(
  args: string[],
  input: Record<string, unknown> | null,
  env?: NodeJS.ProcessEnv,
): Record<string, unknown> | null;
