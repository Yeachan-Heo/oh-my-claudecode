/**
 * `omc policy`: the reviewed posture in `.omc/policy.jsonc` checked against the Claude Code configuration.
 *
 * Exit codes: 0 clean, 1 findings (or a policy file that is not valid, or a state that differs from the accepted one),
 * 2 error (a missing policy file, an unreadable file, nothing accepted yet, or a command-line error). `watch` ends on a
 * signal with 130 (SIGINT) or 143 (SIGTERM).
 */

import { Command } from 'commander';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getSecurityConfig } from '../../lib/security-config.js';
import { CANONICAL_TEAM_ROLES } from '../../shared/types.js';
import { ACCEPTED_RELATIVE_PATH, writeAcceptedState } from '../../policy/attestation.js';
import { checkPolicy } from '../../policy/check.js';
import { collectEvidence, type EvidenceOptions, type JsonObject } from '../../policy/evidence.js';
import { applyFixChanges, describeChange, LOCAL_SETTINGS_RELATIVE_PATH, planFixes } from '../../policy/fix.js';
import type { OmcStateSource } from '../../policy/omc-state.js';
import { comparePolicyFiles } from '../../policy/scopes.js';
import { compareWithAccepted, evaluatePolicyState } from '../../policy/state.js';
import { POLICY_RELATIVE_PATH, readPolicyFile } from '../../policy/schema.js';
import { isFindingSeverity, severityOf, type FindingSeverity, type PolicyFinding } from '../../policy/types.js';

export interface PolicyCheckOptions {
  /** Directory the policy file and the repository files are resolved against; the current directory by default. */
  cwd?: string;
  json?: boolean;
  /** Locations of the configuration files; the defaults are the real ones (tests point them into a temporary root). */
  evidence?: EvidenceOptions;
  /** The team role to check: its scopes, its worker profile and its provider. */
  role?: string;
  /** The lowest level shown: `error` hides the warnings, and the default `warn` shows every finding. */
  severityMin?: FindingSeverity;
  /** The OMC state that the team and ingress rules read; the repository's configuration by default. */
  omc?: OmcStateSource;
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

export interface PolicyFixOptions {
  cwd?: string;
  /** Write the repairs; without it the command only lists them. */
  apply?: boolean;
  evidence?: EvidenceOptions;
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

/** Prints findings as JSON, or as one line per finding with its fix hint. */
export function printFindings(findings: PolicyFinding[], json: boolean | undefined): void {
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

/** Runs `omc policy check` and prints the findings. Returns the exit code. */
export function policyCheckCommand(options: PolicyCheckOptions): number {
  try {
    if (options.role !== undefined && !(CANONICAL_TEAM_ROLES as readonly string[]).includes(options.role)) {
      console.error(`policy: unknown role "${options.role}"; use one of: ${CANONICAL_TEAM_ROLES.join(', ')}`);
      return 2;
    }
    const cwd = resolve(options.cwd ?? process.cwd());
    const state = evaluatePolicyState(cwd, options.evidence, { role: options.role, omc: options.omc });
    if (state === null) {
      console.error(`policy: no ${POLICY_RELATIVE_PATH} in this directory`);
      return 2;
    }
    const shown = options.severityMin === 'error'
      ? state.findings.filter((finding) => severityOf(finding) === 'error')
      : state.findings;
    printFindings(shown, options.json);
    return shown.length === 0 ? 0 : 1;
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
    const state = evaluatePolicyState(cwd, options.evidence);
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

/**
 * Runs `omc policy watch`. With `once`, one comparison and its exit code. Otherwise the comparison repeats every
 * interval and prints each change of result, until SIGINT (130) or SIGTERM (143).
 */
export async function policyWatchCommand(options: PolicyWatchOptions): Promise<number> {
  const cwd = resolve(options.cwd ?? process.cwd());
  try {
    if (options.once) {
      const result = compareWithAccepted(cwd, options.evidence);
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
      let last: string | null = null;
      while (loop.stopped === null) {
        const result = compareWithAccepted(cwd, options.evidence);
        // A different drift can keep the code and the lines, so the attestation hash is part of the comparison.
        const key = JSON.stringify([result.code, result.attestationHash ?? null, result.lines]);
        if (key !== last) {
          for (const line of result.lines) console.log(line);
          last = key;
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
 * Runs `omc policy fix`. Lists the narrowing repairs; with `apply` writes them to .claude/settings.local.json (the only
 * file it writes) and checks again. Exit codes: 0 no finding remains, 1 findings remain (after a dry run, the repairs
 * are still pending), 2 error.
 */
export function policyFixCommand(options: PolicyFixOptions): number {
  try {
    const cwd = resolve(options.cwd ?? process.cwd());
    const file = readPolicyFile(join(cwd, POLICY_RELATIVE_PATH));
    if (!file.exists) {
      console.error(`policy: no ${POLICY_RELATIVE_PATH} in this directory`);
      return 2;
    }
    if (file.policy === null) {
      printFindings(file.findings, false);
      return 1;
    }
    const evidence = collectEvidence({ cwd, ...options.evidence });
    const findings = checkPolicy(file.policy, evidence, { security: () => getSecurityConfig(cwd) });
    const plan = planFixes(file.policy, findings, evidence);
    for (const change of plan.changes) console.log(`fix: ${describeChange(change)} in ${LOCAL_SETTINGS_RELATIVE_PATH}`);
    if (plan.manual.length > 0) printFindings(plan.manual, false);
    if (plan.changes.length === 0 && plan.manual.length === 0) {
      console.log('policy fix: nothing to repair');
      return 0;
    }
    if (!options.apply) {
      console.log('policy fix: dry run, nothing written (add --apply to write the repairs)');
      return 1;
    }
    if (plan.changes.length > 0) {
      const localPath = join(cwd, LOCAL_SETTINGS_RELATIVE_PATH);
      const existing: unknown = existsSync(localPath) ? JSON.parse(readFileSync(localPath, 'utf8')) : {};
      if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) {
        console.error(`policy: ${LOCAL_SETTINGS_RELATIVE_PATH} must hold a JSON object; nothing was written`);
        return 2;
      }
      mkdirSync(dirname(localPath), { recursive: true });
      atomicWriteJsonSync(localPath, applyFixChanges(existing as JsonObject, plan.changes));
      console.log(`policy fix: wrote ${LOCAL_SETTINGS_RELATIVE_PATH}`);
    }
    const remaining = evaluatePolicyState(cwd, options.evidence)?.findings ?? [];
    printFindings(remaining, false);
    return remaining.length === 0 ? 0 : 1;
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
    const findings = file.policy === null ? file.findings : comparePolicyFiles(base.policy, file.policy);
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
    .option('--role <role>', 'Check the scopes and the worker profile of one team role')
    .option('--severity-min <level>', 'Show findings at this level or above: error or warn (default warn)')
    .action((options: { json?: boolean; role?: string; severityMin?: string }) => {
      const severityMin = options.severityMin;
      if (severityMin !== undefined && !isFindingSeverity(severityMin)) {
        console.error(`policy: --severity-min must be error or warn, not "${severityMin}"`);
        process.exitCode = 2;
        return;
      }
      process.exitCode = policyCheckCommand({ json: options.json, role: options.role, severityMin });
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
    .command('fix')
    .description('Narrow the configuration to the policy; lists the repairs, and writes .claude/settings.local.json only with --apply')
    .option('--apply', 'Write the repairs (default: dry run)')
    .action((options: { apply?: boolean }) => {
      process.exitCode = policyFixCommand({ apply: options.apply === true });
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
