/**
 * Types of scripts/lib/shell-wrappers.mjs (the part the session commands read).
 */

/** The options of one wrapper: val lists the options that take a value, skip the operands after the options. */
export interface WrapperSpec {
  val: string[];
  skip?: number;
  assign?: boolean;
  opt?: string;
}

/** Wrappers that run another command (env, sudo, nice, timeout, ...), keyed by their name. */
export const DEV_WRAPPERS: Record<string, WrapperSpec>;

/** True when the option a takes its value in the next word, given the options val of a wrapper. */
export function wrapperTakesValue(val: string[], a: string): boolean;
