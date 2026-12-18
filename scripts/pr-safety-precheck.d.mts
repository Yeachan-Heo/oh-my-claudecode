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
