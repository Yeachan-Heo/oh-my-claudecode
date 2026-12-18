/**
 * The `omc ci-evidence` commands. Each returns its exit code: 0 on success, 2 on a refused input (no output file is
 * written then). The commands run only when the owner types them; nothing calls them from a hook.
 */

import { sealBundle } from './bundle.js';
import { CiEvidenceError } from './canonical.js';
import { collectCiBundle } from './collect.js';
import { writeOwnerOnlyFile } from './files.js';
import { readCiPolicy } from './policy.js';

export type CiEvidenceLog = (line: string) => void;

const defaultLog: CiEvidenceLog = (line) => console.error(line);

function positiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new CiEvidenceError(`${flag} must be a positive integer`);
  }
  return parsed;
}

function report(log: CiEvidenceLog, command: string, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  log(`omc ci-evidence ${command}: ${message}`);
  return 2;
}

export interface CollectOptions {
  policyPath: string;
  run: string;
  attempt: string;
  outPath: string;
  /** Time the result age is measured from; the current time by default. */
  now?: number;
  log?: CiEvidenceLog;
}

/** `omc ci-evidence collect`: writes the canonical evidence bundle of one passing push run. */
export function ciEvidenceCollect(options: CollectOptions): number {
  const log = options.log ?? defaultLog;
  try {
    const policy = readCiPolicy(options.policyPath);
    const run = positiveInteger(options.run, '--run');
    const attempt = positiveInteger(options.attempt, '--attempt');
    const text = sealBundle(collectCiBundle(policy, run, attempt, options.now ?? Date.now()));
    writeOwnerOnlyFile(options.outPath, text);
    return 0;
  } catch (error) {
    return report(log, 'collect', error);
  }
}
