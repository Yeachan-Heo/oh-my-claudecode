/** Types of delivery-check.mjs (the TypeScript sources import it). */

export type DeliveryVerdictName = 'accepted' | 'pending' | 'repair' | 'refused';

export interface DeliveryVerdict {
  verdict: DeliveryVerdictName;
  reason: string;
}

/** Milliseconds the check may run: OMC_DELIVERY_CHECK_TIMEOUT_S, default 300 s, capped at 540 s. */
export function deliveryCheckTimeoutMs(env?: NodeJS.ProcessEnv): number;

/** Reason text with control characters removed, cut to 400 characters. */
export function sanitizeReason(text: unknown): string;

/** Null when the script may run, otherwise the reason it may not. */
export function validateCheckPath(scriptPath: string, cwd: string): string | null;

/** The request the check receives on stdin. */
export function buildRequest(options: { stage: string; cwd: string; args: string[] }): Record<string, unknown>;

/** Runs the configured check for one stage. Every failure is a `refused` verdict. */
export function runDeliveryCheck(options: {
  stage: string;
  cwd: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}): DeliveryVerdict;
