import { resolve } from 'node:path';
import {
  attestPlan,
  checkPlanAttestation,
  clearAttestation,
  PlanAttestTargetError,
  resolveAttestTarget,
  showAttestation,
} from '../../planning/attest.js';

export interface PlanAttestOptions {
  file?: string;
  checkboxOnly?: boolean;
  show?: boolean;
  clear?: boolean;
  target?: string;
}

export interface PlanAttestRun {
  exitCode: number;
  output: string;
}

/**
 * `omc plan attest [file] [--checkbox-only] [--show | --clear | --target <selector>]`.
 * Without a file or `--target` the plan is the only PRD under `.omc/plans/`. Usage and selector errors exit 2.
 */
export function runPlanAttest(options: PlanAttestOptions, cwd: string): PlanAttestRun {
  const operations = [options.show === true, options.clear === true, options.target !== undefined].filter(Boolean).length;
  if (operations > 1) return { exitCode: 2, output: 'choose one operation: --show, --clear or --target' };
  if (options.target !== undefined && options.file !== undefined) {
    return { exitCode: 2, output: 'give a file or --target, not both' };
  }
  if ((options.show === true || options.clear === true) && options.checkboxOnly === true) {
    return { exitCode: 2, output: '--checkbox-only applies to attest only' };
  }

  let path: string;
  try {
    path = options.file !== undefined ? resolve(cwd, options.file) : resolveAttestTarget(options.target, cwd);
  } catch (error) {
    if (error instanceof PlanAttestTargetError) return { exitCode: 2, output: error.message };
    return { exitCode: 1, output: errorMessage(error) };
  }

  try {
    if (options.show === true) {
      const entry = showAttestation(path, cwd);
      const lines = [`${path}: ${checkPlanAttestation(path, cwd)}`];
      if (entry !== undefined) lines.push(`attested ${entry.mode} sha256 ${entry.sha256} at ${entry.attestedAt}`);
      return { exitCode: 0, output: lines.join('\n') };
    }
    if (options.clear === true) {
      const removed = clearAttestation(path, cwd);
      return { exitCode: 0, output: removed ? `cleared ${path}` : `no attested version of ${path}` };
    }
    const entry = attestPlan(path, { checkboxOnly: options.checkboxOnly === true, root: cwd });
    return { exitCode: 0, output: `attested ${path} (${entry.mode}, sha256 ${entry.sha256.slice(0, 8)})` };
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) };
  }
}

export function planAttestCommand(options: PlanAttestOptions): void {
  const run = runPlanAttest(options, process.cwd());
  if (run.exitCode === 0) {
    console.log(run.output);
  } else {
    console.error(run.output);
    process.exitCode = run.exitCode;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
