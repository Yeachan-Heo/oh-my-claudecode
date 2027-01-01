/**
 * `omc memory share <id>`: copies one active entry of the project into `.omc/wiki-shared`, the folder the repository commits.
 * Nothing is committed here; the output names the file to add, or the ignore rule that keeps git from taking it. Returns its
 * exit code: 0 done, 1 refused or failed. With --json the command prints one JSON object with an `ok` field.
 */
import { spawnSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import type { Command } from 'commander';
import { completeOmcGitExclude } from '../../../scripts/lib/omc-git-exclude.mjs';
import { shareEntry } from '../../features/memory/team.js';
import { memoryWriteRefusal } from '../../features/memory/write-gate.js';
import { terminalText } from '../../lib/terminal-text.js';

export interface MemoryShareOptions {
  project?: string;
  json?: boolean;
}

type ExitCode = 0 | 1;

const GIT_TIMEOUT_MS = 5000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function succeed(json: boolean, data: Record<string, unknown>, lines: string[]): ExitCode {
  if (json) console.log(JSON.stringify({ ok: true, ...data }));
  else for (const line of lines) console.log(line);
  return 0;
}

function refuse(json: boolean, message: string): ExitCode {
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`omc memory: ${message}`);
  return 1;
}

/** The identifier of an entry is its file name in the wiki directory; a name given without .md gets it. */
function entryIdOf(name: string): string {
  return name.endsWith('.md') ? name : `${name}.md`;
}

/**
 * The ignore rule that makes git ignore the file, as `source:line:pattern`, or null when git does not ignore it. Git is asked from
 * the folder of the file and without --no-index, so a tracked file counts as not ignored, as `git add` treats it. A git that cannot
 * answer (no repository, timeout) gives null.
 */
function ignoringRuleOf(path: string): string | null {
  const check = (flags: string[]) =>
    spawnSync('git', ['-C', dirname(path), 'check-ignore', ...flags, '--', basename(path)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
  // check-ignore exits 0 when the file is ignored and 1 when it is not; any other status means git cannot say.
  if (check(['-q']).status !== 0) return null;
  const rule = check(['-v']).stdout.split('\t')[0]?.trim() ?? '';
  return rule === '' ? 'an ignore rule that git does not name' : rule;
}

/** Copies the entry into the shared folder and prints the file to add. */
export function memoryShareCommand(name: string, options: MemoryShareOptions): ExitCode {
  const json = options.json === true;
  const refusal = memoryWriteRefusal();
  if (refusal !== null) return refuse(json, refusal);
  try {
    const project = resolve(options.project ?? process.cwd());
    const ref = shareEntry(project, entryIdOf(name));
    // A block an older version wrote does not take the shared folder; completing it lets git take the file.
    completeOmcGitExclude(dirname(dirname(ref.path)));
    const ignoredBy = ignoringRuleOf(ref.path);
    const path = terminalText(ref.path);
    const add = `git -C "${terminalText(project)}" add "${path}"`;
    const data = ignoredBy === null ? { id: ref.id, path: ref.path } : { id: ref.id, path: ref.path, ignoredBy };
    return succeed(json, data, [
      `Shared ${terminalText(ref.id)} to ${path}.`,
      ignoredBy === null
        ? `Nothing is committed. Add the file to the repository with: ${add}`
        : `Nothing is committed. Git ignores the file by the rule ${terminalText(ignoredBy)}, so git add will not take it. Change that rule, then run: ${add}`,
    ]);
  } catch (error) {
    return refuse(json, errorMessage(error));
  }
}

/** Registers `omc memory share <id>` under the memory command. */
export function registerMemoryShareCommand(memoryCmd: Command): void {
  memoryCmd
    .command('share <id>')
    .description('Copy one active entry into .omc/wiki-shared, the folder the repository commits; nothing is committed here')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .option('--json', 'Print one JSON object')
    .action((id: string, options: MemoryShareOptions) => {
      process.exitCode = memoryShareCommand(id, options);
    });
}
