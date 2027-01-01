/**
 * `omc memory delete <id>`, run against a temporary project with a real entry. The copy list and the copy removal are replaced by
 * fakes, so each test sets which copies exist and how their removal goes. The entry removal is the real one, except where a test
 * makes it stop. Each test sets HOME, USERPROFILE and OMC_HOME before any state is written.
 */
import { Command } from 'commander';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { createEntry, readEntry } from '../../../features/memory/entries.js';
import { purgeEntry } from '../../../features/memory/purge.js';
import {
  type CopyList,
  listCopies,
  type OutOfReachCopy,
  purgeCopies,
  type SnapshotCopy,
} from '../../../features/memory/purge-copies.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { type DeleteConsent, memoryDeleteCommand, registerMemoryDeleteCommand } from '../memory-delete.js';

vi.mock('../../../features/memory/purge-copies.js', () => ({
  listCopies: vi.fn(),
  purgeCopies: vi.fn(),
}));

vi.mock('../../../features/memory/purge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../features/memory/purge.js')>();
  return { ...actual, purgeEntry: vi.fn(actual.purgeEntry) };
});

const ENTRY_TEXT = 'Reservations keep port 8080.';
const SNAPSHOT: SnapshotCopy = { path: 'backups/memory-2027-01-10.ndjson', omcRoot: 'omc', id: 'alpha.md', label: 'memory-2027-01-10.ndjson' };
const REMOTE: OutOfReachCopy = { kind: 'remote', label: 'remote sync copy' };
const DAMAGED: OutOfReachCopy = {
  kind: 'damaged-snapshot',
  label: 'damaged snapshot backups/memory-2027-01-11.ndjson: archive is truncated',
  path: 'backups/memory-2027-01-11.ndjson',
  reason: 'archive is truncated',
};

let base = '';
let project = '';
let logs: string[] = [];
let errors: string[] = [];

function logged(): string {
  return logs.join('\n');
}

function errored(): string {
  return errors.join('\n');
}

function seed(): string {
  return createEntry(project, { title: 'Port rule', body: ENTRY_TEXT }).id;
}

function copies(list: Partial<CopyList>): void {
  vi.mocked(listCopies).mockReturnValue({ removable: [], outOfReach: [], ...list });
}

/** A terminal that answers with the given value and records each question. */
function terminal(answer: boolean): { consent: DeleteConsent; confirm: Mock<(question: string) => Promise<boolean>> } {
  const confirm = vi.fn(async (_question: string) => answer);
  return { consent: { interactive: true, confirm }, confirm };
}

/** No terminal: asking would be a test failure, so the confirm function throws if it is called. */
function noTerminal(): { consent: DeleteConsent; confirm: Mock<(question: string) => Promise<boolean>> } {
  const confirm = vi.fn(async (_question: string): Promise<boolean> => {
    throw new Error('the command asked without a terminal');
  });
  return { consent: { interactive: false, confirm }, confirm };
}

/** Runs the memory command through commander with these arguments and returns its exit code. */
async function cli(args: string[]): Promise<number> {
  const program = new Command();
  registerMemoryDeleteCommand(program.command('memory'));
  await program.parseAsync(['memory', 'delete', ...args], { from: 'user' });
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return code;
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-delete-cli-')));
  project = join(base, 'repo');
  mkdirSync(project, { recursive: true });
  vi.stubEnv('HOME', join(base, 'home'));
  vi.stubEnv('USERPROFILE', join(base, 'home'));
  vi.stubEnv('OMC_HOME', join(base, 'omc'));
  vi.stubEnv('OMC_MEMORY', '1');
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'memory-delete-cli-session');
  clearWorktreeCache();
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  vi.mocked(listCopies).mockReset();
  vi.mocked(purgeCopies).mockReset();
  copies({});
  vi.mocked(purgeCopies).mockImplementation((list: CopyList) => ({ done: list.removable, remaining: [] }));
  process.exitCode = undefined;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(base, { recursive: true, force: true });
});

describe('memory delete: confirmation', () => {
  it('shows the entry and the copies before it asks, and asks once', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT], outOfReach: [REMOTE] });
    let shownAtQuestion = '';
    const confirm = vi.fn(async () => {
      shownAtQuestion = logged();
      return false;
    });
    await memoryDeleteCommand(id, { project }, { interactive: true, confirm });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(shownAtQuestion).toContain(id);
    expect(shownAtQuestion).toContain(SNAPSHOT.label);
    expect(shownAtQuestion).toContain(REMOTE.label);
  });

  it('deletes nothing and exits 1 when the answer is no', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    const { consent } = terminal(false);
    expect(await memoryDeleteCommand(id, { project, alsoBackups: true }, consent)).toBe(1);
    expect(readEntry(project, id)).not.toBeNull();
    expect(purgeCopies).not.toHaveBeenCalled();
    expect(logged()).toContain('Nothing was deleted.');
  });

  it('deletes the entry after a yes on the terminal, and exits 0', async () => {
    const id = seed();
    const { consent, confirm } = terminal(true);
    expect(await memoryDeleteCommand(id, { project }, consent)).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[0])).toContain('[y/N]');
    expect(readEntry(project, id)).toBeNull();
  });

  it('refuses without a terminal and without --yes: nothing is deleted, nothing is asked, exit 2', async () => {
    const id = seed();
    const { consent, confirm } = noTerminal();
    expect(await memoryDeleteCommand(id, { project }, consent)).toBe(2);
    expect(confirm).not.toHaveBeenCalled();
    expect(readEntry(project, id)).not.toBeNull();
    expect(errored()).toContain('--yes');
  });

  it('deletes without a terminal when --yes is given, and asks nothing', async () => {
    const id = seed();
    const { consent, confirm } = noTerminal();
    expect(await memoryDeleteCommand(id, { project, yes: true }, consent)).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(readEntry(project, id)).toBeNull();
  });
});

describe('memory delete: backup copies', () => {
  it('lists the removable copies and leaves them alone without --also-backups', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT], outOfReach: [REMOTE] });
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(purgeCopies).not.toHaveBeenCalled();
    expect(logged()).toContain('add --also-backups to remove it');
    expect(logged()).toContain(SNAPSHOT.label);
    expect(logged()).toContain(REMOTE.label);
    expect(readEntry(project, id)).toBeNull();
  });

  it('lists a damaged snapshot outside OMC, and only the removable copies are removed', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT], outOfReach: [DAMAGED] });
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(0);
    expect(purgeCopies).toHaveBeenCalledWith(expect.objectContaining({ removable: [SNAPSHOT] }));
    expect(logged()).toContain(DAMAGED.label);
  });

  it('with --also-backups removes the text from the removable copies and passes the list through', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT], outOfReach: [REMOTE] });
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(0);
    expect(purgeCopies).toHaveBeenCalledWith(expect.objectContaining({ removable: [SNAPSHOT], outOfReach: [REMOTE] }));
    expect(logged()).toContain('Removed the text from 1 backup copy(ies).');
    expect(logged()).toContain(REMOTE.label);
  });

  it('exits 1 and lists what is left when the copy removal fails, after the entry is gone', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    vi.mocked(purgeCopies).mockReturnValue({ done: [], remaining: [SNAPSHOT], error: 'copy is read-only' });
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(1);
    expect(errored()).toContain('copy is read-only');
    expect(errored()).toContain('Still there:');
    expect(errored()).toContain(SNAPSHOT.label);
    expect(readEntry(project, id)).toBeNull();
  });
});

describe('memory delete: partial failure', () => {
  it('exits 1 and lists what is left when the entry removal stops with items still there', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    vi.mocked(purgeEntry).mockImplementationOnce((plan) => ({ done: [], remaining: plan.items }));
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(1);
    expect(errored()).toContain('Still there:');
    expect(errored()).toContain(id);
    expect(purgeCopies).not.toHaveBeenCalled();
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('exits 1, names the error and lists what is still in memory when the removal throws', async () => {
    const id = seed();
    copies({});
    vi.mocked(purgeEntry).mockImplementationOnce(() => {
      throw new Error('wiki lock busy');
    });
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(errored()).toContain('wiki lock busy');
    expect(errored()).toContain('Still there:');
    expect(errored()).toContain(id);
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('a second run finishes what the first one left', async () => {
    const id = seed();
    copies({});
    vi.mocked(purgeEntry).mockImplementationOnce(() => {
      throw new Error('wiki lock busy');
    });
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(readEntry(project, id)).toBeNull();
  });
});

describe('memory delete: other cases', () => {
  it('refuses an id that is not an entry, exits 1 and removes nothing', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    expect(await memoryDeleteCommand('index.md', { project, yes: true, alsoBackups: true })).toBe(1);
    expect(errored()).toContain('not an entry id');
    expect(purgeCopies).not.toHaveBeenCalled();
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('says so and exits 0 when there is nothing to delete, without asking', async () => {
    seed();
    const { consent, confirm } = terminal(true);
    expect(await memoryDeleteCommand('nothing-here.md', { project }, consent)).toBe(0);
    expect(logged()).toContain('Nothing to delete.');
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('registerMemoryDeleteCommand', () => {
  it('registers delete with its options', () => {
    const memory = new Command('memory');
    registerMemoryDeleteCommand(memory);
    const deleteCmd = memory.commands.find((command) => command.name() === 'delete');
    expect(deleteCmd).toBeDefined();
    expect(deleteCmd?.options.map((option) => option.long)).toEqual(['--project', '--yes', '--also-backups']);
  });

  it('runs through commander: --also-backups reaches the copy removal', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    expect(await cli([id, '--project', project, '--yes', '--also-backups'])).toBe(0);
    expect(purgeCopies).toHaveBeenCalledWith(expect.objectContaining({ removable: [SNAPSHOT] }));
    expect(readEntry(project, id)).toBeNull();
  });
});

