/**
 * `omc delegate`: permission levels for a delegate agent (a service account reached through an MCP server). `init` writes
 * `.omc/delegate.jsonc` and prints the permission rules to paste into the settings; `check` reports the conditions of
 * level 3. The guard that enforces the file runs only with OMC_DELEGATE=1.
 *
 * Exit codes: 0 ok, 1 a level 3 condition is missing (check only), 2 error.
 */

import { Command } from 'commander';
import { resolve } from 'path';
import { checkDelegate } from '../../delegate/check.js';
import { initDelegateFile } from '../../delegate/init.js';
import { DELEGATE_CONFIG_RELATIVE_PATH } from '../../delegate/schema.js';
import type { EvidenceOptions } from '../../policy/evidence.js';

export interface DelegateInitCommandOptions {
  cwd?: string;
  level: number;
  read?: string[];
  draft?: string[];
  send?: string[];
  admin?: string[];
  hardBlock?: string[];
}

/** Runs `omc delegate init`: writes the file and prints the permission rules as JSON. Returns the exit code. */
export function delegateInitCommand(options: DelegateInitCommandOptions): number {
  try {
    const result = initDelegateFile({
      cwd: resolve(options.cwd ?? process.cwd()),
      level: options.level,
      read: options.read,
      draft: options.draft,
      send: options.send,
      admin: options.admin,
      hardBlock: options.hardBlock,
    });
    console.log(JSON.stringify({ permissions: result.permissions }, null, 2));
    console.error(`delegate: wrote ${DELEGATE_CONFIG_RELATIVE_PATH}; paste the permissions above into your settings (OMC does not edit them)`);
    return 0;
  } catch (error) {
    console.error(`delegate: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

export interface DelegateCheckCommandOptions {
  cwd?: string;
  evidence?: EvidenceOptions;
}

/** Runs `omc delegate check`: prints the report as JSON. Returns the exit code. */
export function delegateCheckCommand(options: DelegateCheckCommandOptions): number {
  try {
    const report = checkDelegate({ cwd: resolve(options.cwd ?? process.cwd()), evidence: options.evidence });
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  } catch (error) {
    console.error(`delegate: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** The `omc delegate` command group. */
export function buildDelegateCommand(): Command {
  const delegate = new Command('delegate')
    .description('Permission levels for a delegate agent: init writes .omc/delegate.jsonc, check reports its level 3 conditions');
  delegate
    .command('init')
    .description('Write .omc/delegate.jsonc and print the permission rules to paste into your settings')
    .option('--level <n>', 'Permission level: 1 read and draft only, 2 send asks, 3 send without a question', '1')
    .option('--read <pattern>', 'Tool name pattern of the read class (repeatable)', collect, [])
    .option('--draft <pattern>', 'Tool name pattern of the draft class (repeatable)', collect, [])
    .option('--send <pattern>', 'Tool name pattern of the send class (repeatable)', collect, [])
    .option('--admin <pattern>', 'Tool name pattern of the admin class (repeatable)', collect, [])
    .option('--hard-block <pattern>', 'Tool name pattern that is never allowed (repeatable)', collect, [])
    .action((options: { level: string; read: string[]; draft: string[]; send: string[]; admin: string[]; hardBlock: string[] }) => {
      process.exitCode = delegateInitCommand({
        level: Number(options.level),
        read: options.read,
        draft: options.draft,
        send: options.send,
        admin: options.admin,
        hardBlock: options.hardBlock,
      });
    });
  delegate
    .command('check')
    .description('Report the level 3 conditions of .omc/delegate.jsonc (exit 0 ok, 1 missing, 2 error)')
    .action(() => {
      process.exitCode = delegateCheckCommand({});
    });
  return delegate;
}
