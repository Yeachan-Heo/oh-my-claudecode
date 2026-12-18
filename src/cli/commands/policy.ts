/**
 * `omc policy`: the reviewed posture in `.omc/policy.jsonc` checked against the Claude Code configuration.
 * Exit codes: 0 clean, 1 findings, 2 error (a missing policy file, an unreadable file or a command-line error).
 */

import { Command } from 'commander';
import { join, resolve } from 'path';
import { clearSecurityConfigCache, getSecurityConfig } from '../../lib/security-config.js';
import { checkPolicy } from '../../policy/check.js';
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
  return policy;
}
