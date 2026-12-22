/**
 * `omc references` - project and user reference aliases (`@alias`): a folder, or a Git repository cloned into the
 * reference cache. These commands edit the config and run the clone sync. The session hooks read the same config only
 * with OMC_REFERENCES=1.
 */

import { Command } from 'commander';
import { resolve } from 'path';
import {
  addReference,
  loadReferences,
  referenceSpecFromTarget,
  removeReference,
  syncReferences,
} from '../../../scripts/lib/references.mjs';
import type { ReferenceEntry, ReferenceSpec } from '../../../scripts/lib/references.mjs';

type Scope = 'project' | 'user';

function scopeOf(user: boolean | undefined): Scope {
  return user ? 'user' : 'project';
}

function projectDir(cwd: string | undefined): string {
  return resolve(cwd ?? process.cwd());
}

// Runs one command body and turns a thrown error into a message and exit code 1, so no stack reaches the user.
function run(action: () => void): void {
  try {
    action();
  } catch (error) {
    console.error(`omc references: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

function formatEntry(entry: ReferenceEntry): string {
  const where = entry.error ? `refused (${entry.error})` : entry.location ?? '';
  const note = entry.description ? `  - ${entry.description}` : '';
  return `@${entry.alias}  ${entry.kind}  ${where}${entry.hidden ? '  hidden' : ''}${note}`;
}

export function referencesCommand(): Command {
  const cmd = new Command('references');
  cmd.description('Project reference aliases (@alias): add, list, rm, sync');

  cmd
    .command('add <alias> <target>')
    .description('Add a reference: a folder path, or a Git repository (URL, host/path or owner/repo)')
    .option('--branch <name>', 'branch of a repository reference')
    .option('--description <text>', 'shown in the session context; references without one are not listed there')
    .option('--hidden', 'keep the alias out of @ mentions', false)
    .option('--user', 'write to the user references file instead of the project one', false)
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((alias: string, target: string, options: { branch?: string; description?: string; hidden: boolean; user: boolean; cwd?: string }) => {
      run(() => {
        const spec: ReferenceSpec = referenceSpecFromTarget(target, {
          branch: options.branch,
          description: options.description,
          hidden: options.hidden,
          cwd: projectDir(options.cwd),
        });
        const file = addReference(projectDir(options.cwd), scopeOf(options.user), alias, spec);
        console.log(`Saved @${alias} to ${file}`);
      });
    });

  cmd
    .command('list')
    .description('List the references of the project and the user')
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((options: { cwd?: string }) => {
      run(() => {
        const entries = loadReferences(projectDir(options.cwd), { strict: true });
        if (entries.length === 0) console.log('No references.');
        for (const entry of entries) console.log(formatEntry(entry));
      });
    });

  cmd
    .command('rm <alias>')
    .description('Remove a reference from the project file, or from the user file with --user')
    .option('--user', 'remove from the user references file', false)
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((alias: string, options: { user: boolean; cwd?: string }) => {
      run(() => {
        if (!removeReference(projectDir(options.cwd), scopeOf(options.user), alias)) {
          throw new Error(`no @${alias} in that file`);
        }
        console.log(`Removed @${alias}`);
      });
    });

  cmd
    .command('sync')
    .description('Clone the repository references that have no clone yet, and refresh every clone')
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((options: { cwd?: string }) => {
      run(() => {
        const results = syncReferences(projectDir(options.cwd), { refresh: true });
        if (results.length === 0) console.log('No repository references.');
        for (const result of results) {
          if (result.ok) console.log(`@${result.alias}: ${result.cloned ? 'cloned' : result.refreshed ? 'refreshed' : 'cached'}`);
          else {
            console.log(`@${result.alias}: failed: ${result.error ?? 'unknown error'}`);
            process.exitCode = 1;
          }
        }
      });
    });

  return cmd;
}
