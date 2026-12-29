export const SENSITIVE_DIFF_PATTERNS: [string, RegExp][];

export const AMBIENT_CREDENTIAL_PATTERNS: [string, RegExp][];

export const CAT_ENV_SUBSTITUTION: RegExp;

export const SECRET_VALUE_PATTERNS: [string, RegExp][];

export const PROMPT_INJECTION_PATTERNS: [string, RegExp][];

export function hasUrlCredentials(text: string): boolean;

export interface PrSafetyPr {
  headRefOid?: unknown;
  title?: unknown;
  body?: unknown;
}

export interface PrSafetyResult {
  decision: 'allow_triage' | 'manual_required';
  head_sha: string;
  reason_codes: string[];
}

export function assessPullRequestSafety(input: {
  pr: PrSafetyPr;
  diff?: string;
  trustedAuthor?: boolean;
  diffTruncated?: boolean;
  metadataUnavailable?: boolean;
}): PrSafetyResult;

export interface PrPrecheckResult extends PrSafetyResult {
  cross_repository: boolean;
}

export function runPrSafetyPrecheck(input: { pr: string | number; repo?: string }): Promise<PrPrecheckResult>;

export function renderPrecheck(result: PrPrecheckResult): string;
