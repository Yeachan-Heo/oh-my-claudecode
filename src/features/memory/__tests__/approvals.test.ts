/**
 * Approvals: per project and entry, bound to the sha256 of the approved text. Each test uses its own state root through OMC_HOME.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalError,
  approvalStorePath,
  approveEntry,
  approveGlobalEntry,
  isApproved,
  isGlobalApproved,
  removeProjectAndApprovals,
  revokeApproval,
  revokeGlobalApproval,
} from '../approvals.js';
import { grantProjectConsent, listProjects, registerProject, resolveProject } from '../projects.js';

const APPROVALS_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'approvals.ts')).href;
// One process: approve the entry named in ENTRY_ID for the directory named in PROJECT_DIR. Several run at once to test no approval is lost.
const APPROVE_CHILD = `
const { approveEntry } = await import(process.env.APPROVALS_URL);
approveEntry(process.env.PROJECT_DIR, process.env.ENTRY_ID, process.env.SHA256);
`;
const SLOW = 60_000;

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

let base = '';
let savedOmcHome: string | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-approvals-')));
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

function approveInChild(dir: string, entryId: string, sha256: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', APPROVE_CHILD], {
      env: { ...process.env, APPROVALS_URL, PROJECT_DIR: dir, ENTRY_ID: entryId, SHA256: sha256 },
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

describe('approvals', () => {
  it('approves an entry for the text with that sha256', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);

    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(true);
  });

  it('does not approve a changed text, so a changed entry needs a new approval', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);

    expect(isApproved(dir, 'deploy.md', HASH_B)).toBe(false);
  });

  it('a new approval of an entry replaces the old sha256', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);
    approveEntry(dir, 'deploy.md', HASH_B);

    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(false);
    expect(isApproved(dir, 'deploy.md', HASH_B)).toBe(true);
  });

  it('approves each entry separately', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);

    expect(isApproved(dir, 'other.md', HASH_A)).toBe(false);
  });

  it('does not let one project see the approvals of another', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    approveEntry(a, 'deploy.md', HASH_A);

    registerProject(b);
    expect(isApproved(b, 'deploy.md', HASH_A)).toBe(false);
  });

  it('does not share approvals between two clones of one repository, even when they have the same identifier', () => {
    const first = join(base, 'a', 'tool');
    const second = join(base, 'b', 'tool');
    makeRepo(first, 'https://example.com/acme/tool.git');
    makeRepo(second, 'https://example.com/acme/tool.git');
    expect(registerProject(second).id).toBe(registerProject(first).id);

    approveEntry(first, 'deploy.md', HASH_A);
    approveEntry(second, 'deploy.md', HASH_B);

    expect(isApproved(first, 'deploy.md', HASH_A)).toBe(true);
    expect(isApproved(first, 'deploy.md', HASH_B)).toBe(false);
    expect(isApproved(second, 'deploy.md', HASH_B)).toBe(true);
    expect(isApproved(second, 'deploy.md', HASH_A)).toBe(false);
    expect(revokeApproval(second, 'deploy.md')).toBe(true);
    expect(isApproved(first, 'deploy.md', HASH_A)).toBe(true);
  });

  it('gives checkouts of one repository the same approvals', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    approveEntry(repo, 'deploy.md', HASH_A);

    expect(isApproved(worktree, 'deploy.md', HASH_A)).toBe(true);
  });

  it('returns the entry with the checkout it registered, also for a new worktree of a known repository', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    registerProject(repo);
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    expect(registerProject(worktree).paths.map((checkout) => checkout.path)).toContain(realpathSync.native(worktree));
  });

  it('keeps approvals when the repository moves', () => {
    const before = join(base, 'before');
    const after = join(base, 'after');
    makeRepo(before, 'https://example.com/acme/moved.git');
    approveEntry(before, 'deploy.md', HASH_A);

    renameSync(before, after);

    expect(isApproved(after, 'deploy.md', HASH_A)).toBe(true);
  });

  it('does not approve anything for a directory that was never registered', () => {
    const dir = plainDir('unregistered');

    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(false);
    expect(revokeApproval(dir, 'deploy.md')).toBe(false);
  });

  it('revokes only the approval of the entry named', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);
    approveEntry(dir, 'other.md', HASH_A);

    expect(revokeApproval(dir, 'deploy.md')).toBe(true);

    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(false);
    expect(isApproved(dir, 'other.md', HASH_A)).toBe(true);
    expect(revokeApproval(dir, 'deploy.md')).toBe(false);
  });

  it('removes a project with the approvals of all its storages, so its directories start with none when registered again', () => {
    const first = join(base, 'a', 'tool');
    const second = join(base, 'b', 'tool');
    const other = plainDir('other');
    makeRepo(first, 'https://example.com/acme/tool.git');
    makeRepo(second, 'https://example.com/acme/tool.git');
    const { id } = registerProject(first);
    approveEntry(first, 'deploy.md', HASH_A);
    approveEntry(first, 'other.md', HASH_A);
    approveEntry(second, 'deploy.md', HASH_B);
    approveEntry(other, 'deploy.md', HASH_B);

    expect(removeProjectAndApprovals(id)).toBe(true);
    expect(removeProjectAndApprovals(id)).toBe(false);
    expect(listProjects().map((project) => project.id)).not.toContain(id);

    registerProject(first);
    registerProject(second);
    expect(isApproved(first, 'deploy.md', HASH_A)).toBe(false);
    expect(isApproved(first, 'other.md', HASH_A)).toBe(false);
    expect(isApproved(second, 'deploy.md', HASH_B)).toBe(false);
    expect(isApproved(other, 'deploy.md', HASH_B)).toBe(true);
  });

  it('does not change consent: approving an entry does not grant consent to the project', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);

    const entry = registerProject(dir);
    expect(entry.consent).toBe(false);
    grantProjectConsent(dir);
    expect(resolveProject(dir)?.consent).toBe(true);
  });

  it('refuses an entry name that is not a page file name, and a malformed sha256', () => {
    const dir = plainDir('alpha');

    expect(() => approveEntry(dir, '../deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(() => approveEntry(dir, 'deploy.txt', HASH_A)).toThrow(ApprovalError);
    expect(() => approveEntry(dir, 'deploy.md', 'A'.repeat(64))).toThrow(ApprovalError);
    expect(() => approveEntry(dir, 'deploy.md', 'abc')).toThrow(ApprovalError);
    expect(() => approveEntry(dir, '', HASH_A)).toThrow(ApprovalError);
  });

  it('refuses a directory that does not exist, and writes nothing', () => {
    expect(() => approveEntry(join(base, 'missing'), 'deploy.md', HASH_A)).toThrow();
    expect(() => readFileSync(approvalStorePath(), 'utf8')).toThrow();
  });

  it('grants nothing and does not overwrite a damaged store', () => {
    const dir = plainDir('alpha');
    const { id } = registerProject(dir);
    const path = approvalStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const damaged = '{"schemaVersion":1,"approvals":[{"storageKey":';
    writeFileSync(path, damaged);

    expect(() => isApproved(dir, 'deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(() => approveEntry(dir, 'deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(() => revokeApproval(dir, 'deploy.md')).toThrow(ApprovalError);
    expect(() => removeProjectAndApprovals(id)).toThrow(ApprovalError);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
    expect(listProjects()).toHaveLength(1);
  });

  it('does not read a record in the old identifier shape as an approval, and does not overwrite it', () => {
    const dir = plainDir('alpha');
    const { id } = registerProject(dir);
    const path = approvalStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const old = JSON.stringify({
      schemaVersion: 1,
      approvals: [{ projectId: id, entryId: 'deploy.md', sha256: HASH_A, approvedAt: '2026-12-31T10:00:00.000Z' }],
    });
    writeFileSync(path, old);

    expect(() => isApproved(dir, 'deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(readFileSync(path, 'utf8')).toBe(old);
  });

  it.skipIf(process.platform === 'win32')('writes the store with mode 0600', () => {
    approveEntry(plainDir('alpha'), 'deploy.md', HASH_A);

    expect(statSync(approvalStorePath()).mode & 0o777).toBe(0o600);
  });

  it('keeps every approval when approvals run in parallel processes', async () => {
    const dir = plainDir('alpha');
    const entries = ['e1.md', 'e2.md', 'e3.md', 'e4.md'];

    await Promise.all(entries.map((entry) => approveInChild(dir, entry, HASH_A)));

    for (const entry of entries) expect(isApproved(dir, entry, HASH_A)).toBe(true);
  }, SLOW);
});

describe('global library approvals', () => {
  it('approves a library entry without registering any project, in the same store file', () => {
    approveGlobalEntry('deploy.md', HASH_A);

    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(true);
    expect(listProjects()).toEqual([]);
    const store = JSON.parse(readFileSync(approvalStorePath(), 'utf8')) as { approvals: unknown[] };
    expect(store.approvals).toHaveLength(1);
  });

  it('keeps the project approval and the library approval of one identifier apart', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);
    approveGlobalEntry('deploy.md', HASH_B);

    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(true);
    expect(isApproved(dir, 'deploy.md', HASH_B)).toBe(false);
    expect(isGlobalApproved('deploy.md', HASH_B)).toBe(true);
    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(false);
  });

  it('does not approve a changed library text, and a new approval replaces the old sha256', () => {
    approveGlobalEntry('deploy.md', HASH_A);

    expect(isGlobalApproved('deploy.md', HASH_B)).toBe(false);
    approveGlobalEntry('deploy.md', HASH_B);
    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(false);
    expect(isGlobalApproved('deploy.md', HASH_B)).toBe(true);
  });

  it('revokes only the library approval of the entry, and a second revoke finds none', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);
    approveGlobalEntry('deploy.md', HASH_A);

    expect(revokeGlobalApproval('deploy.md')).toBe(true);

    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(false);
    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(true);
    expect(revokeGlobalApproval('deploy.md')).toBe(false);
  });

  it('revoking a project approval leaves the library approval of the same identifier', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'deploy.md', HASH_A);
    approveGlobalEntry('deploy.md', HASH_A);

    expect(revokeApproval(dir, 'deploy.md')).toBe(true);

    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(true);
  });

  it('removing a project keeps the library approvals', () => {
    const dir = plainDir('alpha');
    const { id } = registerProject(dir);
    approveGlobalEntry('deploy.md', HASH_A);

    expect(removeProjectAndApprovals(id)).toBe(true);

    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(true);
  });

  it('refuses an entry name that is not a page file name, or a malformed sha256, and writes nothing', () => {
    expect(() => approveGlobalEntry('../deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(() => approveGlobalEntry('deploy.txt', HASH_A)).toThrow(ApprovalError);
    expect(() => approveGlobalEntry('deploy.md', 'abc')).toThrow(ApprovalError);
    expect(() => readFileSync(approvalStorePath(), 'utf8')).toThrow();
  });

  it('grants no library approval from a damaged store, and does not overwrite it', () => {
    const path = approvalStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const damaged = '{"schemaVersion":1,"approvals":[{"storageKey":';
    writeFileSync(path, damaged);

    expect(() => isGlobalApproved('deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(() => approveGlobalEntry('deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(() => revokeGlobalApproval('deploy.md')).toThrow(ApprovalError);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  });
});
