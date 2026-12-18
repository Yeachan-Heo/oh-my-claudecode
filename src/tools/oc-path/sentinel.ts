/**
 * Refusal of values that carry the masking marker, so a masked secret cannot be written back into a file.
 * Ported from openclaw extensions/oc-path/src/oc-path/sentinel.ts (MIT License, Copyright openclaw contributors).
 * The marker is the one the secret mask writes (scripts/lib/jev-state-mask.mjs, MASKED_VALUE).
 */

export const REDACTED_SENTINEL = "***";

export class OcEmitSentinelError extends Error {
  constructor(path: string) {
    super(`emit refused to write "${REDACTED_SENTINEL}" sentinel literal at ${path}`);
    this.name = "OcEmitSentinelError";
  }
}

export function guardSentinel(value: unknown, ocPath: string | (() => string)): void {
  if (typeof value === "string" && value.includes(REDACTED_SENTINEL)) {
    throw new OcEmitSentinelError(typeof ocPath === "function" ? ocPath() : ocPath);
  }
}
