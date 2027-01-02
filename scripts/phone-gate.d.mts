/** Types of the phone session hook (scripts/phone-gate.mjs), used by src/phone. */

/**
 * The kinds of an irreversible action: a message, a payment, a delete, a stop of production, a publish. Opening the phone's
 * key file is 'secrets'; an inner command (run by a shell or a remote host) that cannot be read is 'unreadable'.
 */
export type IrreversibleKind = 'message' | 'payment' | 'delete' | 'production' | 'publish' | 'secrets' | 'unreadable';

/**
 * The kinds the owner is asked about by phone, mapped to the name the voice process gives each (KINDS in
 * scripts/phone/consent.py). Every other refused kind is refused outright.
 */
export const ASKED_KINDS: ReadonlyMap<string, string>;

/** The kind of a refused action of a tool call, or null when the call may run. `secretsFile` is the path of the key file. */
export function classifyIrreversible(
  call?: { toolName?: string; toolInput?: unknown },
  secretsFile?: string | null,
): IrreversibleKind | null;

/** The kind the irreversible gate reads from a call, or null for a call that may run. A call it cannot read is 'unreadable'. */
export function irreversibleKind(
  input: Record<string, unknown> | null,
  env?: NodeJS.ProcessEnv,
): IrreversibleKind | null;

/** Runs one gate with its arguments (`irreversible` or `incoming`). Returns the hook output, or null for no decision. */
export function runPhoneGate(
  args: string[],
  input: Record<string, unknown> | null,
  env?: NodeJS.ProcessEnv,
): Record<string, unknown> | null;
