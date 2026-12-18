/**
 * `omc compress` - the rules file of the tool-result compression (scripts/lib/compress-rules.mjs).
 *
 * `rules validate` checks the user file and the project file (exit 1 on the first error). `rules explain <command>` prints the
 * rule that a Bash command matches, as the hook applies it. `trust` stores the sha256 of the project file, so its rules apply.
 * Each command reads the project file under the working directory (or the given `cwd`) and the user file under the user
 * config directory, and returns the exit code.
 */

import { existsSync } from 'node:fs';
import {
  findCompressRule,
  loadCompressRules,
  readRulesFile,
  ruleFilePaths,
  trustRuleFile,
  type RuleFilePaths,
} from '../../../scripts/lib/compress-rules.mjs';

export interface CompressCommandOptions {
  /** The project directory; the working directory when omitted. */
  cwd?: string;
}

function pathsFor(options: CompressCommandOptions): RuleFilePaths {
  return ruleFilePaths({ projectDir: options.cwd ?? process.cwd() });
}

/** `omc compress rules validate`: checks each rules file that exists. Returns 1 when one does not check. */
export function compressRulesValidateCommand(options: CompressCommandOptions = {}): number {
  const paths = pathsFor(options);
  const files: Array<[string, 'user' | 'project']> = [[paths.user, 'user'], [paths.project, 'project']];
  let present = 0;
  let failed = false;
  for (const [file, source] of files) {
    if (!existsSync(file)) continue;
    present++;
    try {
      console.log(`${file}: ${readRulesFile(file, source).length} rule(s) valid`);
    } catch (error) {
      console.error(`[omc compress] ${error instanceof Error ? error.message : String(error)}`);
      failed = true;
    }
  }
  if (present === 0) console.log('[omc compress] no rules file: none of the user or project file exists');
  return failed ? 1 : 0;
}

/** `omc compress rules explain <command>`: prints the rule that a Bash command matches. Returns 0; a missing match is not an error. */
export function compressRulesExplainCommand(command: string, options: CompressCommandOptions = {}): number {
  const { rules, notices } = loadCompressRules(pathsFor(options));
  for (const notice of notices) console.log(notice);
  const rule = findCompressRule(rules, { tool: 'Bash', command });
  if (!rule) {
    console.log(`no rule matches "${command}"; the command filters and the generic compressor apply`);
    return 0;
  }
  const action = rule.passthrough ? 'passthrough (result unchanged)' : `chain ${rule.chain.map((item) => item.label).join(', ')}`;
  console.log(`${rule.id} (${rule.file}): ${action}`);
  return 0;
}

/** `omc compress trust`: trusts the project rules file as it is now. Returns 1 when the file is missing or does not check. */
export function compressTrustCommand(options: CompressCommandOptions = {}): number {
  const paths = pathsFor(options);
  if (!existsSync(paths.project)) {
    console.error(`[omc compress] no project rules file at ${paths.project}`);
    return 1;
  }
  try {
    const { sha256 } = trustRuleFile(paths.project, paths.trust);
    console.log(`trusted ${paths.project} (sha256 ${sha256})`);
    return 0;
  } catch (error) {
    console.error(`[omc compress] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
