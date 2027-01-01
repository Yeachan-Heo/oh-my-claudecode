/**
 * `omc memory projects`: list, allow, deny and remove, against a temporary state root. Each test sets HOME, USERPROFILE and OMC_HOME
 * to directories of its own before any state is written.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalStorePath, approveEntry } from '../../../features/memory/approvals.js';
import { listProjects, registerProject, resolveProject } from '../../../features/memory/projects.js';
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
    expect(optionsOf('allow')).toEqual(expect.arrayContaining(['--project', '--yes']));
    expect(optionsOf('deny')).toContain('--project');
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
