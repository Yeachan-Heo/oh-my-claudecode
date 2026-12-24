import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { updateRegistry } from '../registry.js';
import { readEvents } from '../events.js';
import { callCoordinatorTool } from '../tools.js';
import { coordinatorStateDir } from '../paths.js';
import { omcRootOf } from '../artifacts.js';
import { getOmcRoot, WORKSPACE_MARKER } from '../../lib/worktree-paths.js';

// The artifact reader works under <worktree root>/.omc for the directory a session runs in. The repository is a real
// git repository so that the worktree root is the test directory itself.
const CALL = { mutations: true };
const KEY = 'artifacts-key';
let repo: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'coordinator-artifacts-'));
  spawnSync('git', ['init', '-q'], { cwd: repo });
  mkdirSync(join(repo, '.omc', 'artifacts'), { recursive: true });
  mkdirSync(join(repo, '.omc', 'plans'), { recursive: true });
  writeFileSync(join(repo, '.omc', 'plans', 'plan.md'), '# plan\n');
  writeFileSync(join(repo, '.omc', 'artifacts', 'report.txt'), 'report body\n');
  saved.OMC_HOME = process.env.OMC_HOME;
  process.env.OMC_HOME = join(repo, 'omc-home');
});

afterAll(() => {
  if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = saved.OMC_HOME;
  rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(coordinatorStateDir(), { recursive: true, force: true });
  updateRegistry((entries) => ({
    entries: [...entries.filter((entry) => entry.key !== KEY), {
      key: KEY, id: 'eeeeeeee', sessionId: null, settingsPath: null, cwd: repo, idempotencyKey: null, name: 'a', profile: null,
      registered: false, forked: false, createdAt: '', updatedAt: '',
    }],
    value: undefined,
  }));
});

describe('read_artifacts', () => {
  it('masks a secret that a session wrote into an artifact before the controller reads it', async () => {
    writeFileSync(join(repo, '.omc', 'artifacts', 'leak.txt'), 'token ghp_abcdefghijklmnop123 in the notes\n');
    const result = await callCoordinatorTool('read_artifacts', { session: KEY, path: 'artifacts/leak.txt' }, CALL);
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).not.toContain('ghp_abcdefghijklmnop');
    rmSync(join(repo, '.omc', 'artifacts', 'leak.txt'), { force: true });
  });

  it('lists the files under artifacts and plans of the session worktree', async () => {
    const result = await callCoordinatorTool('read_artifacts', { session: KEY }, CALL);
    expect(result).toMatchObject({ ok: true });
    const paths = (result as { data: { files: Array<{ path: string }> } }).data.files.map((file) => file.path).sort();
    expect(paths).toEqual(['artifacts/report.txt', 'plans/plan.md']);
  });

  it('the listing does not follow a symbolic link out of the root, to a file or to a directory', async () => {
    const outsideFile = join(repo, 'outside-listed.txt');
    const outsideDir = join(repo, 'outside-listed');
    const fileLink = join(repo, '.omc', 'artifacts', 'listed-link.txt');
    const dirLink = join(repo, '.omc', 'plans', 'listed-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, 'outside\n');
    writeFileSync(join(outsideDir, 'loot.txt'), 'loot\n');
    symlinkSync(outsideFile, fileLink);
    symlinkSync(outsideDir, dirLink);
    try {
      const result = await callCoordinatorTool('read_artifacts', { session: KEY }, CALL);
      const paths = (result as { data: { files: Array<{ path: string }> } }).data.files.map((file) => file.path).sort();
      expect(paths).toEqual(['artifacts/report.txt', 'plans/plan.md']);
    } finally {
      rmSync(fileLink, { force: true });
      rmSync(dirLink, { force: true });
      rmSync(outsideFile, { force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('reads one file by its relative path', async () => {
    const result = await callCoordinatorTool('read_artifacts', { session: KEY, path: 'plans/plan.md' }, CALL);
    expect(result).toMatchObject({ ok: true, data: { path: 'plans/plan.md', content: '# plan\n' } });
  });

  it('a path that climbs out with .. or a symbolic link out of the root is path_not_allowed', async () => {
    expect(await callCoordinatorTool('read_artifacts', { session: KEY, path: '../../etc/passwd' }, CALL)).toMatchObject({ error: { code: 'path_not_allowed' } });
    const outside = join(repo, 'outside.txt');
    writeFileSync(outside, 'secret\n');
    symlinkSync(outside, join(repo, '.omc', 'artifacts', 'link.txt'));
    expect(await callCoordinatorTool('read_artifacts', { session: KEY, path: 'artifacts/link.txt' }, CALL)).toMatchObject({ error: { code: 'path_not_allowed' } });
  });

  it('a session outside git reads the directory it runs in, never the repository of the server', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'coordinator-plain-'));
    mkdirSync(join(plain, '.omc', 'plans'), { recursive: true });
    writeFileSync(join(plain, '.omc', 'plans', 'own.md'), 'own plan\n');
    updateRegistry((entries) => ({
      entries: [...entries, {
        key: 'artifacts-plain', id: 'dddddddd', sessionId: null, settingsPath: null, cwd: plain, idempotencyKey: null, name: 'p',
        profile: null, registered: false, forked: false, createdAt: '', updatedAt: '',
      }],
      value: undefined,
    }));
    const result = await callCoordinatorTool('read_artifacts', { session: 'artifacts-plain' }, CALL);
    expect((result as { data: { files: Array<{ path: string }> } }).data.files.map((file) => file.path)).toEqual(['plans/own.md']);
    rmSync(plain, { recursive: true, force: true });
  });

  it('a file over 256 KiB is file_too_large', async () => {
    writeFileSync(join(repo, '.omc', 'artifacts', 'big.bin'), Buffer.alloc(300 * 1024, 'a'));
    expect(await callCoordinatorTool('read_artifacts', { session: KEY, path: 'artifacts/big.bin' }, CALL)).toMatchObject({ error: { code: 'file_too_large' } });
    rmSync(join(repo, '.omc', 'artifacts', 'big.bin'));
  });

  it('a symbolic link in plans that points to another file of the root is path_not_allowed', async () => {
    mkdirSync(join(repo, '.omc', 'state'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'state', 'plik'), 'state body\n');
    symlinkSync('../state/plik', join(repo, '.omc', 'plans', 'x'));
    try {
      expect(await callCoordinatorTool('read_artifacts', { session: KEY, path: 'plans/x' }, CALL)).toMatchObject({ error: { code: 'path_not_allowed' } });
    } finally {
      rmSync(join(repo, '.omc', 'plans', 'x'), { force: true });
      rmSync(join(repo, '.omc', 'state'), { recursive: true, force: true });
    }
  });

  it('listing skips symbolic links: a loop back into artifacts and links to files and directories outside the root', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'coordinator-artifacts-outside-'));
    writeFileSync(join(outside, 'secret.txt'), 'secret\n');
    symlinkSync('.', join(repo, '.omc', 'artifacts', 'loop'));
    symlinkSync(outside, join(repo, '.omc', 'artifacts', 'ext'));
    symlinkSync(join(outside, 'secret.txt'), join(repo, '.omc', 'artifacts', 'secret-link.txt'));
    try {
      const result = await callCoordinatorTool('read_artifacts', { session: KEY }, CALL);
      expect(result).toMatchObject({ ok: true });
      const paths = (result as { data: { files: Array<{ path: string }> } }).data.files.map((file) => file.path).sort();
      expect(paths).toEqual(['artifacts/report.txt', 'plans/plan.md']);
    } finally {
      rmSync(join(repo, '.omc', 'artifacts', 'loop'), { force: true });
      rmSync(join(repo, '.omc', 'artifacts', 'ext'), { force: true });
      rmSync(join(repo, '.omc', 'artifacts', 'secret-link.txt'), { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('report_status', () => {
  it('writes the note to the event log of the session', async () => {
    const result = await callCoordinatorTool('report_status', { session: KEY, note: 'halfway through the migration' }, CALL);
    expect(result).toMatchObject({ ok: true, data: { recorded: true } });
    expect(readEvents(KEY, 0, 100).map((event) => [event.type, event.note])).toEqual([['status', 'halfway through the migration']]);
    expect(existsSync(join(coordinatorStateDir(), 'events'))).toBe(true);
  });
});

describe('omcRootOf outside git', () => {
  it('reads the state root of OMC_STATE_DIR, where a session outside git keeps its state', () => {
    const base = mkdtempSync(join(tmpdir(), 'coordinator-omc-state-'));
    const stateDir = join(base, 'state');
    const dir = join(base, 'plain');
    mkdirSync(dir, { recursive: true });
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      expect(omcRootOf(dir)).toBe(getOmcRoot(dir));
      expect(omcRootOf(dir).startsWith(stateDir)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('reads the state root of a workspace marker above the directory, when the directory is not a repository', () => {
    // The OS temp dir is a sensitive root for state anchors, so the workspace sits under the home directory instead.
    const base = mkdtempSync(join(homedir(), 'coordinator-omc-workspace-'));
    const workspace = join(base, 'workspace');
    const dir = join(workspace, 'plain');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(workspace, WORKSPACE_MARKER), '{}\n');
    const previous = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    try {
      expect(omcRootOf(dir)).toBe(join(workspace, '.omc'));
    } finally {
      if (previous !== undefined) process.env.OMC_STATE_DIR = previous;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
