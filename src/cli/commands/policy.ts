/**
 * `omc policy`: the reviewed posture in `.omc/policy.jsonc` checked against the Claude Code configuration.
 * Exit codes: 0 clean, 1 findings, 2 error (a missing policy file, an unreadable file or a command-line error).
 */

import { Command } from 'commander';
import { join, resolve } from 'path';
import { clearSecurityConfigCache, getSecurityConfig } from '../../lib/security-config.js';
import { checkPolicy } from '../../policy/check.js';
import { comparePolicies } from '../../policy/compare.js';
import { collectEvidence, type EvidenceOptions } from '../../policy/evidence.js';
import { POLICY_RELATIVE_PATH, readPolicyFile } from '../../policy/schema.js';
import type { PolicyFinding } from '../../policy/types.js';

export interface PolicyCheckOptions {
  /** Directory the policy file and the repository files are resolved against; the current directory by default. */
  cwd?: string;
  json?: boolean;
  /** Locations of the configuration files; the defaults are the real ones (tests point them into a temporary root). */
  evidence?: EvidenceOptions;
}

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

/** Runs `omc policy check` and prints the findings. Returns the exit code. An invalid policy file gives only its own findings. */
export function policyCheckCommand(options: PolicyCheckOptions): number {
  try {
    const cwd = resolve(options.cwd ?? process.cwd());
    const file = readPolicyFile(join(cwd, POLICY_RELATIVE_PATH));
    if (!file.exists) {
      console.error(`policy: no ${POLICY_RELATIVE_PATH} in this directory`);
      return 2;
    }
    const findings = file.policy === null
      ? file.findings
      : checkPolicy(file.policy, collectEvidence({ cwd, ...options.evidence }), { security: omcSecurity });
    printFindings(findings, options.json);
    return findings.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`policy: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

export interface PolicyCompareOptions {
  cwd?: string;
  /** Base policy file, relative to `cwd` or absolute. */
  base: string;
  /** Policy file to compare; `.omc/policy.jsonc` by default. */
  file?: string;
}

/**
 * Runs `omc policy compare` and prints the findings. Exit codes: 0 the file conforms, 1 it does not (also when the file
 * itself is invalid), 2 error (a missing or invalid base policy, or a missing file).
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
  return policy;
}
