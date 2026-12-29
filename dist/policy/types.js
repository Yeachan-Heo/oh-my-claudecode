// The checks that report a warning. Every other check reports an error.
const WARN_CHECKS = new Set(['policy/sandbox-allowlist-missing']);
export function severityOf(finding) {
    return WARN_CHECKS.has(finding.checkId) ? 'warn' : 'error';
}
export function isFindingSeverity(value) {
    return value === 'error' || value === 'warn';
}
