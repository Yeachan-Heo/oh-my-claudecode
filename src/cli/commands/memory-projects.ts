/**
 * `omc memory projects list|allow|deny|remove`: the projects whose memory this computer may read, and whether each one is allowed.
 * A project is named by its identifier or its name, or by a directory of it with --project. Each command returns its exit code.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Command } from 'commander';
import { removeProjectAndApprovals } from '../../features/memory/approvals.js';
import {
  grantProjectConsent,
  listProjects,
  ProjectRegistryError,
  projectStorageKey,
  registerProject,
  resolveProject,
  revokeProjectConsent,
  type ProjectEntry,
} from '../../features/memory/projects.js';
import { stripAnsi } from '../../utils/string-width.js';

/** How a command names its project: one of a name or identifier, or a directory of the project. */
export interface MemoryProjectSelection {
  name?: string | undefined;
  project?: string | undefined;
}

export interface MemoryProjectsAllowOptions extends MemoryProjectSelection {
  /** Allow without asking. Needed when there is no terminal to ask in. */
  yes?: boolean | undefined;
}

type Confirm = (question: string) => Promise<boolean>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Names and paths come from a file the user can edit, so escape sequences and control characters are removed before printing.
function terminalText(value: string): string {
  return stripAnsi(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

function labelOf(selection: MemoryProjectSelection): string {
  return selection.project !== undefined ? `directory ${resolve(selection.project)}` : `"${selection.name}"`;
}

function describeEntry(entry: ProjectEntry): string {
  return `${terminalText(entry.name)} (${terminalText(entry.id)})`;
}

function ambiguity(selection: MemoryProjectSelection, matches: readonly ProjectEntry[]): string {
  const lines = matches.map(
    (entry) => `  ${describeEntry(entry)}: ${entry.paths.map((checkout) => terminalText(checkout.path)).join(', ')}`,
  );
  return [`${labelOf(selection)} matches ${matches.length} projects; name one with --project <dir>:`, ...lines].join('\n');
}

/**
 * The registered projects the selection names. A directory names the project it belongs to, and `register` registers that
 * directory first when it is new. Registering grants nothing. A selection needs exactly one of a name and a directory.
 */
function matchingEntries(selection: MemoryProjectSelection, register: boolean): ProjectEntry[] {
  if ((selection.name === undefined) === (selection.project === undefined)) {
    throw new Error('give one project name or --project <dir>, not both or neither');
  }
  if (selection.project !== undefined) {
    const directory = resolve(selection.project);
    const entry = register ? registerProject(directory) : resolveProject(directory);
    return entry === null ? [] : [entry];
  }
  return listProjects().filter((project) => project.id === selection.name || project.name === selection.name);
}

/** The one project the selection names. Refuses when nothing matches, or when more than one project matches. */
function onlyEntry(selection: MemoryProjectSelection, matches: readonly ProjectEntry[]): ProjectEntry {
  if (matches.length === 0) throw new Error(`no registered project matches ${labelOf(selection)}`);
  if (matches.length > 1) throw new Error(ambiguity(selection, matches));
  return matches[0];
}

/**
 * A directory the registry still places in this project's storage. With --project it is that directory. By name it is a recorded
 * checkout that still exists and still belongs to the storage: a moved or removed checkout is not used, so the user names a directory.
 */
function directoryOf(entry: ProjectEntry, selection: MemoryProjectSelection): string {
  if (selection.project !== undefined) return resolve(selection.project);
  const storage = projectStorageKey(entry);
  for (const checkout of entry.paths) {
    try {
      const current = resolveProject(checkout.path);
      if (current !== null && projectStorageKey(current) === storage) return checkout.path;
    } catch (error) {
      if (!(error instanceof ProjectRegistryError)) throw error;
    }
  }
  throw new Error(`no recorded checkout of ${describeEntry(entry)} is still there; name its directory with --project <dir>`);
}

// Asks on the terminal. Without one nothing can be confirmed, so the command refuses and the user passes --yes.
async function askConfirm(question: string): Promise<boolean> {
  if (process.stdin.isTTY !== true) throw new Error('confirmation needs a terminal; pass --yes to allow without asking');
  return new Promise<boolean>((finish) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.on('close', () => {
      if (!answered) finish(false);
    });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      finish(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/** `omc memory projects list [--json]`: every registered project, whether it is allowed, and its checkout paths. */
export function memoryProjectsListCommand(options: { json?: boolean | undefined }): number {
  try {
    const projects = listProjects();
    if (options.json === true) {
      console.log(
        JSON.stringify(
          projects.map((entry) => ({
            id: entry.id,
            name: entry.name,
            consent: entry.consent,
            storage: entry.anchor.path,
            paths: entry.paths.map((checkout) => checkout.path),
          })),
        ),
      );
      return 0;
    }
    if (projects.length === 0) console.log('No projects are registered.');
    for (const entry of projects) {
      const state = entry.consent ? 'allowed' : 'not allowed';
      const paths = entry.paths.map((checkout) => terminalText(checkout.path)).join(', ');
      console.log(`${terminalText(entry.id)}  ${terminalText(entry.name)}  ${state}  ${paths}`);
    }
    return 0;
  } catch (error) {
    console.error(`memory projects list failed: ${errorMessage(error)}`);
    return 1;
  }
}

/**
 * `omc memory projects allow`: shows whose memory becomes visible, then asks. Nothing is allowed without a yes, and without a
 * terminal only --yes allows. Exit 1 when the answer is no or nothing is allowed.
 */
export async function memoryProjectsAllowCommand(
  options: MemoryProjectsAllowOptions,
  confirm: Confirm = askConfirm,
): Promise<number> {
  try {
    const entry = onlyEntry(options, matchingEntries(options, true));
    if (entry.consent) {
      console.log(`${describeEntry(entry)} is already allowed.`);
      return 0;
    }
    const directory = directoryOf(entry, options);
    console.log(`Allow memory from ${describeEntry(entry)}?`);
    console.log(`  storage: ${terminalText(entry.anchor.path)}`);
    for (const checkout of entry.paths) console.log(`  checkout: ${terminalText(checkout.path)}`);
    console.log('Its decisions and notes may then appear in memory results on this computer, labelled with this project.');
    if (options.yes !== true && !(await confirm('Allow? [y/N] '))) {
      console.log('Not allowed.');
      return 1;
    }
    grantProjectConsent(directory);
    console.log(`Allowed: ${describeEntry(entry)}.`);
    return 0;
  } catch (error) {
    console.error(`memory projects allow failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** `omc memory projects deny`: withdraws consent; the next search no longer shows this project's memory. */
export function memoryProjectsDenyCommand(options: MemoryProjectSelection): number {
  try {
    const entry = onlyEntry(options, matchingEntries(options, false));
    if (!entry.consent) {
      console.log(`${describeEntry(entry)} is not allowed.`);
      return 0;
    }
    revokeProjectConsent(directoryOf(entry, options));
    console.log(`Denied: ${describeEntry(entry)}. Its memory stops appearing from the next search.`);
    return 0;
  } catch (error) {
    console.error(`memory projects deny failed: ${errorMessage(error)}`);
    return 1;
  }
}

/**
 * `omc memory projects remove`: removes the project with its approvals. Removal goes by identifier, so every storage that shares
 * the identifier goes too; the output lists them. A name that matches two identifiers is refused.
 */
export function memoryProjectsRemoveCommand(options: MemoryProjectSelection): number {
  try {
    const matches = matchingEntries(options, false);
    if (matches.length === 0) throw new Error(`no registered project matches ${labelOf(options)}`);
    const id = matches[0].id;
    if (matches.some((entry) => entry.id !== id)) throw new Error(ambiguity(options, matches));
    const storages = listProjects().filter((project) => project.id === id);
    if (!removeProjectAndApprovals(id)) throw new Error(`no registered project has the identifier ${terminalText(id)}`);
    console.log(`Removed ${terminalText(matches[0].name)} (${terminalText(id)}) and its approvals: ${storages.length} storage(s).`);
    for (const storage of storages) {
      console.log(`  ${terminalText(storage.anchor.path)}: ${storage.paths.map((checkout) => terminalText(checkout.path)).join(', ')}`);
    }
    return 0;
  } catch (error) {
    console.error(`memory projects remove failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** Registers `omc memory projects list|allow|deny|remove` under the memory command. */
export function registerMemoryProjectsCommands(memoryCmd: Command): void {
  const projectsCmd = memoryCmd
    .command('projects')
    .description('List, allow, deny and remove the projects whose memory this computer may read');

  projectsCmd
    .command('list')
    .description('List the registered projects and whether their memory is allowed')
    .option('--json', 'Print the projects as a JSON array')
    .action((options: { json?: boolean }) => {
      process.exitCode = memoryProjectsListCommand(options);
    });

  projectsCmd
    .command('allow [name]')
    .description("Allow a project's memory on this computer; shows whose memory becomes visible and asks first")
    .option('--project <dir>', 'A directory of the project, instead of its name')
    .option('--yes', 'Allow without asking; needed when there is no terminal')
    .action(async (name: string | undefined, options: { project?: string; yes?: boolean }) => {
      process.exitCode = await memoryProjectsAllowCommand({ name, project: options.project, yes: options.yes });
    });

  projectsCmd
    .command('deny [name]')
    .description("Withdraw a project's consent; its memory stops appearing from the next search")
    .option('--project <dir>', 'A directory of the project, instead of its name')
    .action((name: string | undefined, options: { project?: string }) => {
      process.exitCode = memoryProjectsDenyCommand({ name, project: options.project });
    });

  projectsCmd
    .command('remove [name]')
    .description('Remove a project from the registry, with its approvals; its entries in the wiki are not touched')
    .option('--project <dir>', 'A directory of the project, instead of its name')
    .action((name: string | undefined, options: { project?: string }) => {
      process.exitCode = memoryProjectsRemoveCommand({ name, project: options.project });
    });
}
