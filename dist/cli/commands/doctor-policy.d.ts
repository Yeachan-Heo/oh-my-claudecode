/**
 * `omc doctor policy`: the findings of `.omc/policy.jsonc` as a report. It exits 0 also with findings: it reports drift
 * and does not gate, and a plugin does not enforce single calls (extensions/policy/README.md). Repairs are `omc policy fix`.
 * Exit codes: 0 report written, 2 error (an unreadable file).
 */
import type { EvidenceOptions } from '../../policy/evidence.js';
import type { OmcStateSource } from '../../policy/omc-state.js';
export interface DoctorPolicyOptions {
    /** Directory of the repository; the current directory by default. */
    cwd?: string;
    json?: boolean;
    /** Locations of the configuration files; the defaults are the real ones. */
    evidence?: EvidenceOptions;
    /** The OMC state the team and ingress rules read; the repository's configuration by default. */
    omc?: OmcStateSource;
}
/** Runs `omc doctor policy` and prints the report. Returns the exit code. */
export declare function doctorPolicyCommand(options: DoctorPolicyOptions): number;
