/**
 * `omc policy`: the reviewed posture in `.omc/policy.jsonc` checked against the Claude Code configuration.
 *
 * Exit codes: 0 clean, 1 findings (or a policy file that is not valid, or a state that differs from the accepted one),
 * 2 error (a missing policy file, an unreadable file, nothing accepted yet, or a command-line error). `watch` ends on a
 * signal with 130 (SIGINT) or 143 (SIGTERM).
 */

import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { clearSecurityConfigCache, getSecurityConfig } from '../../lib/security-config.js';
import {
  ACCEPTED_RELATIVE_PATH,
  ATTESTATION_MISMATCH_CHECK,
  attestPolicy,
  readAcceptedState,
  writeAcceptedState,
  type PolicyAttestation,
} from '../../policy/attestation.js';
import { checkPolicy } from '../../policy/check.js';
import { comparePolicies } from '../../policy/compare.js';
import { collectEvidence, type EvidenceOptions } from '../../policy/evidence.js';
import { parsePolicy, POLICY_RELATIVE_PATH, readPolicyFile } from '../../policy/schema.js';
import type { PolicyFinding } from '../../policy/types.js';

export interface PolicyCheckOptions {
  /** Directory the policy file and the repository files are resolved against; the current directory by default. */
  cwd?: string;
  json?: boolean;
  /** Locations of the configuration files; the defaults are the real ones (tests point them into a temporary root). */
  evidence?: EvidenceOptions;
}

export interface PolicyStateOptions {
  cwd?: string;
  evidence?: EvidenceOptions;
}

export interface PolicyWatchOptions extends PolicyStateOptions {
  /** One check, then exit; without it the check repeats every `intervalMs` until a signal. */
  once?: boolean;
  intervalMs?: number;
}

export interface PolicyCompareOptions {
  cwd?: string;
  /** Base policy file, relative to `cwd` or absolute. */
  base: string;
  /** Policy file to compare; `.omc/policy.jsonc` by default. */
  file?: string;
}

const DEFAULT_INTERVAL_MS = 2000;
const SIGINT_EXIT = 130;
const SIGTERM_EXIT = 143;

// The OMC security switches are read only when the policy requires one, so a check without it reads nothing extra.
function omcSecurity(): ReturnType<typeof getSecurityConfig> {
  clearSecurityConfigCache();
  return getSecurityConfig();
}

function printFindings(findings: PolicyFinding[], json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify({ ok: findings.length === 0, findings }, null, 2));
    return;
  }
  if (findings.length === 0) {
    console.log('policy: no findings');
    return;
  }
  for (const finding of findings) {
    console.log(`${finding.checkId} ${finding.ocPath}: ${finding.message}`);
    console.log(`  fix: ${finding.fixHint}`);
  }
}

interface PolicyState {
  findings: PolicyFinding[];
  attestation: PolicyAttestation;
}

/**
 * The findings and the attestation of the policy file in `cwd`, or null when there is no policy file. An invalid file
 * gives only its own findings; the attestation covers the file as written either way.
 */
function evaluate(cwd: string, evidence: EvidenceOptions | undefined): PolicyState | null {
  const path = join(cwd, POLICY_RELATIVE_PATH);
  if (!existsSync(path)) return null;
  const policyText = readFileSync(path, 'utf8');
  const parsed = parsePolicy(policyText);
  const collected = collectEvidence({ cwd, ...evidence });
  const findings = parsed.policy === null ? parsed.findings : checkPolicy(parsed.policy, collected, { security: omcSecurity });
  return { findings, attestation: attestPolicy({ policyText, evidence: collected, findings }) };
}

/** Runs `omc policy check` and prints the findings. Returns the exit code. */
export function policyCheckCommand(options: PolicyCheckOptions): number {
  try {
    const cwd = resolve(options.cwd ?? process.cwd());
    const state = evaluate(cwd, options.evidence);
    if (state === null) {
      console.error(`policy: no ${POLICY_RELATIVE_PATH} in this directory`);
      return 2;
    }
    printFindings(state.findings, options.json);
    return state.findings.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`policy: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

/**
 * Runs `omc policy accept`: stores the attestation of the current state. A state with findings is not accepted (exit 1)
 * and nothing is written.
 */
export function policyAcceptCommand(options: PolicyStateOptions): number {
  try {
    const cwd = resolve(options.cwd ?? process.cwd());
    const state = evaluate(cwd, options.evidence);
    if (state === null) {
      console.error(`policy: no ${POLICY_RELATIVE_PATH} in this directory`);
      return 2;
    }
    if (state.findings.length > 0) {
      printFindings(state.findings, false);
      console.error(`policy: not accepted, ${state.findings.length} finding(s) remain`);
      return 1;
    }
    writeAcceptedState(join(cwd, ACCEPTED_RELATIVE_PATH), state.attestation, new Date());
    console.log(`policy: accepted ${ACCEPTED_RELATIVE_PATH}`);
    return 0;
  } catch (error) {
    console.error(`policy: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

/** One comparison of the current state with the accepted one: the exit code and the lines to print. */
function compareWithAccepted(options: PolicyStateOptions): { code: number; lines: string[] } {
  const cwd = resolve(options.cwd ?? process.cwd());
  const state = evaluate(cwd, options.evidence);
  if (state === null) return { code: 2, lines: [`policy: no ${POLICY_RELATIVE_PATH} in this directory`] };
  const accepted = readAcceptedState(join(cwd, ACCEPTED_RELATIVE_PATH));
  if (accepted === null) {
    return { code: 2, lines: [`policy: nothing accepted yet; run omc policy accept`] };
  }
  if (accepted.attestationHash === state.attestation.attestationHash) return { code: 0, lines: [] };
  return {
    code: 1,
    lines: [
      `${ATTESTATION_MISMATCH_CHECK} ${ACCEPTED_RELATIVE_PATH}: the configuration differs from the accepted state`,
      '  fix: review the change, then run omc policy accept',
    ],
  };
}

/**
 * Runs `omc policy watch`. With `once`, one comparison and its exit code. Otherwise the comparison repeats every
 * interval and prints each change of result, until SIGINT (130) or SIGTERM (143).
 */
export async function policyWatchCommand(options: PolicyWatchOptions): Promise<number> {
  try {
    if (options.once) {
      const result = compareWithAccepted(options);
      for (const line of result.lines) console.log(line);
      return result.code;
    }
    const interval = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    // A holder, because signal handlers set the exit code outside the loop's control flow.
    const loop: { stopped: number | null; wake?: () => void } = { stopped: null };
    const stop = (code: number) => () => {
      loop.stopped = code;
      loop.wake?.();
    };
    const onInt = stop(SIGINT_EXIT);
    const onTerm = stop(SIGTERM_EXIT);
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    try {
      let last: number | null = null;
      while (loop.stopped === null) {
        const result = compareWithAccepted(options);
        if (result.code !== last) {
          for (const line of result.lines) console.log(line);
          last = result.code;
        }
        await new Promise<void>((resolveTick) => {
          const timer = setTimeout(resolveTick, interval);
          loop.wake = () => {
            clearTimeout(timer);
            resolveTick();
          };
        });
        loop.wake = undefined;
      }
      return loop.stopped;
    } finally {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    }
  } catch (error) {
    console.error(`policy: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

/**
 * Runs `omc policy compare`: 0 when the file is at least as strict as the base, 1 when it is weaker or missing a
 * requirement (also when the file itself is invalid), 2 on error (a missing or invalid base, or a missing file).
 */
export function policyCompareCommand(options: PolicyCompareOptions): number {
  try {
    const cwd = resolve(options.cwd ?? process.cwd());
    const base = readPolicyFile(resolve(cwd, options.base));
    if (!base.exists) {
      console.error(`policy: no base policy at ${options.base}`);
      return 2;
    }
    if (base.policy === null) {
      printFindings(base.findings, false);
      return 2;
    }
    const file = readPolicyFile(resolve(cwd, options.file ?? POLICY_RELATIVE_PATH));
    if (!file.exists) {
      console.error(`policy: no ${options.file ?? POLICY_RELATIVE_PATH} to compare`);
      return 2;
    }
    const findings = file.policy === null ? file.findings : comparePolicies(base.policy, file.policy);
    printFindings(findings, false);
    return findings.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`policy: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

/**
 * The `omc policy` command group. A usage error (an unknown option or command) exits 2: the handler remaps the exit
 * code and rethrows, and the program parse wrapper in cli/index.ts turns the rethrown CommanderError into the exit
 * code. The handler is set before the subcommands are added so that they inherit it.
 */
export function buildPolicyCommand(): Command {
  const policy = new Command('policy');
  policy
    .description('Check the Claude Code configuration against the reviewed policy in .omc/policy.jsonc')
    .exitOverride((error) => {
      error.exitCode = error.exitCode === 0 ? 0 : 2;
      throw error;
    });
  policy
    .command('check')
    .description('Report where the configuration departs from the policy (exit 0 clean, 1 findings, 2 error)')
    .option('--json', 'Output as JSON')
    .action((options: { json?: boolean }) => {
      process.exitCode = policyCheckCommand({ json: options.json });
    });
  policy
    .command('compare')
    .description('Check that a policy file is at least as strict as a base policy (exit 0 conforms, 1 weaker or invalid, 2 error)')
    .argument('<base>', 'Base policy file')
    .argument('[file]', 'Policy file to compare (default: .omc/policy.jsonc)')
    .action((base: string, file: string | undefined) => {
      process.exitCode = policyCompareCommand({ base, file });
    });
  policy
    .command('accept')
    .description('Store the attestation of the current state in .omc/policy-accepted.json (only when there are no findings)')
    .action(() => {
      process.exitCode = policyAcceptCommand({});
    });
  policy
    .command('watch')
    .description('Report when the configuration differs from the accepted state (exit 0 same, 1 differs, 2 error)')
    .option('--once', 'Check once and exit, for CI')
    .option('--interval-ms <ms>', 'Milliseconds between checks', String(DEFAULT_INTERVAL_MS))
    .action(async (options: { once?: boolean; intervalMs: string }) => {
      const intervalMs = Number(options.intervalMs);
      if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
        console.error('policy: --interval-ms must be a positive whole number of milliseconds');
        process.exitCode = 2;
        return;
      }
      process.exitCode = await policyWatchCommand({ once: options.once, intervalMs });
    });
  return policy;
}
