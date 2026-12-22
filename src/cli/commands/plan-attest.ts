import { resolve } from 'node:path';
import { attestPlan } from '../../planning/attest.js';

export interface PlanAttestOptions {
  checkboxOnly?: boolean;
}

/**
 * `omc plan attest <file> [--checkbox-only]`: records the file's current text as its attested version
 * in the project's plan attestation registry. A refusal or an unreadable registry prints one line and sets exit code 1.
 */
export function planAttestCommand(file: string, options: PlanAttestOptions): void {
  try {
    const entry = attestPlan(file, { checkboxOnly: options.checkboxOnly === true, root: process.cwd() });
    console.log(`attested ${resolve(file)} (${entry.mode}, sha256 ${entry.sha256.slice(0, 8)})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
