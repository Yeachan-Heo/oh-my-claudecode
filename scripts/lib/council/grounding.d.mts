/**
 * Types for scripts/lib/council/grounding.mjs.
 */

export interface CouncilSource {
  name: string;
  text: string;
  doc: boolean;
}

export interface GroundingOptions {
  quoteVerify?: boolean;
  requireGroundedApprove?: boolean;
}

export type GroundingStatus = 'valid-grounded' | 'valid-unverified' | 'invalid-ungrounded' | 'blind';

export interface GroundingResult {
  status: GroundingStatus;
  reason?: string;
  quotes: { verified: number; failed: number };
}

export function sourceFromFile(name: string, text: string): CouncilSource;

export function verifyGrounding(
  text: string,
  evidence: { sources?: CouncilSource[] },
  options?: GroundingOptions,
): GroundingResult;
