/**
 * `omc memory projects list|allow|deny|remove`: the projects whose memory this computer may read, and whether each one is allowed.
 * A project is named by its identifier or its name, or by a directory of it with --project. Each command returns its exit code.
 * Under OMC_MEMORY=1 the Claude Code notes folders are listed as well, named by their folder name (for example -root), and
 * `allow --all` allows every listed project and notes folder after one question. A notes folder is named with --notes when a
 * project has the same name.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Command } from 'commander';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { removeProjectAndApprovals } from '../../features/memory/approvals.js';
import {
  grantProjectConsent,
  listNotesFolders,
  listProjects,
  type NotesFolder,
  ProjectRegistryError,
  projectStorageKey,
  type ProjectEntry,
  registerProject,
  resolveProject,
  revokeProjectConsent,
  setNotesConsent,
} from '../../features/memory/projects.js';
import { stripAnsi } from '../../utils/string-width.js';

/** How a command names its project: one of a name or identifier, or a directory of the project. */
export interface MemoryProjectSelection {
  name?: string | undefined;
  project?: string | undefined;
  /** The name is a Claude Code notes folder, not a project. Needs OMC_MEMORY=1 and takes no --project. */
  notes?: boolean | undefined;
}

export interface MemoryProjectsAllowOptions extends MemoryProjectSelection {
  /** Allow without asking. Needed when there is no terminal to ask in. */
  yes?: boolean | undefined;
  /** Allow every listed project and notes folder. Takes no name, directory or --notes, and needs OMC_MEMORY=1. */
  all?: boolean | undefined;
}

type Confirm = (question: string) => Promise<boolean>;

/** A registered project or a notes folder that a name selects. */
type Target = { readonly kind: 'project'; readonly entry: ProjectEntry } | { readonly kind: 'notes'; readonly folder: NotesFolder };

/** One line of `allow --all` that allows something when the answer is yes. */
interface Grant {
  readonly label: string;
  readonly apply: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Names and paths come from a file the user can edit, so escape sequences and control characters are removed before printing.
function terminalText(value: string): string {
  return stripAnsi(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

// The notes folders are listed and named only under OMC_MEMORY=1. Without it the command works as it did before.
function notesEnabled(): boolean {
  return memorySwitch('memory', process.env);
}

function labelOf(selection: MemoryProjectSelection): string {
  return selection.project !== undefined ? `directory ${resolve(selection.project)}` : `"${selection.name}"`;
}

function describeEntry(entry: ProjectEntry): string {
  return `${terminalText(entry.name)} (${terminalText(entry.id)})`;
}

function describeFolder(folder: NotesFolder): string {
  return `notes ${terminalText(folder.name)}`;
}

function notesState(folder: NotesFolder): string {
  const parts = [folder.consent ? 'allowed' : 'not allowed'];
  if (folder.recorded && !folder.consent) parts.push('earlier allowance no longer applies');
  if (folder.linked) parts.push('symbolic link');
  if (!folder.present) parts.push('not on disk');
  return parts.join(', ');
}

// The reason a notes folder cannot be allowed, or null when it can.
function notesRefusal(folder: NotesFolder): string | null {
  if (!folder.present) return 'it is not on disk';
  if (folder.linked) return 'it is a symbolic link';
  return null;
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

// The notes folder that --notes names: by its name only, and only under OMC_MEMORY=1.
function notesFolderNamed(selection: MemoryProjectSelection): NotesFolder {
  if (selection.name === undefined || selection.project !== undefined) {
    throw new Error('--notes takes the name of a notes folder, and no --project');
  }
  if (!notesEnabled()) throw new Error('--notes needs OMC_MEMORY=1');
  const folder = listNotesFolders().find((candidate) => candidate.name === selection.name);
  if (folder === undefined) throw new Error(`no notes folder is named "${selection.name}"`);
  return folder;
}

// The notes folders with this name. When a project has the same name, a folder that cannot be read is a warning: the project is
// still named, and the warning says the notes were not looked at.
function namedNotesFolders(name: string, projectNamed: boolean): NotesFolder[] {
  try {
    return listNotesFolders().filter((folder) => folder.name === name);
  } catch (error) {
    if (!projectNamed || !(error instanceof ProjectRegistryError)) throw error;
    console.error(`warning: the notes folders were not read, so only the project is named: ${errorMessage(error)}`);
    return [];
  }
}

/**
 * The project or notes folder the selection names. A name that matches both a project and a notes folder is refused: the project is
 * then named by its directory with --project, and the folder with --notes.
 */
function targetOf(selection: MemoryProjectSelection, register: boolean): Target {
  if (selection.notes === true) return { kind: 'notes', folder: notesFolderNamed(selection) };
  const projects = matchingEntries(selection, register);
  const folders =
    selection.name !== undefined && notesEnabled() ? namedNotesFolders(selection.name, projects.length > 0) : [];
  if (projects.length > 0 && folders.length > 0) {
    throw new Error(
      `${labelOf(selection)} matches a project and a notes folder; name the project with --project <dir>, or the folder with --notes`,
    );
  }
  if (folders.length > 0) return { kind: 'notes', folder: folders[0] };
  return { kind: 'project', entry: onlyEntry(selection, projects) };
}

/** A checkout of the project that is still there and still belongs to its storage, or null when none is. */
function liveCheckoutOf(entry: ProjectEntry): string | null {
  const storage = projectStorageKey(entry);
  for (const checkout of entry.paths) {
    try {
      const current = resolveProject(checkout.path);
      if (current !== null && projectStorageKey(current) === storage) return checkout.path;
    } catch (error) {
      if (!(error instanceof ProjectRegistryError)) throw error;
    }
  }
  return null;
}

// Allows the storage of the entry through this directory. The directory is checked again, because it may have been replaced or
// moved into another storage while the question was open: then nothing is allowed.
function grantStorage(entry: ProjectEntry, directory: string): void {
  const current = resolveProject(directory);
  if (current === null || projectStorageKey(current) !== projectStorageKey(entry)) {
    throw new Error(`${terminalText(directory)} no longer belongs to ${describeEntry(entry)}; nothing was allowed`);
  }
  grantProjectConsent(directory);
}

/**
 * A directory the registry still places in this project's storage. With --project it is that directory. By name it is a recorded
 * checkout that still exists and still belongs to the storage: a moved or removed checkout is not used, so the user names a directory.
 */
function directoryOf(entry: ProjectEntry, selection: MemoryProjectSelection): string {
  if (selection.project !== undefined) return resolve(selection.project);
  const directory = liveCheckoutOf(entry);
  if (directory === null) {
    throw new Error(`no recorded checkout of ${describeEntry(entry)} is still there; name its directory with --project <dir>`);
  }
  return directory;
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
    const folders = notesEnabled() ? listNotesFolders() : [];
    if (options.json === true) {
      console.log(
        JSON.stringify([
          ...projects.map((entry) => ({
            id: entry.id,
            name: entry.name,
            consent: entry.consent,
            storage: entry.anchor.path,
            paths: entry.paths.map((checkout) => checkout.path),
          })),
          ...folders.map((folder) => ({
            kind: 'notes',
            name: folder.name,
            consent: folder.consent,
            recorded: folder.recorded,
            memoryDir: folder.memoryDir,
            present: folder.present,
            linked: folder.linked,
          })),
        ]),
      );
      return 0;
    }
    if (projects.length === 0 && folders.length === 0) console.log('No projects are registered.');
    for (const entry of projects) {
      const state = entry.consent ? 'allowed' : 'not allowed';
      const paths = entry.paths.map((checkout) => terminalText(checkout.path)).join(', ');
      console.log(`${terminalText(entry.id)}  ${terminalText(entry.name)}  ${state}  ${paths}`);
    }
    for (const folder of folders) {
      console.log(`notes  ${terminalText(folder.name)}  ${notesState(folder)}  ${terminalText(folder.memoryDir)}`);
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
    if (options.all === true) return await allowAllCommand(options, confirm);
    const target = targetOf(options, true);
    if (target.kind === 'notes') return await allowNotesCommand(target.folder, options, confirm);
    const { entry } = target;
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
    grantStorage(entry, directory);
    console.log(`Allowed: ${describeEntry(entry)}.`);
    return 0;
  } catch (error) {
    console.error(`memory projects allow failed: ${errorMessage(error)}`);
    return 1;
  }
}

// `allow` of one notes folder: refused when it is not on disk or is a link, otherwise shown and asked like a project.
async function allowNotesCommand(folder: NotesFolder, options: MemoryProjectsAllowOptions, confirm: Confirm): Promise<number> {
  if (folder.consent) {
    console.log(`${describeFolder(folder)} is already allowed.`);
    return 0;
  }
  const refusal = notesRefusal(folder);
  if (refusal !== null) throw new Error(`${describeFolder(folder)} cannot be allowed: ${refusal}`);
  console.log(`Allow memory from ${describeFolder(folder)}?`);
  console.log(`  folder: ${terminalText(folder.memoryDir)}`);
  console.log('Its notes may then appear in memory results on this computer.');
  if (options.yes !== true && !(await confirm('Allow? [y/N] '))) {
    console.log('Not allowed.');
    return 1;
  }
  setNotesConsent(folder.name, true);
  console.log(`Allowed: ${describeFolder(folder)}.`);
  return 0;
}

/**
 * `allow --all`: shows every registered project and every notes folder with what it is, then asks once. A project without a live
 * checkout, and a notes folder that is not on disk or is a link, is listed as not allowed and left out. Exit 0 when everything
 * listed is already allowed; 1 when something listed could not be allowed and nothing was.
 */
async function allowAllCommand(options: MemoryProjectsAllowOptions, confirm: Confirm): Promise<number> {
  if (options.name !== undefined || options.project !== undefined || options.notes === true) {
    throw new Error('--all takes neither a name, --project nor --notes');
  }
  if (!notesEnabled()) throw new Error('--all needs OMC_MEMORY=1');
  const lines: string[] = [];
  const grants: Grant[] = [];
  let blocked = 0;
  for (const entry of listProjects()) {
    const label = `project ${describeEntry(entry)}`;
    if (entry.consent) {
      lines.push(`  ${label}: already allowed`);
      continue;
    }
    const directory = liveCheckoutOf(entry);
    if (directory === null) {
      blocked += 1;
      lines.push(`  ${label}: not allowed, no checkout is still there`);
      continue;
    }
    lines.push(`  ${label}`);
    lines.push(`    storage: ${terminalText(entry.anchor.path)}`);
    for (const checkout of entry.paths) lines.push(`    checkout: ${terminalText(checkout.path)}`);
    grants.push({
      label,
      apply: () => {
        grantStorage(entry, directory);
      },
    });
  }
  for (const folder of listNotesFolders()) {
    const label = describeFolder(folder);
    if (folder.consent) {
      lines.push(`  ${label}: already allowed`);
      continue;
    }
    const refusal = notesRefusal(folder);
    if (refusal !== null) {
      blocked += 1;
      lines.push(`  ${label}: not allowed, ${refusal}`);
      continue;
    }
    lines.push(`  ${label}: ${terminalText(folder.memoryDir)}`);
    grants.push({
      label,
      apply: () => {
        setNotesConsent(folder.name, true);
      },
    });
  }
  if (lines.length === 0) {
    console.log('No projects are registered and no notes folders are there.');
    return 1;
  }
  console.log('Listed memory:');
  for (const line of lines) console.log(line);
  if (grants.length === 0) {
    console.log(blocked === 0 ? 'Everything listed is already allowed.' : 'Nothing to allow.');
    return blocked === 0 ? 0 : 1;
  }
  console.log('Their memory may then appear in memory results on this computer.');
  if (options.yes !== true && !(await confirm('Allow all of these? [y/N] '))) {
    console.log('Not allowed.');
    return 1;
  }
  for (const grant of grants) {
    grant.apply();
    console.log(`Allowed: ${grant.label}.`);
  }
  return 0;
}

/** `omc memory projects deny`: withdraws consent; the next search no longer shows this project's memory. */
export function memoryProjectsDenyCommand(options: MemoryProjectSelection): number {
  try {
    const target = targetOf(options, false);
    if (target.kind === 'notes') {
      const { folder } = target;
      if (!folder.recorded) {
        console.log(`${describeFolder(folder)} is not allowed.`);
        return 0;
      }
      setNotesConsent(folder.name, false);
      console.log(
        folder.consent
          ? `Denied: ${describeFolder(folder)}. Its notes stop appearing from the next search.`
          : `Removed the earlier allowance of ${describeFolder(folder)}; it did not apply to this folder.`,
      );
      return 0;
    }
    const { entry } = target;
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
    .description('List the registered projects and whether their memory is allowed; with OMC_MEMORY=1 also the notes folders')
    .option('--json', 'Print the projects as a JSON array; with OMC_MEMORY=1 the notes folders follow, with kind "notes"')
    .action((options: { json?: boolean }) => {
      process.exitCode = memoryProjectsListCommand(options);
    });

  projectsCmd
    .command('allow [name]')
    .description(
      "Allow a project's memory or a notes folder on this computer; shows what becomes visible and asks first. A name that starts with - goes after --: allow -- -root",
    )
    .option('--project <dir>', 'A directory of the project, instead of its name')
    .option('--notes', 'The name is a notes folder, not a project; needs OMC_MEMORY=1')
    .option('--yes', 'Allow without asking; needed when there is no terminal')
    .option('--all', 'Allow every listed project and notes folder after one question; needs OMC_MEMORY=1')
    .action(
      async (name: string | undefined, options: { project?: string; notes?: boolean; yes?: boolean; all?: boolean }) => {
        process.exitCode = await memoryProjectsAllowCommand({
          name,
          project: options.project,
          notes: options.notes,
          yes: options.yes,
          all: options.all,
        });
      },
    );

  projectsCmd
    .command('deny [name]')
    .description(
      "Withdraw a project's or a notes folder's consent; its memory stops appearing from the next search. A name that starts with - goes after --: deny -- -root",
    )
    .option('--project <dir>', 'A directory of the project, instead of its name')
    .option('--notes', 'The name is a notes folder, not a project; needs OMC_MEMORY=1')
    .action((name: string | undefined, options: { project?: string; notes?: boolean }) => {
      process.exitCode = memoryProjectsDenyCommand({ name, project: options.project, notes: options.notes });
    });

  projectsCmd
    .command('remove [name]')
    .description('Remove a project from the registry, with its approvals; its entries in the wiki are not touched')
    .option('--project <dir>', 'A directory of the project, instead of its name')
    .action((name: string | undefined, options: { project?: string }) => {
      process.exitCode = memoryProjectsRemoveCommand({ name, project: options.project });
    });
}
