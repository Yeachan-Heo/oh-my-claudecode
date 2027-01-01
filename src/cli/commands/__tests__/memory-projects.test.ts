/**
 * `omc memory projects`: list, allow, deny and remove, against a temporary state root. Each test sets HOME, USERPROFILE and OMC_HOME
 * to directories of its own before any state is written.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalStorePath, approveEntry } from '../../../features/memory/approvals.js';
import { listNotesFolders, listProjects, registerProject, resolveProject } from '../../../features/memory/projects.js';
import {
  memoryProjectsAllowCommand,
  memoryProjectsDenyCommand,
  memoryProjectsListCommand,
  memoryProjectsRemoveCommand,
  registerMemoryProjectsCommands,
} from '../memory-projects.js';

const REMOTE = 'https://example.invalid/acme/app.git';
const SHA = 'a'.repeat(64);

let root: string;
let work: string;
let originalTty: PropertyDescriptor | undefined;

function logged(): string {
  return vi.mocked(console.log).mock.calls.map((call) => String(call[0])).join('\n');
}

function errored(): string {
  return vi.mocked(console.error).mock.calls.map((call) => String(call[0])).join('\n');
}

// Some Windows setups refuse to make a symbolic link without a privilege: the tests that need one are skipped there.
function probeSymlink(): boolean {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-projects-link-')));
  try {
    mkdirSync(join(dir, 'target'));
    symlinkSync(join(dir, 'target'), join(dir, 'link'), 'dir');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const canSymlink = probeSymlink();

// The notes of a folder of Claude Code: <config>/projects/<name>/memory, where the config directory is CLAUDE_CONFIG_DIR.
function notesMemory(name: string): string {
  const memoryDir = join(root, 'claude', 'projects', name, 'memory');
  mkdirSync(memoryDir, { recursive: true });
  return memoryDir;
}

function makeFolder(...parts: string[]): string {
  const dir = join(work, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// A git repository with the given remote. Two of them with one remote share a project identifier but are two storages.
function makeRepo(...parts: string[]): string {
  const dir = makeFolder(...parts);
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  execFileSync('git', ['init', '-q'], { cwd: dir, env, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', REMOTE], { cwd: dir, env, stdio: 'ignore' });
  return dir;
}

// Runs `run` as if standard input were not a terminal, then restores it.
async function withoutTerminal(run: () => Promise<void>): Promise<void> {
  const before = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
  try {
    await run();
  } finally {
    if (before === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(process.stdin, 'isTTY', before);
  }
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-projects-cli-')));
  work = join(root, 'work');
  mkdirSync(work);
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('USERPROFILE', join(root, 'home'));
  vi.stubEnv('OMC_HOME', join(root, 'omc'));
  vi.stubEnv('OMC_MEMORY', '');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  originalTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (originalTty === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY;
  else Object.defineProperty(process.stdin, 'isTTY', originalTty);
  rmSync(root, { recursive: true, force: true });
});

describe('memory projects list', () => {
  it('prints each registered project with its state and checkout paths, and exits 0', () => {
    const bakery = makeFolder('places', 'piekarnia');
    const choir = makeFolder('places', 'chor');
    registerProject(bakery);
    registerProject(choir);
    expect(memoryProjectsListCommand({})).toBe(0);
    const lines = logged().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.includes(bakery))).toMatch(/ piekarnia {2}not allowed {2}/);
    expect(lines.find((line) => line.includes(choir))).toMatch(/ chor {2}not allowed {2}/);
    expect(errored()).toBe('');
  });

  it('says so when no project is registered, and exits 0', () => {
    expect(memoryProjectsListCommand({})).toBe(0);
    expect(logged()).toBe('No projects are registered.');
  });

  it('with --json prints one JSON array of projects with consent, storage and paths, and exits 0', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    await memoryProjectsAllowCommand({ project: bakery, yes: true });
    vi.mocked(console.log).mockClear();
    expect(memoryProjectsListCommand({ json: true })).toBe(0);
    const [project] = listProjects();
    expect(JSON.parse(logged())).toEqual([
      {
        id: project?.id,
        name: 'piekarnia',
        consent: true,
        storage: project?.anchor.path,
        paths: [bakery],
      },
    ]);
  });

  it('with --json prints an empty array when nothing is registered, and exits 0', () => {
    expect(memoryProjectsListCommand({ json: true })).toBe(0);
    expect(JSON.parse(logged())).toEqual([]);
  });
});

describe('memory projects allow', () => {
  it('shows whose memory becomes visible before it asks, and writes nothing when the answer is no', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    const id = listProjects()[0]?.id;
    const shownBeforeAsk: string[] = [];
    const confirm = vi.fn(async (_question: string) => {
      shownBeforeAsk.push(logged());
      return false;
    });

    const code = await memoryProjectsAllowCommand({ project: bakery }, confirm);

    expect(code).toBe(1);
    expect(confirm).toHaveBeenCalledWith('Allow? [y/N] ');
    expect(shownBeforeAsk[0]).toContain(`piekarnia (${id})`);
    expect(shownBeforeAsk[0]).toContain(`storage: ${listProjects()[0]?.anchor.path}`);
    expect(shownBeforeAsk[0]).toContain(`checkout: ${bakery}`);
    expect(logged()).toContain('Not allowed.');
    expect(listProjects()[0]?.consent).toBe(false);
  });

  it('with an accepted answer grants consent, and exits 0', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    const code = await memoryProjectsAllowCommand({ project: bakery }, async () => true);
    expect(code).toBe(0);
    expect(listProjects()[0]?.consent).toBe(true);
    expect(logged()).toContain('Allowed: piekarnia');
  });

  it('with --yes grants consent without asking, and exits 0', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    const confirm = vi.fn(async () => false);
    const code = await memoryProjectsAllowCommand({ project: bakery, yes: true }, confirm);
    expect(code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(listProjects()[0]?.consent).toBe(true);
  });

  it('without a terminal and without --yes refuses, names --yes, writes nothing and exits 1', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    let code = -1;
    await withoutTerminal(async () => {
      code = await memoryProjectsAllowCommand({ name: 'piekarnia' });
    });
    expect(code).toBe(1);
    expect(errored()).toContain('pass --yes');
    expect(listProjects()[0]?.consent).toBe(false);
  });

  it('on a project that is already allowed exits 0 without asking', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    await memoryProjectsAllowCommand({ project: bakery, yes: true });
    const confirm = vi.fn(async () => true);
    expect(await memoryProjectsAllowCommand({ project: bakery }, confirm)).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(logged()).toContain('is already allowed.');
  });

  it('refuses a name that matches two projects, writes nothing and exits 1', async () => {
    const north = makeFolder('north', 'shared');
    const south = makeFolder('south', 'shared');
    registerProject(north);
    registerProject(south);

    const code = await memoryProjectsAllowCommand({ name: 'shared', yes: true });

    expect(code).toBe(1);
    expect(errored()).toContain('"shared" matches 2 projects');
    expect(listProjects().every((project) => !project.consent)).toBe(true);
  });

  it('refuses a name shared by two clones, and --project allows only the clone it names', async () => {
    const first = makeRepo('clones', 'a', 'app');
    const second = makeRepo('clones', 'b', 'app');
    registerProject(first);
    registerProject(second);
    expect(new Set(listProjects().map((project) => project.id)).size).toBe(1);

    expect(await memoryProjectsAllowCommand({ name: 'app', yes: true })).toBe(1);
    expect(errored()).toContain('matches 2 projects');
    expect(listProjects().every((project) => !project.consent)).toBe(true);

    expect(await memoryProjectsAllowCommand({ project: first, yes: true })).toBe(0);
    const consent = Object.fromEntries(listProjects().map((project) => [project.paths[0]?.path, project.consent]));
    expect(consent).toEqual({ [first]: true, [second]: false });
  });

  it('with a checkout that is gone refuses and asks for --project, and exits 1', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    rmSync(bakery, { recursive: true, force: true });

    const code = await memoryProjectsAllowCommand({ name: 'piekarnia', yes: true });

    expect(code).toBe(1);
    expect(errored()).toContain('name its directory with --project <dir>');
    expect(listProjects()[0]?.consent).toBe(false);
  });

  it('refuses when neither a name nor --project is given, and when both are, and exits 1', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    expect(await memoryProjectsAllowCommand({ yes: true })).toBe(1);
    expect(await memoryProjectsAllowCommand({ name: 'piekarnia', project: bakery, yes: true })).toBe(1);
    expect(errored()).toContain('not both or neither');
    expect(listProjects()).toEqual([]);
  });
});

describe('memory projects deny', () => {
  it('withdraws consent at once: the registry reads no consent on the next lookup, and exits 0', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    await memoryProjectsAllowCommand({ project: bakery, yes: true });

    expect(memoryProjectsDenyCommand({ project: bakery })).toBe(0);

    expect(resolveProject(bakery)?.consent).toBe(false);
    expect(listProjects()).toHaveLength(1);
    expect(logged()).toContain('Its memory stops appearing from the next search.');
  });

  it('on a project that is not allowed says so and exits 0', () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    expect(memoryProjectsDenyCommand({ name: 'piekarnia' })).toBe(0);
    expect(logged()).toContain('is not allowed.');
  });

  it('exits 1 for a name that matches no project', () => {
    expect(memoryProjectsDenyCommand({ name: 'nobody' })).toBe(1);
    expect(errored()).toContain('no registered project matches "nobody"');
  });
});

describe('memory projects remove', () => {
  it('removes the project and its approvals, and exits 0', () => {
    const bakery = makeFolder('places', 'piekarnia');
    approveEntry(bakery, 'wpis.md', SHA);
    expect(listProjects()).toHaveLength(1);

    expect(memoryProjectsRemoveCommand({ name: 'piekarnia' })).toBe(0);

    expect(listProjects()).toEqual([]);
    const approvals = JSON.parse(readFileSync(approvalStorePath(), 'utf8')) as { approvals: unknown[] };
    expect(approvals.approvals).toEqual([]);
    expect(logged()).toContain('and its approvals: 1 storage(s).');
  });

  it('removes every storage that shares the identifier and lists them, and exits 0', () => {
    registerProject(makeRepo('clones', 'a', 'app'));
    registerProject(makeRepo('clones', 'b', 'app'));
    expect(memoryProjectsRemoveCommand({ name: 'app' })).toBe(0);
    expect(listProjects()).toEqual([]);
    expect(logged()).toContain('2 storage(s).');
  });

  it('refuses a name that matches two identifiers, removes nothing, and exits 1', () => {
    registerProject(makeFolder('north', 'shared'));
    registerProject(makeFolder('south', 'shared'));
    expect(memoryProjectsRemoveCommand({ name: 'shared' })).toBe(1);
    expect(errored()).toContain('matches 2 projects');
    expect(listProjects()).toHaveLength(2);
  });

  it('exits 1 for a name that matches no project, and removes nothing', () => {
    registerProject(makeFolder('places', 'piekarnia'));
    expect(memoryProjectsRemoveCommand({ name: 'nobody' })).toBe(1);
    expect(listProjects()).toHaveLength(1);
  });
});

describe('registerMemoryProjectsCommands', () => {
  it('registers list, allow, deny and remove with their options', () => {
    const memory = new Command('memory');
    registerMemoryProjectsCommands(memory);
    const projects = memory.commands.find((command) => command.name() === 'projects');
    expect(projects?.commands.map((command) => command.name())).toEqual(['list', 'allow', 'deny', 'remove']);
    const optionsOf = (name: string): string[] =>
      projects?.commands.find((command) => command.name() === name)?.options.map((option) => option.long ?? '') ?? [];
    expect(optionsOf('list')).toEqual(['--json']);
    expect(optionsOf('allow')).toEqual(expect.arrayContaining(['--project', '--notes', '--yes']));
    expect(optionsOf('deny')).toEqual(expect.arrayContaining(['--project', '--notes']));
    expect(projects?.commands.find((command) => command.name() === 'deny')?.description()).toContain('deny -- -root');
    expect(optionsOf('remove')).toContain('--project');
  });

  it('list --json prints through the command line and exits 0; deny of an unknown name exits 1', async () => {
    const memory = new Command('memory');
    registerMemoryProjectsCommands(memory);
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);

    await memory.parseAsync(['projects', 'list', '--json'], { from: 'user' });
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(logged())).toHaveLength(1);

    await memory.parseAsync(['projects', 'deny', 'nobody'], { from: 'user' });
    expect(process.exitCode).toBe(1);
  });
});

describe('memory projects with the Claude Code notes folders (OMC_MEMORY=1)', () => {
  beforeEach(() => {
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  });

  it('lists each notes folder after the projects, with its state and memory folder', () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    const memory = notesMemory('-root');

    expect(memoryProjectsListCommand({})).toBe(0);

    const lines = logged().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`notes  -root  not allowed  ${memory}`);
  });

  it('with --json lists the notes folders after the projects, with kind "notes"', async () => {
    const memory = notesMemory('-root');
    await memoryProjectsAllowCommand({ name: '-root', yes: true });
    vi.mocked(console.log).mockClear();

    expect(memoryProjectsListCommand({ json: true })).toBe(0);
    expect(JSON.parse(logged())).toEqual([
      {
        kind: 'notes',
        name: '-root',
        consent: true,
        recorded: true,
        memoryDir: memory,
        present: true,
        linked: false,
      },
    ]);
  });

  it('without OMC_MEMORY=1 lists no notes folder and allows none by name', async () => {
    vi.stubEnv('OMC_MEMORY', '');
    notesMemory('-root');

    expect(memoryProjectsListCommand({})).toBe(0);
    expect(logged()).toBe('No projects are registered.');
    expect(await memoryProjectsAllowCommand({ name: '-root', yes: true })).toBe(1);
    expect(errored()).toContain('no registered project matches "-root"');
  });

  it('allows the notes of a folder by its name with --yes, and exits 0', async () => {
    const memory = notesMemory('-root');

    expect(await memoryProjectsAllowCommand({ name: '-root', yes: true })).toBe(0);

    expect(listNotesFolders()).toEqual([
      { name: '-root', memoryDir: memory, consent: true, recorded: true, present: true, linked: false },
    ]);
    expect(logged()).toContain('Allowed: notes -root.');
  });

  it('shows the folder before it asks, and writes nothing when the answer is no', async () => {
    const memory = notesMemory('-root');
    const shownBeforeAsk: string[] = [];
    const confirm = vi.fn(async (_question: string) => {
      shownBeforeAsk.push(logged());
      return false;
    });

    expect(await memoryProjectsAllowCommand({ name: '-root' }, confirm)).toBe(1);

    expect(confirm).toHaveBeenCalledWith('Allow? [y/N] ');
    expect(shownBeforeAsk[0]).toContain(`folder: ${memory}`);
    expect(listNotesFolders()[0]?.consent).toBe(false);
  });

  it('denies the notes of a folder by its name, and exits 0', async () => {
    notesMemory('-root');
    await memoryProjectsAllowCommand({ name: '-root', yes: true });

    expect(memoryProjectsDenyCommand({ name: '-root' })).toBe(0);

    expect(listNotesFolders()[0]?.consent).toBe(false);
    expect(logged()).toContain('Denied: notes -root.');
  });

  it.skipIf(!canSymlink)('refuses a notes folder that is a symbolic link, and exits 1', async () => {
    notesMemory('-real');
    symlinkSync(join(root, 'claude', 'projects', '-real'), join(root, 'claude', 'projects', '-link'), 'dir');

    expect(await memoryProjectsAllowCommand({ name: '-link', yes: true })).toBe(1);

    expect(errored()).toContain('it is a symbolic link');
    expect(listNotesFolders().find((folder) => folder.name === '-link')?.consent).toBe(false);
  });

  it('refuses a name that is both a project and a notes folder, and exits 1', async () => {
    registerProject(makeFolder('places', 'shared'));
    notesMemory('shared');

    expect(await memoryProjectsAllowCommand({ name: 'shared', yes: true })).toBe(1);

    expect(errored()).toContain('matches a project and a notes folder');
    expect(listProjects().every((project) => !project.consent)).toBe(true);
    expect(listNotesFolders()[0]?.consent).toBe(false);
  });

  it('accepts a folder name that starts with a dash after --, through the command line', async () => {
    const memory = notesMemory('-root');
    const program = new Command('memory');
    registerMemoryProjectsCommands(program);

    await program.parseAsync(['projects', 'allow', '--yes', '--', '-root'], { from: 'user' });

    expect(process.exitCode).toBe(0);
    expect(listNotesFolders()).toEqual([expect.objectContaining({ name: '-root', memoryDir: memory, consent: true })]);
  });

  it('allow --all shows every project and notes folder, asks once, and allows them all', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    const memory = notesMemory('-root');
    const shownBeforeAsk: string[] = [];
    const confirm = vi.fn(async (_question: string) => {
      shownBeforeAsk.push(logged());
      return true;
    });

    expect(await memoryProjectsAllowCommand({ all: true }, confirm)).toBe(0);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(shownBeforeAsk[0]).toContain(`: ${bakery}`);
    expect(shownBeforeAsk[0]).toContain(`notes -root: ${memory}`);
    expect(listProjects()[0]?.consent).toBe(true);
    expect(listNotesFolders()[0]?.consent).toBe(true);
  });

  it('allow --all writes nothing when the answer is no, and exits 1', async () => {
    registerProject(makeFolder('places', 'piekarnia'));
    notesMemory('-root');

    expect(await memoryProjectsAllowCommand({ all: true }, async () => false)).toBe(1);

    expect(listProjects().every((project) => !project.consent)).toBe(true);
    expect(listNotesFolders()[0]?.consent).toBe(false);
  });

  it('allow --all leaves out a project whose checkout is gone, and says why', async () => {
    const gone = makeFolder('places', 'gone');
    registerProject(gone);
    rmSync(gone, { recursive: true, force: true });
    notesMemory('-root');

    expect(await memoryProjectsAllowCommand({ all: true, yes: true })).toBe(0);

    expect(logged()).toContain('not allowed, no checkout is still there');
    expect(listProjects()[0]?.consent).toBe(false);
    expect(listNotesFolders()[0]?.consent).toBe(true);
  });

  it('allow --all takes no name, and needs OMC_MEMORY=1', async () => {
    expect(await memoryProjectsAllowCommand({ all: true, name: '-root', yes: true })).toBe(1);
    expect(errored()).toContain('--all takes neither a name, --project nor --notes');

    vi.stubEnv('OMC_MEMORY', '');
    expect(await memoryProjectsAllowCommand({ all: true, yes: true })).toBe(1);
    expect(errored()).toContain('--all needs OMC_MEMORY=1');
  });

  it('allows and withdraws a project and a notes folder that share a name, each by its own selection', async () => {
    const shared = makeFolder('places', 'shared');
    registerProject(shared);
    notesMemory('shared');
    expect(await memoryProjectsAllowCommand({ all: true, yes: true })).toBe(0);
    expect(listProjects()[0]?.consent).toBe(true);
    expect(listNotesFolders()[0]?.consent).toBe(true);

    expect(memoryProjectsDenyCommand({ name: 'shared' })).toBe(1);
    expect(errored()).toContain('or the folder with --notes');

    expect(memoryProjectsDenyCommand({ name: 'shared', notes: true })).toBe(0);
    expect(listNotesFolders()[0]?.consent).toBe(false);
    expect(listProjects()[0]?.consent).toBe(true);

    expect(memoryProjectsDenyCommand({ project: shared })).toBe(0);
    expect(listProjects()[0]?.consent).toBe(false);
  });

  it('refuses --notes with --project, and a --notes name that is no notes folder, and exits 1', async () => {
    notesMemory('-root');
    expect(await memoryProjectsAllowCommand({ name: '-root', project: root, notes: true, yes: true })).toBe(1);
    expect(errored()).toContain('--notes takes the name of a notes folder, and no --project');
    expect(await memoryProjectsAllowCommand({ name: 'nobody', notes: true, yes: true })).toBe(1);
    expect(errored()).toContain('no notes folder is named "nobody"');
    expect(listNotesFolders()[0]?.consent).toBe(false);
  });

  it('allow refuses a directory that was replaced after the question, and allows nothing', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    const confirm = async (): Promise<boolean> => {
      rmSync(bakery, { recursive: true, force: true });
      makeFolder('places', 'piekarnia');
      return true;
    };

    expect(await memoryProjectsAllowCommand({ name: 'piekarnia' }, confirm)).toBe(1);

    expect(errored()).toContain('no longer belongs to');
    expect(listProjects()[0]?.consent).toBe(false);
  });

  it('allow --all shows the storage and every checkout of a project, and refuses one replaced after the question', async () => {
    const bakery = makeFolder('places', 'piekarnia');
    registerProject(bakery);
    let shown = '';
    const confirm = async (): Promise<boolean> => {
      shown = logged();
      rmSync(bakery, { recursive: true, force: true });
      makeFolder('places', 'piekarnia');
      return true;
    };

    expect(await memoryProjectsAllowCommand({ all: true }, confirm)).toBe(1);

    expect(shown).toContain(`    storage: ${listProjects()[0]?.anchor.path}`);
    expect(shown).toContain(`    checkout: ${bakery}`);
    expect(errored()).toContain('no longer belongs to');
    expect(listProjects()[0]?.consent).toBe(false);
  });

  it('allow --all exits 0 when everything it lists is already allowed', async () => {
    notesMemory('-root');
    expect(await memoryProjectsAllowCommand({ name: '-root', yes: true })).toBe(0);

    expect(await memoryProjectsAllowCommand({ all: true, yes: true })).toBe(0);
    expect(logged()).toContain('Everything listed is already allowed.');
  });

  // A file where the projects folder should be cannot be listed. Windows reports that differently, so the test is skipped there.
  it.skipIf(process.platform === 'win32')(
    'deny by a project name still withdraws it when the notes folders cannot be read, with a warning',
    async () => {
      const bakery = makeFolder('places', 'piekarnia');
      await memoryProjectsAllowCommand({ project: bakery, yes: true });
      mkdirSync(join(root, 'claude'), { recursive: true });
      writeFileSync(join(root, 'claude', 'projects'), 'not a folder');

      expect(memoryProjectsDenyCommand({ name: 'piekarnia' })).toBe(0);

      expect(errored()).toContain('the notes folders were not read');
      expect(resolveProject(bakery)?.consent).toBe(false);
    },
  );
});
