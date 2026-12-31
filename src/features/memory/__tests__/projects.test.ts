/**
 * Project registry: identifiers, consent, moves, conflicts and damaged files. Each test uses its own state root through OMC_HOME.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findProject,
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

    expect(entry).toMatchObject({ name: 'alpha', path: realpathSync(dir), consent: false });
    expect(listProjects()).toEqual([entry]);
  });

  it('gives two directories outside git without a marker separate identifiers, and consent for one does not cover the other', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    const entryA = registerProject(a);
    const entryB = registerProject(b);

    expect(entryA.id).not.toBe(entryB.id);
    grantProjectConsent(entryA.id);

    expect(resolveProject(a)?.consent).toBe(true);
    expect(resolveProject(b)?.consent).toBe(false);
    expect(findProject(entryB.id)?.consent).toBe(false);
  });

  it('treats checkouts of one repository as one project', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    const main = registerProject(repo);
    grantProjectConsent(main.id);
    const linked = registerProject(worktree);

    expect(linked.id).toBe(main.id);
    expect(linked.path).toBe(realpathSync(repo));
    expect(linked.consent).toBe(true);
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(worktree)?.consent).toBe(true);
  });

  it('keeps consent when a repository moves, and updates its path', () => {
    const before = join(base, 'before');
    const after = join(base, 'after');
    makeRepo(before, 'https://example.com/acme/moved.git');
    const entry = registerProject(before);
    grantProjectConsent(entry.id);

    renameSync(before, after);
    const moved = registerProject(after);

    expect(moved).toMatchObject({ id: entry.id, path: realpathSync(after), consent: true });
    expect(listProjects()).toHaveLength(1);
  });

  it('does not pass the consent of a moved repository to another repository at its old path', () => {
    const old = join(base, 'old');
    const moved = join(base, 'moved');
    makeRepo(old, 'https://example.com/acme/first.git');
    const first = registerProject(old);
    grantProjectConsent(first.id);
    renameSync(old, moved);
    registerProject(moved);

    makeRepo(old, 'https://example.com/acme/second.git');
    const second = registerProject(old);

    expect(second.id).not.toBe(first.id);
    expect(second.consent).toBe(false);
    expect(findProject(first.id)?.consent).toBe(true);
  });

  it('refuses a different directory at the path of a registered directory outside git', () => {
    const original = plainDir('gamma');
    const entry = registerProject(original);
    grantProjectConsent(entry.id);

    // The original moves away first, so the new directory cannot reuse its inode.
    renameSync(original, join(base, 'gamma-moved'));
    mkdirSync(original);

    expect(() => registerProject(original)).toThrow(ProjectRegistryError);
    expect(resolveProject(original)).toBeNull();
  });

  it('gives a moved directory outside git a new identifier, so it needs consent again', () => {
    const original = plainDir('delta');
    const entry = registerProject(original);
    grantProjectConsent(entry.id);

    const moved = join(base, 'delta-moved');
    renameSync(original, moved);
    const movedEntry = registerProject(moved);

    expect(movedEntry.id).not.toBe(entry.id);
    expect(movedEntry.consent).toBe(false);
  });

  it('grants and revokes consent, and refuses an unknown identifier', () => {
    const entry = registerProject(plainDir('epsilon'));

    expect(grantProjectConsent(entry.id).consent).toBe(true);
    expect(revokeProjectConsent(entry.id).consent).toBe(false);
    expect(() => grantProjectConsent('no-such-project')).toThrow(ProjectRegistryError);
    expect(() => revokeProjectConsent('no-such-project')).toThrow(ProjectRegistryError);
  });

  it('removes a project and its consent; registering it again starts without consent', () => {
    const dir = plainDir('zeta');
    const entry = registerProject(dir);
    grantProjectConsent(entry.id);

    expect(removeProject(entry.id)).toBe(true);
    expect(findProject(entry.id)).toBeNull();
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
    expect(() => grantProjectConsent('eta')).toThrow(ProjectRegistryError);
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
