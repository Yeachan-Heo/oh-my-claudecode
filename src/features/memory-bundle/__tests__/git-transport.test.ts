import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { memorySyncStatus, type MemoryGitSyncOptions, syncMemoryGit } from '../git-transport.js';
import { buildMemoryBundle, memoryOmcRootOf } from '../collect.js';
import { writeBundleDir } from '../bundle.js';
import { deviceIdOf, syncMemory } from '../sync.js';
import { writePage } from '../../../hooks/wiki/storage.js';
import type { WikiPage } from '../../../hooks/wiki/types.js';
import { shareEntry } from '../../memory/team.js';
import { readTeamKeys } from '../../memory/team-link.js';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';
import type { UserDirective } from '../../../hooks/project-memory/types.js';
import type { MachineIdReading } from '../../../utils/cache-occupancy.js';
import { closeEvents, insertObservation, observationRows, openEvents } from '../../../../scripts/lib/observation-store.mjs';

/** The machine id this process reports; the test of a project moved to another machine changes it. */
const host = vi.hoisted(() => ({ machine: 'machine-1' }));

vi.mock('../../../utils/cache-occupancy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/cache-occupancy.js')>()),
  machineIdReading: (): MachineIdReading => ({ state: 'id', id: host.machine }),
}));

/** A project directive with the fields a test needs. */
function directiveOf(text: string): UserDirective {
  return { timestamp: Date.UTC(2026, 11, 1), directive: text, context: 'test', source: 'explicit', priority: 'normal' };
}

const REF = 'refs/omc/memory';
/** An invented device folder name, in the form the sync gives a device. */
const DEVICE = '0a1b2c3d-0000-4000-8000-000000000001';
/** A commit id that only a gitlink entry names; no object is needed for it. */
const GITLINK = '1234567890123456789012345678901234567890';
const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

/** A tree node for the remote fixtures: a regular file, a symbolic link, a submodule, or a folder. */
type Node = { file: string } | { link: string } | { gitlink: true } | { dir: Record<string, Node> };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim();
}

function blobOf(bare: string, content: string): string {
  return execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: bare, input: content, encoding: 'utf8' }).trim();
}

function entryOf(bare: string, name: string, node: Node): string {
  if ('dir' in node) return `040000 tree ${treeOf(bare, node.dir)}\t${name}`;
  if ('gitlink' in node) return `160000 commit ${GITLINK}\t${name}`;
  if ('link' in node) return `120000 blob ${blobOf(bare, node.link)}\t${name}`;
  return `100644 blob ${blobOf(bare, node.file)}\t${name}`;
}

/** Writes the tree of `dir` into the remote. `mktree` takes a name such as `..`, which a checkout would never create. */
function treeOf(bare: string, dir: Record<string, Node>): string {
  const lines = Object.entries(dir).map(([name, node]) => `${entryOf(bare, name, node)}\n`);
  return execFileSync('git', ['mktree'], { cwd: bare, input: lines.join(''), encoding: 'utf8' }).trim();
}

function commitOf(bare: string, tree: string, parent: string | undefined, message: string): string {
  return git(bare, 'commit-tree', tree, ...(parent === undefined ? [] : ['-p', parent]), '-m', message);
}

/** Makes the remote's `refs/omc/memory` a commit of the tree `root`. */
function publish(bare: string, root: Record<string, Node>): string {
  const sha = commitOf(bare, treeOf(bare, root), undefined, 'remote tree');
  git(bare, 'update-ref', REF, sha);
  return sha;
}

describe('omc memory git transport', () => {
  let dirs: string[];

  beforeEach(() => {
    dirs = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  /** A project with its own memory set and one commit, so its index and branches exist. */
  function project(): string {
    const dir = tempDir('omc-git-project-');
    dirs.push(dir);
    writeText(join(dir, 'README.md'), 'readme\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'init');
    return dir;
  }

  /** A bare repository standing for the remote. */
  function remote(): string {
    const bare = join(scratch('omc-git-remote-'), 'remote.git');
    execFileSync('git', ['init', '--bare', '--quiet', bare], { stdio: 'ignore' });
    return bare;
  }

  function options(projectRoot: string, address: string, extra: Partial<MemoryGitSyncOptions> = {}): MemoryGitSyncOptions {
    return { projectRoot, remote: address, allowNonPrivate: true, ...extra };
  }

  function refFiles(bare: string): string[] {
    return git(bare, 'ls-tree', '-r', '--name-only', REF).split('\n').filter(Boolean);
  }

  function idOf(projectRoot: string): string {
    return deviceIdOf(projectRoot).id;
  }

  async function notesOf(projectRoot: string): Promise<string[]> {
    return ((await loadProjectMemory(projectRoot))?.customNotes ?? []).map((entry) => entry.content);
  }

  /** The index and the branches of a project: what a sync must not change. */
  function indexAndBranches(projectRoot: string): string {
    return `${git(projectRoot, 'for-each-ref')}\n${git(projectRoot, 'ls-files', '--stage')}`;
  }

  /**
   * Puts a `gh` that prints `stdout` and exits with `status` first on the PATH, so no GitHub call leaves the machine. On Windows it is a
   * gh.cmd, the shape of an installed command file; the product finds it by its PATHEXT name.
   */
  function fakeGh(stdout: string, status: number): void {
    const bin = scratch('omc-git-gh-');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho ${stdout}\nexit ${status}\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'gh.cmd'), `@echo off\r\necho ${stdout}\r\nexit /b ${status}\r\n`);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  }

  it('two clones that write at the same time both keep their entries', async () => {
    const bare = remote();
    const a = project();
    const b = project();
    await writeProjectMemory(a, [note('from A')]);
    await writeProjectMemory(b, [note('from B')]);

    const [reportA, reportB] = await Promise.all([
      syncMemoryGit(options(a, bare, { yes: true })),
      syncMemoryGit(options(b, bare, { yes: true })),
    ]);

    expect([reportA.code, reportB.code]).toEqual([0, 0]);
    const files = refFiles(bare);
    expect(files.some((file) => file.startsWith(`${idOf(a)}/`))).toBe(true);
    expect(files.some((file) => file.startsWith(`${idOf(b)}/`))).toBe(true);
  });

  it('repeats from the new remote head after a rejected push, and keeps the entries of both clones', async () => {
    const bare = remote();
    const a = project();
    const b = project();
    await writeProjectMemory(a, [note('from A')]);
    await writeProjectMemory(b, [note('from B')]);
    expect((await syncMemoryGit(options(a, bare, { yes: true }))).code).toBe(0);

    // Another clone moves the ref during the first push of B: the pre-receive hook sets the ref and rejects the push, once.
    const first = git(bare, 'rev-parse', REF);
    const other = commitOf(bare, git(bare, 'rev-parse', `${first}^{tree}`), first, 'written by another clone');
    const marker = join(dirname(bare), 'rejected-once');
    // Git refuses ref updates inside the quarantine of a pre-receive hook, so the hook leaves it first.
    writeFileSync(
      join(bare, 'hooks', 'pre-receive'),
      `#!/bin/sh\nif [ ! -e "${marker}" ]; then\n  : > "${marker}"\n  unset GIT_QUARANTINE_PATH\n  git update-ref ${REF} ${other}\n  echo "moved by another clone" >&2\n  exit 1\nfi\nexit 0\n`,
      { mode: 0o755 },
    );

    const report = await syncMemoryGit(options(b, bare, { yes: true }));

    expect(report.code).toBe(0);
    expect(report.pushed).toBe(true);
    expect(existsSync(marker)).toBe(true);
    expect(git(bare, 'rev-list', REF).split('\n')).toContain(other);
    expect(refFiles(bare)).toEqual(expect.arrayContaining([`${idOf(a)}/index.md`, `${idOf(b)}/index.md`]));
  });

  it('refuses a remote whose device folder is a link before checkout, and leaves the file outside the clone untouched', async () => {
    const bare = remote();
    const outside = scratch('omc-git-outside-');
    writeFileSync(join(outside, 'keep.md'), 'keep\n');
    publish(bare, { [DEVICE]: { link: outside } });
    const local = project();

    const report = await syncMemoryGit(options(local, bare, { yes: true }));

    expect(report.code).toBe(2);
    expect(report.messages.join('\n')).toMatch(/120000/);
    expect(readFileSync(join(outside, 'keep.md'), 'utf8')).toBe('keep\n');
    expect(readdirSync(outside)).toEqual(['keep.md']);
    expect(memorySyncStatus(local).head).toBeNull();
  });

  it.each<[string, Record<string, Node>]>([
    ['a submodule', { [DEVICE]: { dir: { sub: { gitlink: true } } } }],
    ['a .gitattributes file', { '.gitattributes': { file: '* text=auto\n' } }],
    [
      'a ../ path that leaves the clone',
      { [DEVICE]: { dir: { '..': { dir: { '..': { dir: { 'escape.md': { file: 'escaped\n' } } } } } } } },
    ],
  ])('refuses %s before checkout', async (_name, tree) => {
    const bare = remote();
    publish(bare, tree);
    const local = project();

    const report = await syncMemoryGit(options(local, bare, { yes: true }));

    expect(report.code).toBe(2);
    expect(existsSync(join(getOmcRoot(local), 'state', 'memory-sync', 'escape.md'))).toBe(false);
    expect(memorySyncStatus(local).head).toBeNull();
  });

  it('does not import an unknown device or a new skill without yes, and imports them with yes', async () => {
    const bare = remote();
    const a = project();
    const b = project();
    const idA = idOf(a);
    await writeProjectMemory(a, [note('from A')]);
    expect((await syncMemoryGit(options(a, bare, { yes: true }))).code).toBe(0);

    await writeProjectMemory(b, [note('from B')]);
    const unknown = await syncMemoryGit(options(b, bare));
    expect(unknown.code).toBe(3);
    expect(unknown.held).toEqual([`${idA}: new device`]);
    expect(await notesOf(b)).not.toContain('from A');

    const approved = await syncMemoryGit(options(b, bare, { yes: true }));
    expect(approved.code).toBe(0);
    expect(approved.approved).toEqual([`${idA}: new device`]);
    expect(await notesOf(b)).toContain('from A');

    // A new skill of a known device is held too.
    writeText(join(a, '.omc', 'skills', 'review.md'), 'review v1\n');
    expect((await syncMemoryGit(options(a, bare, { yes: true }))).code).toBe(0);
    const heldSkill = await syncMemoryGit(options(b, bare));
    expect(heldSkill.code).toBe(3);
    expect(heldSkill.held).toEqual([`${idA}: skill:.omc/skills/review.md is new`]);
    expect(existsSync(join(b, '.omc', 'skills', 'review.md'))).toBe(false);
    expect((await syncMemoryGit(options(b, bare, { yes: true }))).code).toBe(0);
    expect(readFileSync(join(b, '.omc', 'skills', 'review.md'), 'utf8')).toContain('review v1');

    // A changed skill is held as well: the copy of B keeps v1 until yes.
    writeText(join(a, '.omc', 'skills', 'review.md'), 'review v2\n');
    expect((await syncMemoryGit(options(a, bare, { yes: true }))).code).toBe(0);
    const heldChange = await syncMemoryGit(options(b, bare));
    expect(heldChange.code).toBe(3);
    expect(heldChange.held).toEqual([`${idA}: skill:.omc/skills/review.md changed`]);
    expect(readFileSync(join(b, '.omc', 'skills', 'review.md'), 'utf8')).toContain('review v1');
    expect((await syncMemoryGit(options(b, bare, { yes: true }))).code).toBe(0);
    expect(readFileSync(join(b, '.omc', 'skills', 'review.md'), 'utf8')).toContain('review v2');
  });

  describe('address policy', () => {
    it("refuses the project's own remote unless allowProjectRemote is given", async () => {
      const bare = remote();
      const local = project();
      git(local, 'remote', 'add', 'origin', bare);

      const byName = await syncMemoryGit({ projectRoot: local, remote: 'origin', allowNonPrivate: true, yes: true });
      expect(byName.code).toBe(3);
      expect(byName.messages.join('\n')).toMatch(/remote of this project/);

      const byUrl = await syncMemoryGit(options(local, bare, { yes: true }));
      expect(byUrl.code).toBe(3);
      expect(memorySyncStatus(local).initialised).toBe(false);
    });

    it('refuses a public GitHub repository without allowNonPrivate', async () => {
      fakeGh('false', 0);
      const local = project();

      const report = await syncMemoryGit({
        projectRoot: local,
        remote: 'https://github.com/example-owner/example-repo.git',
        yes: true,
      });

      expect(report.code).toBe(3);
      expect(report.messages.join('\n')).toMatch(/public GitHub repository/);
    });

    it('refuses an address whose gh check fails, and keeps the credentials out of the report', async () => {
      fakeGh('', 1);
      const local = project();

      const report = await syncMemoryGit({
        projectRoot: local,
        remote: 'https://user:s3cret-token@github.com/example-owner/example-repo.git',
        yes: true,
      });

      expect(report.code).toBe(3);
      expect(report.messages.join('\n')).toMatch(/could not be checked/);
      expect(report.messages.join('\n')).not.toContain('s3cret-token');
    });
  });

  it('sends the team keys through the remote, and a device takes them only once it is approved', async () => {
    const bare = remote();
    const a = project();
    const b = project();
    const wikiPage: WikiPage = {
      filename: 'shared.md',
      frontmatter: {
        title: 'shared.md', tags: [], created: '2026-12-01T10:00:00.000Z', updated: '2026-12-01T10:00:00.000Z',
        sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1,
      },
      content: 'shared text\n',
    };
    writePage(a, wikiPage);
    shareEntry(a, 'shared.md');
    const keys = readTeamKeys(a);
    expect(keys).toHaveLength(1);
    expect((await syncMemoryGit(options(a, bare, { yes: true }))).code).toBe(0);
    expect(git(bare, 'show', `${REF}:${idOf(a)}/index.md`)).toContain(keys[0]);

    const unknown = await syncMemoryGit(options(b, bare));
    expect(unknown.code).toBe(3);
    expect(readTeamKeys(b)).toEqual([]);

    const approved = await syncMemoryGit(options(b, bare, { yes: true }));
    expect(approved.code).toBe(0);
    expect(approved.rejected).toEqual([]);
    expect(readTeamKeys(b)).toEqual(keys);
  });

  it('keeps a test secret out of every commit of the ref', async () => {
    const bare = remote();
    const local = project();
    const token = `ghp_${'a'.repeat(36)}`;
    await writeProjectMemory(local, [note(`deploy with ${token}`)]);

    const report = await syncMemoryGit(options(local, bare, { yes: true }));

    expect(report.code).toBe(0);
    expect(refFiles(bare).some((file) => file.includes('/notes/'))).toBe(true);
    expect(git(bare, 'log', '-p', REF)).not.toContain(token);
  });

  it('exits 1 with no local change when the remote cannot be reached', async () => {
    const local = project();
    await writeProjectMemory(local, [note('local')]);
    const before = indexAndBranches(local);
    const missing = join(scratch('omc-git-missing-'), 'missing.git');

    const report = await syncMemoryGit(options(local, missing, { yes: true }));

    expect(report.code).toBe(1);
    expect(report.messages.join('\n')).toMatch(/cannot read the remote/);
    expect(indexAndBranches(local)).toBe(before);
    expect(memorySyncStatus(local).head).toBeNull();
  });

  describe('linked worktree under OMC_MEMORY=1', () => {
    let base: string;

    beforeEach(() => {
      base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-git-linked-')));
      mkdirSync(join(base, 'home'));
      vi.stubEnv('OMC_MEMORY', '1');
      vi.stubEnv('OMC_STATE_DIR', '');
      vi.stubEnv('HOME', join(base, 'home'));
      vi.stubEnv('USERPROFILE', join(base, 'home'));
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      host.machine = 'machine-1';
      rmSync(base, { recursive: true, force: true });
    });

    /** A repository with one commit, at `dir`. */
    function repoAt(dir: string): string {
      execFileSync('git', ['init', '-q', dir]);
      writeText(join(dir, 'README.md'), 'readme\n');
      git(dir, 'add', 'README.md');
      git(dir, 'commit', '-q', '-m', 'init');
      return dir;
    }

    it('shares the sync state and the approvals of the main worktree, and another repository gets none of them', async () => {
      const main = repoAt(join(base, 'main'));
      const linked = join(base, 'linked');
      git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
      const other = repoAt(join(base, 'other'));
      const bare = join(base, 'remote.git');
      execFileSync('git', ['init', '--bare', '--quiet', bare], { stdio: 'ignore' });
      await writeProjectMemory(main, [note('from main')]);

      expect((await syncMemoryGit(options(main, bare, { yes: true }))).code).toBe(0);
      const idMain = idOf(main);

      // The linked worktree is a device of its own, so the device of the main worktree is new to it until yes.
      const held = await syncMemoryGit(options(linked, bare));
      expect(held.code).toBe(3);
      expect(held.held).toEqual([`${idMain}: new device`]);
      expect((await syncMemoryGit(options(linked, bare, { yes: true }))).code).toBe(0);
      const idLinked = idOf(linked);

      expect(memorySyncStatus(linked).repo).toBe(join(getOmcRoot(main), 'state', 'memory-sync', 'git'));
      expect(existsSync(join(getOmcRoot(linked), 'state', 'memory-sync'))).toBe(false);
      expect(memorySyncStatus(main).approvedDevices).toEqual([idMain]);

      // The main worktree now holds the linked device, which the approval of the main device does not cover.
      expect((await syncMemoryGit(options(main, bare))).held).toEqual([`${idLinked}: new device`]);

      // Another repository has its own memory location: it holds both devices.
      const foreign = await syncMemoryGit(options(other, bare));
      expect(foreign.code).toBe(3);
      expect(foreign.held).toEqual(expect.arrayContaining([`${idMain}: new device`, `${idLinked}: new device`]));
      expect(memorySyncStatus(other).repo).not.toBe(memorySyncStatus(main).repo);

      // The sync state outlives the linked worktree.
      git(main, 'worktree', 'remove', '--force', linked);
      expect(memorySyncStatus(main).approvedDevices).toEqual([idMain]);
      expect(memorySyncStatus(main).head).not.toBeNull();
    });

    it('does not bring back a note the main worktree removed, from the device folder the linked worktree pushed', async () => {
      const main = repoAt(join(base, 'main'));
      const linked = join(base, 'linked');
      git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
      const shared = join(base, 'shared');
      await writeProjectMemory(main, [note('kept'), note('removed here')]);

      await syncMemory({ projectRoot: linked, dir: shared, push: true, pull: true });
      await writeProjectMemory(main, [note('kept')]);
      await syncMemory({ projectRoot: main, dir: shared, push: true, pull: true });

      expect((await loadProjectMemory(main))?.customNotes.map((entry) => entry.content)).toEqual(['kept']);
    });

    it('takes a skill that a device changed from v1 to v2 into both worktrees', async () => {
      const main = repoAt(join(base, 'main'));
      const linked = join(base, 'linked');
      git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
      const device = repoAt(join(base, 'device'));
      const shared = join(base, 'shared');
      const publish = async (text: string): Promise<void> => {
        writeText(join(device, '.omc', 'skills', 'review.md'), text);
        writeBundleDir(join(shared, DEVICE), await buildMemoryBundle({ projectRoot: device, bundleId: DEVICE }));
      };
      const skillOf = (project: string): string => readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8');

      await publish('# review v1\n');
      await syncMemory({ projectRoot: main, dir: shared, push: true, pull: true });
      await syncMemory({ projectRoot: linked, dir: shared, push: true, pull: true });
      expect(skillOf(linked)).toBe('# review v1\n');

      await publish('# review v2\n');
      await syncMemory({ projectRoot: main, dir: shared, push: true, pull: true });
      expect(skillOf(main)).toBe('# review v2\n');
      await syncMemory({ projectRoot: linked, dir: shared, push: true, pull: true });
      expect(skillOf(linked)).toBe('# review v2\n');
    });

    it('takes the notes of a linked worktree folder once OMC_MEMORY is off, as on dev, and not while it is on', async () => {
      const main = repoAt(join(base, 'main'));
      const linked = join(base, 'linked');
      git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
      const shared = join(base, 'shared');
      await writeProjectMemory(main, [note('kept'), note('removed here')]);
      await syncMemory({ projectRoot: linked, dir: shared, push: true, pull: true });
      await writeProjectMemory(main, [note('kept')]);

      await syncMemory({ projectRoot: main, dir: shared, push: true, pull: true });
      expect(await notesOf(main)).toEqual(['kept']);

      vi.stubEnv('OMC_MEMORY', '0');
      await syncMemory({ projectRoot: main, dir: shared, push: false, pull: true });
      expect((await notesOf(main)).sort()).toEqual(['kept', 'removed here']);
    });

    it('a project moved to another machine pulls the notes its device folder gained after the copy', async () => {
      const project = repoAt(join(base, 'project'));
      const shared = join(base, 'shared');
      await writeProjectMemory(project, [note('a')]);
      await syncMemory({ projectRoot: project, dir: shared, push: true, pull: false });
      const moved = join(base, 'moved');
      cpSync(project, moved, { recursive: true });
      await writeProjectMemory(project, [note('a'), note('b')]);
      await syncMemory({ projectRoot: project, dir: shared, push: true, pull: false });

      host.machine = 'machine-2';
      const report = await syncMemory({ projectRoot: moved, dir: shared, push: false, pull: true });

      expect(report.warnings.join('\n')).toContain('made on another machine');
      expect(report.rejected).toEqual([]);
      expect((await notesOf(moved)).sort()).toEqual(['a', 'b']);
    });

    it('does not hold a directive of a linked worktree folder for approval, and takes no directive from it', async () => {
      const main = repoAt(join(base, 'main'));
      const linked = join(base, 'linked');
      git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
      const bare = join(base, 'remote.git');
      execFileSync('git', ['init', '--bare', '--quiet', bare], { stdio: 'ignore' });

      await writeProjectMemory(linked, [], [directiveOf('Use pnpm')]);
      expect((await syncMemoryGit(options(linked, bare, { yes: true }))).code).toBe(0);
      expect((await syncMemoryGit(options(main, bare, { yes: true }))).code).toBe(0);

      await writeProjectMemory(linked, [], [directiveOf('Use npm')]);
      expect((await syncMemoryGit(options(linked, bare, { yes: true }))).code).toBe(0);

      const report = await syncMemoryGit(options(main, bare));
      expect(report.code).toBe(0);
      expect(report.held).toEqual([]);
    });

    it('keeps the observations of a linked worktree in the events database of its memory location, and exports them from its folder', async () => {
      const main = repoAt(join(base, 'main'));
      const linked = join(base, 'linked');
      git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
      // Under OMC_MEMORY=1 the memory of a linked worktree, and with it its observations, is in the .omc of the main worktree.
      expect(memoryOmcRootOf(linked)).toBe(memoryOmcRootOf(main));
      const shared = join(base, 'shared');

      const linkedDb = openEvents(memoryOmcRootOf(linked));
      if (!linkedDb) throw new Error('the observation store cannot be opened');
      try {
        insertObservation(linkedDb, 'session-linked', Date.UTC(2026, 11, 3), {
          type: 'change', title: 'Seen in linked', narrative: 'Only linked.', files: '', concepts: '',
        });
      } finally {
        closeEvents(linkedDb);
      }
      await syncMemory({ projectRoot: linked, dir: shared, push: true, pull: true });
      expect(readdirSync(join(shared, idOf(linked), 'observations')).some((file) => file.startsWith('obs-'))).toBe(true);

      await syncMemory({ projectRoot: main, dir: shared, push: true, pull: true });

      // Both worktrees read the same database: the row of the folder is there once, as the import skips a row the store already has.
      const mainDb = openEvents(memoryOmcRootOf(main));
      if (!mainDb) throw new Error('the observation store cannot be opened');
      try {
        expect(observationRows(mainDb, 10).filter((row) => row.narrative === 'Only linked.')).toHaveLength(1);
      } finally {
        closeEvents(mainDb);
      }
    });
  });
});
