/**
 * `omc doctor policy`: the findings of `.omc/policy.jsonc` as a report. It exits 0 also with findings: it reports drift
 * and does not gate, and a plugin does not enforce single calls (extensions/policy/README.md). Repairs are `omc policy fix`.
 * Exit codes: 0 report written, 2 error (an unreadable file).
 */

import { resolve } from 'path';
import type { EvidenceOptions } from '../../policy/evidence.js';
import type { OmcStateSource } from '../../policy/omc-state.js';
import { POLICY_RELATIVE_PATH } from '../../policy/schema.js';
import { evaluatePolicyState } from '../../policy/state.js';
import { printFindings } from './policy.js';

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
export function doctorPolicyCommand(options: DoctorPolicyOptions): number {
  try {
    const cwd = resolve(options.cwd ?? process.cwd());
    const state = evaluatePolicyState(cwd, options.evidence, { omc: options.omc });
    if (state === null) {
      if (options.json) console.log(JSON.stringify({ ok: true, status: 'no-policy' }, null, 2));
      else console.log(`policy: no ${POLICY_RELATIVE_PATH} in this directory, nothing to report`);
      return 0;
    }
    if (options.json) {
      const clean = state.findings.length === 0;
      console.log(JSON.stringify({ ok: clean, status: clean ? 'clean' : 'findings', findings: state.findings }, null, 2));
    } else {
      printFindings(state.findings, false);
    }
    return 0;
  } catch (error) {
    console.error(`doctor policy: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
