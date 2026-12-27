/** One result of a policy check. The matched value is never copied into a finding; `ocPath` names where it sits. */
export interface PolicyFinding {
  checkId: string;
  message: string;
  /** Path of the value in its source: `<source>:<dotted path>`, for example `settings.local:permissions.defaultMode`. */
  ocPath: string;
  /** What to do about it; never empty. */
  fixHint: string;
}

/** The level of a finding: an error, or a warning that the reader should look at. Both fail `omc policy check`; `--severity-min error` hides the warnings. */
export type FindingSeverity = 'error' | 'warn';

// The checks that report a warning. Every other check reports an error.
const WARN_CHECKS: ReadonlySet<string> = new Set(['policy/sandbox-allowlist-missing']);

export function severityOf(finding: PolicyFinding): FindingSeverity {
  return WARN_CHECKS.has(finding.checkId) ? 'warn' : 'error';
}

export function isFindingSeverity(value: string): value is FindingSeverity {
  return value === 'error' || value === 'warn';
}
