/** Types of the phone session hook (scripts/phone-gate.mjs), used by src/phone. */

/** The kinds of an irreversible action. */
export type IrreversibleKind = 'message' | 'payment' | 'delete' | 'production' | 'publish';

/** The kind of an irreversible action of a tool call, or null when the call is not one. */
export function classifyIrreversible(call?: { toolName?: string; toolInput?: unknown }): IrreversibleKind | null;

/** Runs one gate with its arguments (`irreversible` or `incoming`). Returns the hook output, or null for no decision. */
export function runPhoneGate(
  args: string[],
  input: Record<string, unknown> | null,
  env?: NodeJS.ProcessEnv,
): Record<string, unknown> | null;
