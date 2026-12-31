/**
 * Project registry: identifiers, consent per directory, moves, conflicts and damaged files. Each test uses its own state root through OMC_HOME.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  grantProjectConsent,
  listProjects,
  ProjectRegistryError,
  projectRegistryPath,
  registerProject,
  removeProject,
  resolveProject,
  revokeProjectConsent,
} from '../projects.js';

const PROJECTS_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'projects.ts')).href;
// One process: register the directory named in PROJECT_DIR. Several run at once to test that no entry is lost.
const REGISTER_CHILD = `
const { registerProject } = await import(process.env.PROJECTS_URL);
registerProject(process.env.PROJECT_DIR);
`;
const SLOW = 60_000;

let base = '';
let savedOmcHome: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'omc-projects-'));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(base, 'omc');
});

afterEach(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(base, { recursive: true, force: true });
});

function plainDir(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function marker(dir: string, id: string): void {
  writeFileSync(join(dir, '.omc-workspace'), JSON.stringify({ id }));
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function makeRepo(dir: string, remote: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['remote', 'add', 'origin', remote]);
  git(dir, ['commit', '--allow-empty', '-q', '-m', 'init']);
}

function registerInChild(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', REGISTER_CHILD], {
      env: { ...process.env, PROJECTS_URL, PROJECT_DIR: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited with ${code}: ${stderr}`));
    });
  });
}

describe('project registry', () => {
  it('registers a directory without consent', () => {
    const dir = plainDir('alpha');
    const entry = registerProject(dir);

    expect(entry).toMatchObject({ name: 'alpha', consent: false });
    expect(entry.paths.map((checkout) => checkout.path)).toEqual([realpathSync(dir)]);
    expect(listProjects()).toEqual([entry]);
  });

  it('gives two directories outside git separate identifiers, and consent for one does not cover the other', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    const granted = grantProjectConsent(a);
    const other = registerProject(b);

    expect(other.id).not.toBe(granted.id);
    expect(resolveProject(a)?.consent).toBe(true);
    expect(resolveProject(b)?.consent).toBe(false);
  });

  it('treats checkouts of one repository as one entry that shares its consent', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    const main = grantProjectConsent(repo);
    const linked = registerProject(worktree);

    expect(linked.id).toBe(main.id);
    expect(linked.consent).toBe(true);
    expect(linked.paths.map((checkout) => checkout.path).sort()).toEqual(
      [realpathSync(repo), realpathSync(worktree)].sort(),
    );
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(worktree)?.consent).toBe(true);
  });

  it('gives two clones of one repository the same identifier, and each its own consent', () => {
    const first = join(base, 'a', 'tool');
    const second = join(base, 'b', 'tool');
    makeRepo(first, 'https://example.com/acme/tool.git');
    makeRepo(second, 'https://example.com/acme/tool.git');

    const granted = grantProjectConsent(first);
    const other = registerProject(second);

    expect(other.id).toBe(granted.id);
    expect(other.anchor).not.toEqual(granted.anchor);
    expect(other.consent).toBe(false);
    expect(resolveProject(first)?.consent).toBe(true);
    expect(resolveProject(second)?.consent).toBe(false);
    expect(listProjects()).toHaveLength(2);
  });

  it('keeps consent when a repository moves, and records its new path', () => {
    const before = join(base, 'before');
    const after = join(base, 'after');
    makeRepo(before, 'https://example.com/acme/moved.git');
    const entry = grantProjectConsent(before);

    renameSync(before, after);
    const moved = registerProject(after);

    expect(moved).toMatchObject({ id: entry.id, name: 'after', consent: true });
    expect(moved.paths.map((checkout) => checkout.path)).toEqual([realpathSync(after)]);
    expect(listProjects()).toHaveLength(1);
  });

  it('does not count a recorded path as the project once another directory stands there', () => {
    const old = join(base, 'old');
    const moved = join(base, 'moved');
    makeRepo(old, 'https://example.com/acme/first.git');
    const first = grantProjectConsent(old);
    renameSync(old, moved);
    mkdirSync(old);

    const entry = registerProject(moved);

    expect(entry).toMatchObject({ id: first.id, consent: true });
    expect(entry.paths.map((checkout) => checkout.path)).toEqual([realpathSync(moved)]);
    expect(resolveProject(old)).toBeNull();
  });

  it('does not pass the consent of a moved repository to another repository at its old path', () => {
    const old = join(base, 'old');
    const moved = join(base, 'moved');
    makeRepo(old, 'https://example.com/acme/first.git');
    const first = grantProjectConsent(old);
    renameSync(old, moved);
    registerProject(moved);

    makeRepo(old, 'https://example.com/acme/second.git');
    const second = registerProject(old);

    expect(second.id).not.toBe(first.id);
    expect(second.consent).toBe(false);
    expect(listProjects().find((project) => project.id === first.id)?.consent).toBe(true);
  });

  it('refuses a different directory at the path of a registered directory outside git', () => {
    const original = plainDir('gamma');
    grantProjectConsent(original);

    // The original moves away first, so the new directory cannot reuse its inode.
    renameSync(original, join(base, 'gamma-moved'));
    mkdirSync(original);

    expect(() => registerProject(original)).toThrow(ProjectRegistryError);
    expect(resolveProject(original)).toBeNull();
  });

  it('refuses a directory whose creation time differs from the recorded one, even with the same inode', () => {
    const dir = plainDir('zeta');
    grantProjectConsent(dir);
    // The recorded storage keeps its inode, but its creation time is not the one this directory has.
    const recorded = JSON.parse(readFileSync(projectRegistryPath(), 'utf8')) as {
      projects: { anchor: { birthNs: string } }[];
    };
    recorded.projects[0].anchor.birthNs = '1';
    writeFileSync(projectRegistryPath(), JSON.stringify(recorded));

    expect(() => registerProject(dir)).toThrow(ProjectRegistryError);
    expect(resolveProject(dir)).toBeNull();
  });

  it('replaces a stale checkout of the same repository when a new worktree takes its path', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    const main = grantProjectConsent(repo);
    registerProject(worktree);

    rmSync(worktree, { recursive: true, force: true });
    git(repo, ['worktree', 'prune']);
    git(repo, ['worktree', 'add', '-q', '-b', 'again', worktree]);

    const entry = registerProject(worktree);

    expect(entry).toMatchObject({ id: main.id, consent: true });
    expect(entry.paths.map((checkout) => checkout.path).sort()).toEqual(
      [realpathSync(repo), realpathSync(worktree)].sort(),
    );
  });

  it('does not give one directory the consent of another with the same workspace marker identifier', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    marker(a, 'shared');
    marker(b, 'shared');

    const granted = grantProjectConsent(a);
    const other = registerProject(b);

    expect(other.id).toBe(granted.id);
    expect(resolveProject(b)?.consent).toBe(false);
  });

  it('grants and revokes consent for a directory, and refuses a directory that does not exist', () => {
    const dir = plainDir('epsilon');

    expect(grantProjectConsent(dir).consent).toBe(true);
    expect(resolveProject(dir)?.consent).toBe(true);
    expect(revokeProjectConsent(dir).consent).toBe(false);
    expect(() => grantProjectConsent(join(base, 'no-such'))).toThrow(ProjectRegistryError);
    expect(() => revokeProjectConsent(join(base, 'no-such'))).toThrow(ProjectRegistryError);
  });

  it('removes a project and its consent; registering the directory again starts without consent', () => {
    const dir = plainDir('kappa');
    const entry = grantProjectConsent(dir);

    expect(removeProject(entry.id)).toBe(true);
    expect(listProjects()).toEqual([]);
    expect(removeProject(entry.id)).toBe(false);
    expect(registerProject(dir).consent).toBe(false);
  });

  it('refuses a directory that does not exist', () => {
    expect(() => registerProject(join(base, 'missing'))).toThrow(ProjectRegistryError);
    expect(listProjects()).toEqual([]);
  });

  it.each([
    ['not json', 'not json'],
    ['a truncated document', '{"schemaVersion":1,"projects":[{'],
    ['a wrong shape', '{"schemaVersion":1,"projects":[{"id":"x"}]}'],
  ])('grants nothing and does not overwrite a registry holding %s', (_label, damaged) => {
    const dir = plainDir('eta');
    const path = projectRegistryPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, damaged);

    expect(() => registerProject(dir)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(dir)).toThrow(ProjectRegistryError);
    expect(() => listProjects()).toThrow(ProjectRegistryError);
    expect(() => grantProjectConsent(dir)).toThrow(ProjectRegistryError);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  });

  it.skipIf(process.platform === 'win32')('writes the registry with mode 0600', () => {
    registerProject(plainDir('theta'));

    expect(statSync(projectRegistryPath()).mode & 0o777).toBe(0o600);
  });

  it('keeps every entry when registrations run in parallel processes', async () => {
    const names = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    const dirs = names.map((name) => plainDir(name));

    await Promise.all(dirs.map((dir) => registerInChild(dir)));

    expect(listProjects().map((project) => project.name).sort()).toEqual([...names].sort());
  }, SLOW);
});
