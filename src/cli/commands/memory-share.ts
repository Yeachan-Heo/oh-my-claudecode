/**
 * `omc memory share <id>`: copies one active entry of the project into `.omc/wiki-shared`, the folder the repository commits.
 * Nothing is committed here; the output names the file to add. Returns its exit code: 0 done, 1 refused or failed. With --json
 * the command prints one JSON object with an `ok` field.
 */
import { resolve } from 'node:path';
import type { Command } from 'commander';
import { shareEntry } from '../../features/memory/team.js';
import { memoryWriteRefusal } from '../../features/memory/write-gate.js';
import { terminalText } from '../../lib/terminal-text.js';

export interface MemoryShareOptions {
  project?: string;
  json?: boolean;
}

type ExitCode = 0 | 1;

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

/** Copies the entry into the shared folder and prints the file to add. */
export function memoryShareCommand(name: string, options: MemoryShareOptions): ExitCode {
  const json = options.json === true;
  const refusal = memoryWriteRefusal();
  if (refusal !== null) return refuse(json, refusal);
  try {
    const id = entryIdOf(name);
    const ref = shareEntry(resolve(options.project ?? process.cwd()), id);
    const path = terminalText(ref.path);
    return succeed(json, { id: ref.id, path: ref.path }, [
      `Shared ${terminalText(ref.id)} to ${path}.`,
      `Nothing is committed. Add the file to the repository with: git add "${path}"`,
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
