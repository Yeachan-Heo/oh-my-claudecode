/**
 * Runs `omc factcheck --claims <file>`. Exit code 0 for PASS and WARN, 1 for FAIL, an unreadable file or a log that cannot be written.
 */
export declare function factcheckClaimsCommand(claimsPath: string): number;
/**
 * Runs `omc factcheck readiness`. Exit code 0 when the log is ready or the sentinel guard is off, 1 when it is not ready.
 */
export declare function factcheckReadinessCommand(): number;
