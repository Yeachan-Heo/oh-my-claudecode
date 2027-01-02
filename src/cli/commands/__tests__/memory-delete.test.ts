/**
 * `omc memory delete <id>`, run against a temporary project with a real entry. The copy list and the copy removal are replaced by
 * fakes, so each test sets which copies exist and how their removal goes. The entry removal is the real one, except where a test
 * makes it stop. Each test sets HOME, USERPROFILE and OMC_HOME before any state is written.
 */
import { Command } from 'commander';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { approveEntry, approveGlobalEntry, isApproved, isGlobalApproved } from '../../../features/memory/approvals.js';
import { createEntry, readEntry, replaceEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { planPurge, purgeEntry } from '../../../features/memory/purge.js';
import {
  type CopyList,
  listCopies,
  type OutOfReachCopy,
  purgeCopies,
  removesClaimsFromCopies,
  type SnapshotCopy,
} from '../../../features/memory/purge-copies.js';
import { registerProject } from '../../../features/memory/projects.js';
import { TEAM_KEYS_FILE } from '../../../features/memory/team-link.js';
import { shareEntry } from '../../../features/memory/team.js';
import { sha256Hex } from '../../../hooks/wiki/history.js';
import { lockPathFor } from '../../../lib/file-lock.js';
import { memoryStateRoot } from '../../../lib/memory-location.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { getNotepadPath } from '../../../hooks/notepad/index.js';
import { MEMORY_STORES } from '../../../features/memory/stores.js';
import { findTextCopies } from '../../../features/memory/store-copies.js';
import { openFtsDatabase } from '../../../lib/fts-store.js';
import { type DeleteConsent, memoryDeleteCommand, registerMemoryDeleteCommand } from '../memory-delete.js';

vi.mock('../../../features/memory/purge-copies.js', () => ({
  listCopies: vi.fn(),
  purgeCopies: vi.fn(),
  removesClaimsFromCopies: vi.fn(() => false),
}));

vi.mock('../../../features/memory/purge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../features/memory/purge.js')>();
  return { ...actual, purgeEntry: vi.fn(actual.purgeEntry) };
});

// Links need a privilege on Windows, so the link cases run on the other systems only.
const itWithLinks = process.platform === 'win32' ? it.skip : it;

const ENTRY_TEXT = 'Reservations keep port 8080.';
const SNAPSHOT: SnapshotCopy = { path: 'backups/memory-2027-01-10.ndjson', omcRoot: 'omc', id: 'alpha.md', label: 'memory-2027-01-10.ndjson' };
const LATER_SNAPSHOT: SnapshotCopy = { path: 'backups/memory-2027-01-12.ndjson', omcRoot: 'omc', id: 'alpha.md', label: 'memory-2027-01-12.ndjson' };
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

/** A project entry and a library entry with the same id, each approved with the sha256 of its own text. */
function seedSameIdApproved(): { id: string; projectSha: string; librarySha: string } {
  const id = seed();
  createEntry(globalWikiOf(project), { title: 'Port rule', body: 'Library port rule.' });
  const projectSha = sha256Hex(readFileSync(join(memoryStateRoot(project), 'wiki', id)));
  const librarySha = sha256Hex(readFileSync(join(globalWikiOf(project).wikiDir, id)));
  approveEntry(project, id, projectSha);
  approveGlobalEntry(id, librarySha);
  return { id, projectSha, librarySha };
}

/** A registered project whose .git file names a git directory that does not exist, so its memory cannot be located. */
function registerBrokenCheckout(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  registerProject(dir);
  writeFileSync(join(dir, '.git'), `gitdir: ${join(base, `${name}-missing-git-dir`)}\n`);
  return dir;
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
  const code = Number(process.exitCode ?? 0);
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

  it('under OMC_MEMORY=1 names the claims of the entry with the text in the copies it removes', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    vi.mocked(removesClaimsFromCopies).mockReturnValue(true);
    try {
      expect(await memoryDeleteCommand(id, { project, alsoBackups: true }, noTerminal().consent)).toBe(2);
      expect(logged()).toContain('Backup copies with the text and the claims of the entry removed:');
      expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(0);
    } finally {
      vi.mocked(removesClaimsFromCopies).mockReturnValue(false);
    }
    expect(logged()).toContain('Removed the text and the claims of the entry from 1 backup copy(ies).');
  });

  it('under OMC_MEMORY=1 a global entry names only the text in the copies it removes, since library snapshots hold no claims', async () => {
    const id = createEntry(globalWikiOf(project), { title: 'Port rule', body: ENTRY_TEXT }).id;
    copies({ removable: [SNAPSHOT] });
    vi.mocked(removesClaimsFromCopies).mockReturnValue(true);
    try {
      expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true, global: true })).toBe(0);
    } finally {
      vi.mocked(removesClaimsFromCopies).mockReturnValue(false);
    }
    expect(logged()).toContain('Removed the text from 1 backup copy(ies).');
    expect(logged()).not.toContain('the text and the claims of the entry');
    expect(readEntry(globalWikiOf(project), id)).toBeNull();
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

  it('removing only backup copies exits 0 and removes them, when the entry itself is already gone', async () => {
    copies({ removable: [SNAPSHOT] });
    expect(await memoryDeleteCommand('gone.md', { project, yes: true, alsoBackups: true })).toBe(0);
    expect(purgeCopies).toHaveBeenCalledWith(expect.objectContaining({ removable: [SNAPSHOT] }));
    expect(logged()).toContain('Removed the text from 1 backup copy(ies).');
  });

  it('a copy made while the question is open is listed, asked for again, and removed only once agreed: exits 0', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    const shownAtAnswer: string[] = [];
    let asks = 0;
    const confirm = vi.fn(async () => {
      asks += 1;
      shownAtAnswer.push(logged());
      if (asks === 1) copies({ removable: [SNAPSHOT, LATER_SNAPSHOT] });
      return true;
    });
    expect(await memoryDeleteCommand(id, { project, alsoBackups: true }, { interactive: true, confirm })).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(shownAtAnswer[1]).toContain(LATER_SNAPSHOT.label);
    expect(purgeCopies).toHaveBeenCalledWith(expect.objectContaining({ removable: [SNAPSHOT, LATER_SNAPSHOT] }));
    expect(logged()).toContain('Removed the text from 2 backup copy(ies).');
    expect(readEntry(project, id)).toBeNull();
  });

  it('a copy made while the question is open and refused on the second question removes nothing', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    let asks = 0;
    const confirm = vi.fn(async () => {
      asks += 1;
      if (asks === 1) {
        copies({ removable: [SNAPSHOT, LATER_SNAPSHOT] });
        return true;
      }
      return false;
    });
    expect(await memoryDeleteCommand(id, { project, alsoBackups: true }, { interactive: true, confirm })).toBe(1);
    expect(purgeCopies).not.toHaveBeenCalled();
    expect(readEntry(project, id)).not.toBeNull();
    expect(logged()).toContain('Nothing was deleted.');
  });

  it('with --yes, a copy that appears before the removal stops the run and removes nothing', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT, LATER_SNAPSHOT] });
    vi.mocked(listCopies).mockReturnValueOnce({ removable: [SNAPSHOT], outOfReach: [] });
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(1);
    expect(errored()).toContain(LATER_SNAPSHOT.label);
    expect(purgeCopies).not.toHaveBeenCalled();
    expect(readEntry(project, id)).not.toBeNull();
  });
});

describe('memory delete: partial failure', () => {
  it('exits 1 and lists what is left when the entry removal stops with items still there', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    vi.mocked(purgeEntry).mockImplementationOnce((plan) => ({ done: [], remaining: plan.items, skipped: [] }));
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(1);
    expect(errored()).toContain('Still there:');
    expect(errored()).toContain(id);
    expect(purgeCopies).not.toHaveBeenCalled();
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('does not say the entry is deleted when the removal removed nothing, and exits 1', async () => {
    const id = seed();
    const other = join(base, 'other-memory');
    vi.mocked(purgeEntry).mockImplementationOnce(() => ({
      done: [],
      remaining: [{ kind: 'recall', path: join(other, 'state', 'memory-recall.json') }],
      skipped: [{ kind: 'failed', path: other, reason: 'EACCES: permission denied' }],
    }));
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(logged()).not.toContain('Deleted entry');
    expect(errored()).toContain('Projects where the change failed:');
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('lists each other project whose memory could not be changed, finishes the rest of the run, and exits 1', async () => {
    const id = seed();
    const copy = shareEntry(project, id).path;
    copies({ removable: [SNAPSHOT] });
    const other = join(base, 'other-memory');
    const realPurge = await vi.importActual<typeof import('../../../features/memory/purge.js')>('../../../features/memory/purge.js');
    // The entry of this project is really removed; the other project's copy stays, as the real purge leaves it.
    vi.mocked(purgeEntry).mockImplementationOnce(plan => ({
      ...realPurge.purgeEntry(plan),
      remaining: [{ kind: 'recall', path: join(other, 'state', 'memory-recall.json') }],
      skipped: [{ kind: 'failed', path: other, reason: 'EACCES: permission denied' }],
    }));
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(1);
    expect(readEntry(project, id)).toBeNull();
    expect(existsSync(copy)).toBe(false);
    expect(logged()).toContain('Commit that removal');
    expect(purgeCopies).toHaveBeenCalledWith(expect.objectContaining({ removable: [SNAPSHOT] }));
    expect(logged()).toContain('Removed the text from 1 backup copy(ies).');
    expect(errored()).toContain('Projects where the change failed:');
    expect(errored()).toContain(`  ${other}: EACCES: permission denied`);
    expect(logged()).toContain('Deleted entry ');
    expect(logged()).toContain('in the places that could be changed.');
    expect(errored()).toContain('The change failed in the places listed above: the entry is still in them.');
    expect(errored()).not.toContain('Not everything was checked');
    expect(errored()).not.toContain('memory delete failed');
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

  it('stops part way with the error, names the team copy it removed, and a repeated run finishes the rest', async () => {
    const id = seed();
    const copy = shareEntry(project, id).path;
    const realPurge = await vi.importActual<typeof import('../../../features/memory/purge.js')>('../../../features/memory/purge.js');
    // The team copy goes first; the run then stops before the page is removed.
    vi.mocked(purgeEntry).mockImplementationOnce(plan => {
      const first = realPurge.purgeEntry({ ...plan, items: plan.items.filter(item => item.kind === 'shared') });
      return { ...first, remaining: plan.items.filter(item => item.kind !== 'shared'), error: 'wiki lock busy' };
    });
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(existsSync(copy)).toBe(false);
    expect(logged()).toContain('Commit that removal');
    expect(errored()).toContain('wiki lock busy');
    expect(errored()).toContain('Still there:');
    expect(readEntry(project, id)).not.toBeNull();

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(readEntry(project, id)).toBeNull();
  });

  it('after a team copy is removed, a failed backup copy removal still reminds about the commit and exits 1', async () => {
    const id = seed();
    const copy = shareEntry(project, id).path;
    copies({ removable: [SNAPSHOT] });
    vi.mocked(purgeCopies).mockReturnValue({ done: [], remaining: [SNAPSHOT], error: 'copy is read-only' });
    expect(await memoryDeleteCommand(id, { project, yes: true, alsoBackups: true })).toBe(1);
    expect(existsSync(copy)).toBe(false);
    expect(logged().split('Commit that removal')).toHaveLength(2);
    expect(logged()).not.toContain('item(s) before the stop');
    expect(errored()).toContain('copy is read-only');
  });

  it('names the team copies without a key when the team key file is gone, and exits 1 again on a repeat', async () => {
    const id = seed();
    const copy = shareEntry(project, id).path;
    rmSync(join(memoryStateRoot(project), 'wiki', TEAM_KEYS_FILE));

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(readEntry(project, id)).toBeNull();
    expect(existsSync(copy)).toBe(true);
    expect(logged()).toContain('Copies without a key, not checked:');
    expect(logged()).toContain(basename(copy));
    expect(errored()).toContain('Not everything was checked');

    logs = [];
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(logged()).toContain('Copies without a key, not checked:');
    expect(existsSync(copy)).toBe(true);
  });

  it('does not name a team copy of another entry, with another title, when the team key file is gone, and exits 0', async () => {
    const other = createEntry(project, { title: 'Bakery hours', body: 'Bakery opens at six.' }).id;
    const copy = shareEntry(project, other).path;
    const id = seed();
    rmSync(join(memoryStateRoot(project), 'wiki', TEAM_KEYS_FILE));

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(readEntry(project, id)).toBeNull();
    expect(existsSync(copy)).toBe(true);
    expect(logged()).not.toContain('Copies without a key');
    expect(errored()).not.toContain('Not everything was checked');
  });

  it('names a team folder file that cannot be read, removes the entry and its team copy, and leaves the unreadable file', async () => {
    const id = seed();
    const copy = shareEntry(project, id).path;
    const unreadable = join(dirname(copy), 'unreadable-copy.md');
    mkdirSync(unreadable);

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(readEntry(project, id)).toBeNull();
    expect(existsSync(copy)).toBe(false);
    expect(logged()).toContain('Commit that removal');
    expect(logged()).toContain('Unreadable files, not checked:');
    expect(logged()).toContain(basename(unreadable));
    expect(errored()).toContain('Not everything was checked');
    expect(existsSync(unreadable)).toBe(true);
  });

  it('names a registered project that cannot be read under Projects not checked, removes the library entry, and exits 1', async () => {
    const id = createEntry(globalWikiOf(project), { title: 'Port rule', body: 'Library port rule.' }).id;
    const broken = registerBrokenCheckout('broken-checkout');

    expect(await memoryDeleteCommand(id, { project, yes: true, global: true })).toBe(1);
    expect(readEntry(globalWikiOf(project), id)).toBeNull();
    expect(logged()).toContain('Projects not checked:');
    expect(logged()).toContain(broken);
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

describe('memory delete: library entry in the home directory', () => {
  it('deletes a library entry of the home directory with --global, and creates no .omc there', async () => {
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    const id = createEntry(globalWikiOf(home), { title: 'Home rule', body: 'Home keeps the shared rule.' }).id;

    expect(await memoryDeleteCommand(id, { project: home, yes: true, global: true })).toBe(0);

    expect(readEntry(globalWikiOf(home), id)).toBeNull();
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('refuses a project entry in the home directory, exits 1, and deletes nothing', async () => {
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    const id = createEntry(globalWikiOf(home), { title: 'Home rule', body: 'Home keeps the shared rule.' }).id;

    expect(await memoryDeleteCommand(id, { project: home, yes: true })).toBe(1);

    expect(errored()).toContain('memory delete failed');
    expect(readEntry(globalWikiOf(home), id)).not.toBeNull();
    expect(existsSync(join(home, '.omc'))).toBe(false);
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

  it('says there is no such entry, exits 1 and asks nothing when the id is unknown', async () => {
    seed();
    const { consent, confirm } = terminal(true);
    expect(await memoryDeleteCommand('nothing-here.md', { project }, consent)).toBe(1);
    expect(errored()).toContain('No entry nothing-here.md in project');
    expect(logged()).not.toContain('Deleted entry');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('says there is no such entry when a search index exists, removes the leftover index and exits 1', async () => {
    const id = seed();
    const index = join(memoryStateRoot(project), 'state', 'index', 'memory.db');
    mkdirSync(dirname(index), { recursive: true });
    writeFileSync(index, ENTRY_TEXT);
    expect(await memoryDeleteCommand('typo.md', { project, yes: true })).toBe(1);
    expect(errored()).toContain('No entry typo.md');
    expect(logged()).not.toContain('Deleted entry');
    expect(existsSync(index)).toBe(false);
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('says where a library entry is when the id is only in the library, and deletes nothing', async () => {
    const libraryId = createEntry(globalWikiOf(project), { title: 'Bakery hours', body: 'Open at six.' }).id;
    expect(await memoryDeleteCommand(libraryId, { project, yes: true })).toBe(1);
    expect(errored()).toContain('use --global');
    expect(readEntry(globalWikiOf(project), libraryId)).not.toBeNull();
  });

  it('deletes the project entry and says the library entry with the same id stays', async () => {
    const id = seed();
    createEntry(globalWikiOf(project), { title: 'Port rule', body: 'Library port rule.' });
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(logged()).toContain('The global library has another entry');
    expect(readEntry(project, id)).toBeNull();
    expect(readEntry(globalWikiOf(project), id)).not.toBeNull();
  });

  it('deletes the library entry with --global and says the project entry with the same id stays', async () => {
    const id = seed();
    createEntry(globalWikiOf(project), { title: 'Port rule', body: 'Library port rule.' });
    expect(await memoryDeleteCommand(id, { project, yes: true, global: true })).toBe(0);
    expect(logged()).toContain('The project has another entry');
    expect(readEntry(globalWikiOf(project), id)).toBeNull();
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('removes the team copy of the entry and says that its removal must be committed', async () => {
    const id = seed();
    const copy = shareEntry(project, id).path;
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(existsSync(copy)).toBe(false);
    expect(logged()).toContain('Commit that removal');
  });

  it('keeps a team copy another person made with the same title and creation time, and exits 0', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2027, 0, 15, 12));
      const id = seed();
      const copy = shareEntry(project, id).path;
      const colleague = join(base, 'colleague');
      mkdirSync(colleague, { recursive: true });
      const theirs = shareEntry(colleague, createEntry(colleague, { title: 'Port rule', body: 'Library port rule.' }).id).path;
      const theirText = readFileSync(theirs, 'utf8');
      writeFileSync(copy, theirText);

      expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
      expect(readEntry(project, id)).toBeNull();
      expect(readFileSync(copy, 'utf8')).toBe(theirText);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the team folder and exits 1 when the team keys cannot be read, and removes the rest of the entry', async () => {
    const id = seed();
    const copy = shareEntry(project, id).path;
    writeFileSync(join(memoryStateRoot(project), 'wiki', TEAM_KEYS_FILE), '{"keys": ');

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);
    expect(logged()).toContain('Unreadable files, not checked:');
    expect(errored()).toContain('Not everything was checked');
    expect(readEntry(project, id)).toBeNull();
    expect(existsSync(copy)).toBe(true);
  });

  it('names the page that the deleted replacement superseded, and says no decision applies to it', async () => {
    const old = createEntry(project, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2026-12-30' });
    const before = readEntry(project, old.id)!;
    const next = replaceEntry(
      project,
      old.id,
      { title: 'Cache TTL v2', body: 'Cache TTL is 60 seconds.', decidedOn: '2026-12-31' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'req-delete-predecessor' },
    );

    expect(await memoryDeleteCommand(next.id, { project, yes: true })).toBe(0);
    expect(logged()).toContain(old.id);
    expect(logged()).toContain('no decision applies');
    expect(readEntry(project, old.id)).toMatchObject({ lifecycle: 'superseded' });
    expect(readEntry(project, old.id)?.supersededBy).toBeUndefined();
  });

  it('with only the superseded mark of a deleted entry left, says there is no entry, removes the mark and exits 1', async () => {
    const old = createEntry(project, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2026-12-30' });
    const before = readEntry(project, old.id)!;
    const next = replaceEntry(
      project,
      old.id,
      { title: 'Cache TTL v2', body: 'Cache TTL is 60 seconds.', decidedOn: '2026-12-31' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'req-delete-mark' },
    );
    // An earlier run removed the replacement and everything that names it, but not the superseded_by of the page it replaced.
    const earlier = planPurge(project, next.id, 'project');
    purgeEntry({ ...earlier, items: earlier.items.filter(item => item.kind !== 'predecessor') });
    expect(readEntry(project, next.id)).toBeNull();

    expect(await memoryDeleteCommand(next.id, { project, yes: true })).toBe(1);
    expect(errored()).toContain(`No entry ${next.id} in project`);
    expect(logged()).not.toContain('Deleted entry');
    expect(logged()).toContain('Removed 1 leftover item(s)');
    expect(logged()).toContain(old.id);
    expect(readEntry(project, old.id)).toMatchObject({ lifecycle: 'superseded' });
    expect(readEntry(project, old.id)?.supersededBy).toBeUndefined();
  });

  it('with only the superseded mark of a deleted library entry left, does not point to the global library', async () => {
    const old = createEntry(globalWikiOf(project), { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2026-12-30' });
    const before = readEntry(globalWikiOf(project), old.id)!;
    const next = replaceEntry(
      globalWikiOf(project),
      old.id,
      { title: 'Cache TTL v2', body: 'Cache TTL is 60 seconds.', decidedOn: '2026-12-31' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'req-delete-global-mark' },
    );
    const earlier = planPurge(project, next.id, 'global');
    purgeEntry({ ...earlier, items: earlier.items.filter(item => item.kind !== 'predecessor') });

    expect(await memoryDeleteCommand(next.id, { project, yes: true })).toBe(1);
    expect(errored()).toContain(`No entry ${next.id} in project`);
    expect(errored()).not.toContain('use --global');
    expect(readEntry(globalWikiOf(project), old.id)?.supersededBy).toBe(next.id);
  });
});

describe('memory delete: approvals and other registered projects', () => {
  it('with --global, an id that only the project has deletes nothing and keeps the project entry and its approval', async () => {
    const id = seed();
    const sha = sha256Hex(readFileSync(join(memoryStateRoot(project), 'wiki', id)));
    approveEntry(project, id, sha);
    expect(await memoryDeleteCommand(id, { project, yes: true, global: true })).toBe(1);
    expect(readEntry(project, id)).not.toBeNull();
    expect(isApproved(project, id, sha)).toBe(true);
  });

  it('with --global, deletes the library entry and keeps the project approval of the same id', async () => {
    const { id, projectSha } = seedSameIdApproved();
    expect(await memoryDeleteCommand(id, { project, yes: true, global: true })).toBe(0);
    expect(readEntry(globalWikiOf(project), id)).toBeNull();
    expect(isApproved(project, id, projectSha)).toBe(true);
  });

  it('deletes the project entry and keeps the library approval of the same id', async () => {
    const { id, librarySha } = seedSameIdApproved();
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(readEntry(project, id)).toBeNull();
    expect(isGlobalApproved(id, librarySha)).toBe(true);
  });

  it('deletes the project entry when another registered project has a broken git link', async () => {
    const id = seed();
    registerBrokenCheckout('broken-link');
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(readEntry(project, id)).toBeNull();
  });

  itWithLinks('deletes the project entry when another registered project has a state folder that links outside it', async () => {
    const id = seed();
    const linked = join(base, 'linked-state');
    mkdirSync(linked, { recursive: true });
    registerProject(linked);
    const outside = join(base, 'outside-state');
    mkdirSync(join(outside, 'index'), { recursive: true });
    writeFileSync(join(outside, 'index', 'memory.db'), 'index');
    mkdirSync(join(linked, '.omc'), { recursive: true });
    symlinkSync(outside, join(linked, '.omc', 'state'));
    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);
    expect(readEntry(project, id)).toBeNull();
  });

  it('with --global, deletes the library entry from the readable projects, names the broken one and exits 1', async () => {
    const libraryId = createEntry(globalWikiOf(project), { title: 'Bakery hours', body: 'Open at six.' }).id;
    const stem = libraryId.slice(0, -'.md'.length);
    const broken = registerBrokenCheckout('broken-global');
    const good = join(base, 'good-global');
    mkdirSync(good, { recursive: true });
    registerProject(good);
    const goodRecall = join(memoryStateRoot(good), 'state', 'memory-recall.json');
    mkdirSync(dirname(goodRecall), { recursive: true });
    writeFileSync(
      goodRecall,
      JSON.stringify({
        turn: 2,
        injected: { [`global:${stem}`]: { turn: 2, sha256: 'a'.repeat(64), preview: 'Open at six.' } },
        freeInjected: {},
        pointed: {},
        seen: {},
      }),
    );

    expect(await memoryDeleteCommand(libraryId, { project, yes: true, global: true })).toBe(1);

    expect(readEntry(globalWikiOf(project), libraryId)).toBeNull();
    expect(readFileSync(goodRecall, 'utf8')).not.toContain(`global:${stem}`);
    expect(logged()).toContain(broken);
    expect(logged()).toContain('in the places that could be read');
    expect(errored()).toContain('Not everything was checked');
  });

  it('with --global, a registered project whose folder was deleted is left out, and the delete exits 0', async () => {
    const libraryId = createEntry(globalWikiOf(project), { title: 'Bakery hours', body: 'Open at six.' }).id;
    const gone = join(base, 'gone-global');
    mkdirSync(gone, { recursive: true });
    registerProject(gone);
    rmSync(gone, { recursive: true, force: true });

    expect(await memoryDeleteCommand(libraryId, { project, yes: true, global: true })).toBe(0);

    expect(readEntry(globalWikiOf(project), libraryId)).toBeNull();
    expect(logged()).not.toContain('Stores not checked');
  });
});

describe('memory delete: copies in other stores', () => {
  /** Writes the text into the notepad, a store the purge does not change, and returns its file. */
  function seedNotepad(text: string): string {
    const path = getNotepadPath(project);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${text}\n`);
    return path;
  }

  /** Puts a file that is not a SQLite database where the observation store keeps its database. */
  function breakObservations(): void {
    const path = MEMORY_STORES.find(store => store.id === 'observations')?.locate(project)[0];
    if (path === undefined) throw new Error('the observation store names no place');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not a database\n');
  }

  it('names a copy in a store the purge does not reach, deletes the entry, leaves the copy, and exits 1', async () => {
    const id = seed();
    const notes = seedNotepad(ENTRY_TEXT);

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);

    expect(readEntry(project, id)).toBeNull();
    expect(readFileSync(notes, 'utf8')).toContain(ENTRY_TEXT);
    expect(logged()).toContain('Copies in other stores. Nothing is removed unless a row key is given with --copy:');
    expect(logged()).toContain('a summary that keeps fewer words, or a text in another language, is not found');
  });

  it('names a summary or a reworded text that keeps most of the words of the entry as a possible copy, and leaves it', async () => {
    const id = seed();
    const notes = seedNotepad('Reservations keep port 8080 for the rule, as the summary says.');

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);

    expect(readEntry(project, id)).toBeNull();
    expect(readFileSync(notes, 'utf8')).toContain('Reservations keep port 8080 for the rule');
    expect(logged()).toContain('notepad: possible copy: a summary or a reworded text that keeps most of its words');
  });

  it('with a unique text, deletes the entry, names each copy left in a store the purge does not change, and the store not checked', async () => {
    const unique = 'Unique-handover-7f3a2c keeps the rule for the team.';
    const id = createEntry(project, { title: 'Unique rule', body: unique }).id;
    const notes = seedNotepad(unique);
    breakObservations();

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);

    expect(readEntry(project, id)).toBeNull();
    const left = findTextCopies(project, { title: '', body: unique });
    expect(left.copies.map(copy => copy.storeId)).toEqual(['notepad']);
    expect(left.unchecked.map(place => place.storeId)).toContain('observations');
    expect(logged()).toContain(notes);
    expect(logged()).toContain('Stores not checked:');
    expect(logged()).toContain('Not promised gone');
  });

  it('changes no store when the answer is no: the copy stays as it was and the entry stays', async () => {
    const id = seed();
    const notes = seedNotepad(ENTRY_TEXT);
    const before = readFileSync(notes, 'utf8');
    const { consent } = terminal(false);

    expect(await memoryDeleteCommand(id, { project }, consent)).toBe(1);

    expect(readFileSync(notes, 'utf8')).toBe(before);
    expect(readEntry(project, id)).not.toBeNull();
    expect(logged()).toContain('Copies in other stores. Nothing is removed unless a row key is given with --copy:');
    expect(logged()).toContain('Nothing was deleted.');
  });

  it('names a store that cannot be read, and does not say the entry is gone from every place', async () => {
    const id = seed();
    breakObservations();

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);

    expect(logged()).toContain('Stores not checked:');
    expect(logged()).toContain('observations');
    expect(logged()).toContain('Not promised gone');
  });

  it('without OMC_MEMORY=1 the delete looks at no other store, and its output has no copies and no stores not checked', async () => {
    vi.stubEnv('OMC_MEMORY', '0');
    const id = seed();
    const notes = seedNotepad(ENTRY_TEXT);
    const before = readFileSync(notes, 'utf8');

    await memoryDeleteCommand(id, { project, yes: true });

    expect(logged()).toContain(`Entry ${id} in project`);
    expect(logged()).not.toContain('Copies in other stores');
    expect(logged()).not.toContain('Stores not checked');
    expect(logged()).not.toContain('a summary that keeps fewer words, or a text in another language, is not found');
    expect(readFileSync(notes, 'utf8')).toBe(before);
  });

  it('with --global from the home directory, names a copy in a registered project and exits 1', async () => {
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    const text = 'Home keeps the shared port rule.';
    const id = createEntry(globalWikiOf(home), { title: 'Home rule', body: text }).id;
    const checkout = join(base, 'registered-copy');
    mkdirSync(checkout, { recursive: true });
    registerProject(checkout);
    const notes = getNotepadPath(checkout);
    mkdirSync(dirname(notes), { recursive: true });
    writeFileSync(notes, `${text}\n`);

    expect(await memoryDeleteCommand(id, { project: home, yes: true, global: true })).toBe(1);

    expect(readEntry(globalWikiOf(home), id)).toBeNull();
    expect(readFileSync(notes, 'utf8')).toContain(text);
    expect(logged()).toContain('Copies in other stores. Nothing is removed unless a row key is given with --copy:');
    expect(logged()).toContain(`notepad: copy of the whole text at line 1 in ${notes}`);
  });
});

describe('memory delete: choosing copy rows from the list', () => {
  const NEIGHBOUR_FIRST = 'Unrelated first line of the notes.';
  const NEIGHBOUR_LAST = 'Unrelated last line of the notes.';

  /** Writes the lines into the notepad, a store the purge does not change, and returns its file. */
  function seedNotepadLines(lines: string[]): string {
    const path = getNotepadPath(project);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${lines.join('\n')}\n`);
    return path;
  }

  /** The key the list shows for the row of this store whose preview is `text`. */
  function keyShownIn(storeId: string, text: string): string {
    const shown = logs
      .map(line => line.trimStart())
      .find(line => line.startsWith('[') && line.includes(`] ${storeId}: `) && line.includes(`"${text}"`));
    const key = /^\[([0-9a-f]{12})\]/.exec(shown ?? '')?.[1];
    if (key === undefined) throw new Error(`no row of ${storeId} with this text in the list: ${logged()}`);
    return key;
  }

  /** The key the list shows for the row whose preview is `text`. */
  function keyShownFor(text: string): string {
    const shown = logs.map(line => line.trimStart()).find(line => line.startsWith('[') && line.includes(`"${text}"`));
    const key = /^\[([0-9a-f]{12})\]/.exec(shown ?? '')?.[1];
    if (key === undefined) throw new Error(`no row with this text in the list: ${logged()}`);
    return key;
  }

  it('with no row chosen, changes no line of the other store and deletes only the entry', async () => {
    const id = seed();
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, ENTRY_TEXT, NEIGHBOUR_LAST]);
    const before = readFileSync(notes, 'utf8');

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);

    expect(readFileSync(notes, 'utf8')).toBe(before);
    expect(readEntry(project, id)).toBeNull();
  });

  it('removes only the chosen line, keeps its neighbours, and lists the key before the choice', async () => {
    const id = seed();
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, ENTRY_TEXT, NEIGHBOUR_LAST]);

    expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
    expect(readFileSync(notes, 'utf8')).toContain(ENTRY_TEXT);
    const key = keyShownFor(ENTRY_TEXT);

    await memoryDeleteCommand(id, { project, yes: true, copy: [key] });

    expect(readFileSync(notes, 'utf8')).toBe(`${NEIGHBOUR_FIRST}\n${NEIGHBOUR_LAST}\n`);
    expect(readEntry(project, id)).toBeNull();
    expect(logged()).toContain('Removed the copy row');
  });

  it('does not remove a line whose text changed between the list and the choice, and keeps the entry', async () => {
    const id = seed();
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, ENTRY_TEXT, NEIGHBOUR_LAST]);
    expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
    const key = keyShownFor(ENTRY_TEXT);
    writeFileSync(notes, `${NEIGHBOUR_FIRST}\nReservations keep port 8080, edited after the list.\n${NEIGHBOUR_LAST}\n`);

    expect(await memoryDeleteCommand(id, { project, yes: true, copy: [key] })).toBe(1);

    expect(readFileSync(notes, 'utf8')).toContain('edited after the list');
    expect(readEntry(project, id)).not.toBeNull();
    expect(errored()).toContain(`no removable copy row with key ${key}`);
  });

  it('names a chosen row that a running process holds a lock on, keeps it, and keeps the entry', async () => {
    const id = seed();
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, ENTRY_TEXT, NEIGHBOUR_LAST]);
    expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
    const key = keyShownFor(ENTRY_TEXT);
    const before = readFileSync(notes, 'utf8');
    writeFileSync(lockPathFor(notes), '{}');

    expect(await memoryDeleteCommand(id, { project, yes: true, copy: [key] })).toBe(1);

    expect(readFileSync(notes, 'utf8')).toBe(before);
    expect(readEntry(project, id)).not.toBeNull();
    expect(errored()).toContain('in use: a running process holds a lock beside this file');
  });

  it('names a key that is not in the list, and deletes nothing', async () => {
    const id = seed();
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, ENTRY_TEXT, NEIGHBOUR_LAST]);
    const before = readFileSync(notes, 'utf8');

    expect(await memoryDeleteCommand(id, { project, yes: true, copy: ['0123456789ab'] })).toBe(1);

    expect(readFileSync(notes, 'utf8')).toBe(before);
    expect(readEntry(project, id)).not.toBeNull();
    expect(errored()).toContain('no removable copy row with key 0123456789ab');
  });

  it('repeated after the entry is gone, changes nothing and names why it stops', async () => {
    const id = seed();
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, ENTRY_TEXT, NEIGHBOUR_LAST]);
    expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
    const key = keyShownFor(ENTRY_TEXT);
    await memoryDeleteCommand(id, { project, yes: true, copy: [key] });
    const after = readFileSync(notes, 'utf8');

    expect(await memoryDeleteCommand(id, { project, yes: true, copy: [key] })).toBe(1);

    expect(readFileSync(notes, 'utf8')).toBe(after);
    expect(errored()).toContain('--copy needs the entry in memory');
  });

  it('removes a chosen row of a WAL database after an earlier read, while a connection holds it idle', async () => {
    const id = seed();
    const index = MEMORY_STORES.find(store => store.id === 'mem-index')?.locate(project)[0];
    if (index === undefined) throw new Error('the transcript index names no place');
    mkdirSync(dirname(index), { recursive: true });
    const holder = openFtsDatabase(index);
    try {
      holder.db.exec('CREATE TABLE notes (body TEXT)');
      const insert = holder.db.prepare('INSERT INTO notes (body) VALUES (?)');
      for (const body of [NEIGHBOUR_FIRST, ENTRY_TEXT, NEIGHBOUR_LAST]) insert.run(body);
      expect(existsSync(`${index}-wal`)).toBe(true);
      expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
      const key = keyShownFor(ENTRY_TEXT);

      await memoryDeleteCommand(id, { project, yes: true, copy: [key] });

      expect(errored()).not.toContain('in use');
      expect(logged()).toContain('Removed the copy row');
      expect(holder.db.prepare('SELECT body FROM notes ORDER BY rowid').all()).toEqual([
        { body: NEIGHBOUR_FIRST },
        { body: NEIGHBOUR_LAST },
      ]);
      expect(readEntry(project, id)).toBeNull();
    } finally {
      holder.close();
    }
  });

  it('lists a copy as still there, with the line and the text left in its file, when a long line is removed and a short line stays', async () => {
    const LONG_LINE = 'Deploy the billing service only from the release branch.';
    const SHORT_LINE = 'PIN: 4711-8812';
    const id = createEntry(project, { title: 'Billing rule', body: `${LONG_LINE}\n${SHORT_LINE}` }).id;
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, LONG_LINE, SHORT_LINE, NEIGHBOUR_LAST]);
    expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
    const key = keyShownFor(LONG_LINE);

    expect(await memoryDeleteCommand(id, { project, yes: true, copy: [key] })).toBe(1);

    expect(readFileSync(notes, 'utf8')).toBe(`${NEIGHBOUR_FIRST}\n${SHORT_LINE}\n${NEIGHBOUR_LAST}\n`);
    expect(readEntry(project, id)).toBeNull();
    expect(logged()).toContain(`Still there: notepad ${notes}: line 2: "${SHORT_LINE}"`);
    expect(logged()).toContain('Not promised gone');
  });

  it('lists the text left in a copy when another store refuses its row, before the run stops', async () => {
    const LONG_LINE = 'Deploy the billing service only from the release branch.';
    const SHORT_LINE = 'PIN: 4711-8812';
    const id = createEntry(project, { title: 'Billing rule', body: `${LONG_LINE}\n${SHORT_LINE}` }).id;
    const notes = seedNotepadLines([NEIGHBOUR_FIRST, LONG_LINE, SHORT_LINE, NEIGHBOUR_LAST]);
    const index = MEMORY_STORES.find(store => store.id === 'mem-index')?.locate(project)[0];
    if (index === undefined) throw new Error('the transcript index names no place');
    mkdirSync(dirname(index), { recursive: true });
    const database = openFtsDatabase(index);
    try {
      database.db.exec('CREATE TABLE notes (body TEXT)');
      database.db.prepare('INSERT INTO notes (body) VALUES (?)').run(LONG_LINE);
    } finally {
      database.close();
    }
    writeFileSync(lockPathFor(index), '{}');
    expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
    const notepadKey = keyShownIn('notepad', LONG_LINE);
    const indexKey = keyShownIn('mem-index', LONG_LINE);

    expect(await memoryDeleteCommand(id, { project, yes: true, copy: [notepadKey, indexKey] })).toBe(1);

    expect(readFileSync(notes, 'utf8')).toBe(`${NEIGHBOUR_FIRST}\n${SHORT_LINE}\n${NEIGHBOUR_LAST}\n`);
    expect(errored()).toContain('in use: a running process holds a lock beside this file');
    expect(logged()).toContain(`Still there: notepad ${notes}: line 2: "${SHORT_LINE}"`);
    expect(readEntry(project, id)).not.toBeNull();
  });

  it('lists at most 20 lines still there in a copy, and counts the rest', async () => {
    const LONG_LINE = 'Deploy the billing service only from the release branch.';
    const kept = Array.from({ length: 25 }, (_, index) => `Checkpoint ${index + 1} is kept`);
    const id = createEntry(project, { title: 'Billing rule', body: [LONG_LINE, ...kept].join('\n') }).id;
    const notes = seedNotepadLines([LONG_LINE, ...kept]);
    expect(await memoryDeleteCommand(id, { project }, noTerminal().consent)).toBe(2);
    const key = keyShownIn('notepad', LONG_LINE);

    expect(await memoryDeleteCommand(id, { project, yes: true, copy: [key] })).toBe(1);

    const stillThere = logs.filter(line => line.startsWith('  Still there: notepad '));
    expect(stillThere).toHaveLength(20);
    expect(stillThere[19]).toBe(`  Still there: notepad ${notes}: line 20: "Checkpoint 20 is kept"`);
    expect(stillThere.some(line => line.includes('Checkpoint 21 is kept'))).toBe(false);
    expect(logged()).toContain('  and 5 more still there in this copy, not listed');
  });
});

describe('memory delete: stores and team files left in place', () => {
  it.each(['replan-hints', 'ultragoal-decisions', 'wishes'])(
    'names a copy in %s as kept, with its own sentence and no key to choose, and leaves it',
    async (storeId) => {
      vi.stubEnv('OMC_WISHLIST', '1');
      const id = seed();
      const store = MEMORY_STORES.find((item) => item.id === storeId);
      if (store === undefined) throw new Error(`no store ${storeId} in the register`);
      const [path] = store.locate(project);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${ENTRY_TEXT}\n`);

      expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(1);

      expect(readEntry(project, id)).toBeNull();
      expect(readFileSync(path, 'utf8')).toBe(`${ENTRY_TEXT}\n`);
      const line = logs.find((item) => item.startsWith(`  ${storeId}: `));
      expect(line).toBeDefined();
      expect(line).toContain(`in ${path}: kept, `);
      expect(line).not.toContain('Claude Code');
      expect(line).not.toContain('--copy');
      expect(line).not.toMatch(/\[[0-9a-f]{12}\]/);
    },
  );

  it('names a team file with no tag as left in place, and names no copy of another entry there', async () => {
    const id = seed();
    const other = createEntry(project, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const otherCopy = shareEntry(project, other).path;
    const untagged = join(project, '.omc', 'wiki-shared', 'colleague.md');
    writeFileSync(untagged, '---\ntitle: "Colleague"\n---\n\n# Colleague\n\nNo team tag here.\n');

    expect(await memoryDeleteCommand(id, { project, yes: true })).toBe(0);

    expect(readEntry(project, id)).toBeNull();
    expect(existsSync(untagged)).toBe(true);
    expect(existsSync(otherCopy)).toBe(true);
    expect(logged()).toContain('Team files left as they are, with no team tag, so not copies of this entry:');
    expect(logged()).toContain(`  ${untagged}`);
    expect(logged()).not.toContain(otherCopy);
  });
});

describe('registerMemoryDeleteCommand', () => {
  it('registers delete with its options', () => {
    const memory = new Command('memory');
    registerMemoryDeleteCommand(memory);
    const deleteCmd = memory.commands.find((command) => command.name() === 'delete');
    expect(deleteCmd).toBeDefined();
    expect(deleteCmd?.options.map((option) => option.long)).toEqual(['--project', '--yes', '--also-backups', '--global', '--copy']);
  });

  it('runs through commander: --also-backups reaches the copy removal', async () => {
    const id = seed();
    copies({ removable: [SNAPSHOT] });
    expect(await cli([id, '--project', project, '--yes', '--also-backups'])).toBe(0);
    expect(purgeCopies).toHaveBeenCalledWith(expect.objectContaining({ removable: [SNAPSHOT] }));
    expect(readEntry(project, id)).toBeNull();
  });
});

