/** Declarations of the state-lock helpers that the TypeScript side imports (state-lock.mjs). */

export interface StateFileLockOutcome {
  acquired: boolean;
  value?: unknown;
  callbackRan?: boolean;
}

export function withStateFileLockSync(
  filePath: string,
  callback: () => unknown,
  requireExclusive?: boolean,
  attempts?: number,
  busyTimeoutMs?: number,
  processProbeTimeoutMs?: number,
  overallTimeoutMs?: number,
): StateFileLockOutcome;

export function withStateFileLockAtPathSync(
  lockPath: string,
  callback: () => unknown,
  requireExclusive?: boolean,
  attempts?: number,
  busyTimeoutMs?: number,
  processProbeTimeoutMs?: number,
  overallTimeoutMs?: number,
): StateFileLockOutcome;
