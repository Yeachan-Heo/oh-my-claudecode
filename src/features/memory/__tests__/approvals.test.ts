/**
 * Approvals: per project and entry, bound to the sha256 of the approved text. Each test uses its own state root through OMC_HOME.
 */

import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApprovalError,
  approvalStorePath,
  approveEntries,
  approveEntry,
  approveGlobalEntries,
  approveGlobalEntry,
  GLOBAL_STORAGE_KEY,
  isApproved,
  isGlobalApproved,
  removeProjectAndApprovals,
  revokeApproval,
  revokeGlobalApproval,
} from '../approvals.js';
import { approvableOf, isApprovableEntryId } from '../approvable.js';
import { grantProjectConsent, listProjects, registerProject, resolveProject } from '../projects.js';
import type { Claim } from '../../../hooks/wiki/claims.js';
import type { UserDirective } from '../../../hooks/project-memory/types.js';

// Counts the writes of the approvals file, which all go through atomicWriteJsonSync; the writes themselves are unchanged.
const writes = vi.hoisted(() => ({ json: 0 }));
vi.mock('../../../lib/atomic-write.js', async (original) => {
  const actual = await original<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteJsonSync: ((...args: Parameters<typeof actual.atomicWriteJsonSync>) => {
      writes.json += 1;
      return actual.atomicWriteJsonSync(...args);
    }) as typeof actual.atomicWriteJsonSync,
  };
});

const APPROVALS_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'approvals.ts')).href;
// One process: approve the entry named in ENTRY_ID for the directory named in PROJECT_DIR. Several run at once to test no approval is lost.
const APPROVE_CHILD = `
const { approveEntry } = await import(process.env.APPROVALS_URL);
approveEntry(process.env.PROJECT_DIR, process.env.ENTRY_ID, process.env.SHA256);
`;
const SLOW = 60_000;

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function claimOf(id: string, summary: string): Claim {
  return {
    frontmatter: {
      format: 1,
      id,
      revision: 1,
      lifecycle: 'active',
      subject: 'deploy.md',
      claim_kind: 'fact',
      assertion_origin: 'source',
      evidence: ['e1'],
      recorded_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      recall_summary: summary,
    },
    text: summary,
  };
}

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

describe('approvable entries', () => {
  const T = Date.UTC(2026, 11, 1);
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  const note = (timestamp: number, content: string) => ({ timestamp, source: 'manual' as const, category: 'inbox', content });
  const directive = (overrides: Partial<UserDirective>): UserDirective => ({
    timestamp: T,
    directive: 'Use pnpm',
    context: '',
    source: 'explicit',
    priority: 'high',
    ...overrides,
  });

  it('names a page by its file name and hashes it by the bytes of its file', () => {
    expect(approvableOf({ kind: 'page', filename: 'deploy.md', fileSha256: HASH_A })).toEqual({
      kind: 'page',
      entryId: 'deploy.md',
      sha256: HASH_A,
    });
  });

  it('names a note by its time, category and text, and hashes exactly its text', () => {
    const first = approvableOf({ kind: 'note', note: note(T, 'Use SQLite.') });

    expect(first.kind).toBe('note');
    expect(first.entryId).toMatch(/^note-[0-9a-f]{12}$/);
    expect(first.sha256).toBe(sha('Use SQLite.'));
    expect(approvableOf({ kind: 'note', note: note(T, 'Use SQLite.') }).entryId).toBe(first.entryId);
  });

  it('gives two notes with the same time different identifiers when their text differs', () => {
    const sqlite = approvableOf({ kind: 'note', note: note(T, 'Use SQLite.') });
    const postgres = approvableOf({ kind: 'note', note: note(T, 'Use Postgres.') });

    expect(postgres.entryId).not.toBe(sqlite.entryId);
  });

  it('names a directive by its stored identifier, or by a derived one, and hashes its text', () => {
    const stored = approvableOf({ kind: 'directive', directive: directive({ id: 'dir-a1b2c3d4' }) });
    const derived = approvableOf({ kind: 'directive', directive: directive({}) });

    expect(stored).toEqual({ kind: 'directive', entryId: 'dir-a1b2c3d4', sha256: sha('Use pnpm') });
    expect(derived.entryId).toMatch(/^dir-[0-9a-f]{8}$/);
    expect(derived.sha256).toBe(sha('Use pnpm'));
  });

  it('names a claim by its id and hashes the text shown for it', () => {
    const claim = approvableOf({ kind: 'claim', claim: claimOf('claim-1', 'Deploy is on Thursday') });

    expect(claim.entryId).toMatch(/^claim-[0-9a-f]{24}$/);
    expect(claim.sha256).toBe(sha('Deploy is on Thursday'));
    expect(approvableOf({ kind: 'claim', claim: claimOf('claim-2', 'Deploy is on Thursday') }).entryId).not.toBe(claim.entryId);
    expect(approvableOf({ kind: 'claim', claim: claimOf('claim.1', 'x') }).entryId).toMatch(/^claim-[0-9a-f]{24}$/);
  });

  it('holds the approval of a claim only for the recall summary that was approved', () => {
    const dir = plainDir('claims');
    const approved = approvableOf({ kind: 'claim', claim: claimOf('claim-1', 'Deploy is on Thursday') });
    approveEntry(dir, approved.entryId, approved.sha256);

    expect(isApproved(dir, approved.entryId, approved.sha256)).toBe(true);
    const changed = approvableOf({ kind: 'claim', claim: claimOf('claim-1', 'Deploy is on Friday') });
    expect(changed.entryId).toBe(approved.entryId);
    expect(isApproved(dir, changed.entryId, changed.sha256)).toBe(false);
  });

  it('accepts the identifiers an approval stores, and refuses any other name', () => {
    for (const id of ['deploy.md', 'note-0123456789ab', 'dir-a1b2c3d4', `claim-${'a'.repeat(24)}`]) {
      expect(isApprovableEntryId(id), id).toBe(true);
    }
    for (const id of ['', '../deploy.md', 'deploy.txt', 'a b', 'x.md.txt', 'dir/x']) {
      expect(isApprovableEntryId(id), id).toBe(false);
    }
  });
});

describe('approvals of several entries', () => {
  it('approves every entry of one call, whatever its kind', () => {
    const dir = plainDir('alpha');
    const approved = approveEntries(dir, [
      { entryId: 'deploy.md', sha256: HASH_A },
      { entryId: 'note-0123456789ab', sha256: HASH_B },
      { entryId: 'dir-a1b2c3d4', sha256: HASH_A },
    ]);

    expect(approved.map((approval) => approval.entryId)).toEqual(['deploy.md', 'note-0123456789ab', 'dir-a1b2c3d4']);
    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(true);
    expect(isApproved(dir, 'note-0123456789ab', HASH_B)).toBe(true);
    expect(isApproved(dir, 'dir-a1b2c3d4', HASH_A)).toBe(true);
  });

  it('writes nothing when one entry of the call is refused', () => {
    const dir = plainDir('alpha');

    expect(() => approveEntries(dir, [
      { entryId: 'deploy.md', sha256: HASH_A },
      { entryId: 'deploy.txt', sha256: HASH_A },
    ])).toThrow(ApprovalError);
    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(false);
    expect(() => readFileSync(approvalStorePath(), 'utf8')).toThrow();
  });

  it('keeps the last sha256 when one call names an entry twice, and stores one approval for it', () => {
    const dir = plainDir('alpha');
    approveEntries(dir, [{ entryId: 'deploy.md', sha256: HASH_A }, { entryId: 'deploy.md', sha256: HASH_B }]);

    expect(isApproved(dir, 'deploy.md', HASH_A)).toBe(false);
    expect(isApproved(dir, 'deploy.md', HASH_B)).toBe(true);
    const store = JSON.parse(readFileSync(approvalStorePath(), 'utf8')) as { approvals: unknown[] };
    expect(store.approvals).toHaveLength(1);
  });

  it('keeps the approvals of the other entries when a call approves some', () => {
    const dir = plainDir('alpha');
    approveEntry(dir, 'other.md', HASH_A);

    approveEntries(dir, [{ entryId: 'deploy.md', sha256: HASH_A }]);

    expect(isApproved(dir, 'other.md', HASH_A)).toBe(true);
  });

  it('grants nothing and does not overwrite a damaged store', () => {
    const dir = plainDir('alpha');
    registerProject(dir);
    const path = approvalStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const damaged = '{"schemaVersion":1,"approvals":[{"storageKey":';
    writeFileSync(path, damaged);

    expect(() => approveEntries(dir, [{ entryId: 'deploy.md', sha256: HASH_A }])).toThrow(ApprovalError);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  });

  it('approves the library entries of one call without registering a project', () => {
    approveGlobalEntries([{ entryId: 'deploy.md', sha256: HASH_A }, { entryId: 'use-pnpm.md', sha256: HASH_B }]);

    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(true);
    expect(isGlobalApproved('use-pnpm.md', HASH_B)).toBe(true);
    expect(listProjects()).toEqual([]);
  });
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

  it('stores 1000 library approvals in one write of the store', () => {
    const entries = Array.from({ length: 1000 }, (_, index) => ({
      entryId: `page-${index}.md`,
      sha256: index.toString(16).padStart(64, '0'),
    }));
    writes.json = 0;

    expect(approveGlobalEntries(entries)).toHaveLength(1000);
    expect(writes.json).toBe(1);
    expect(isGlobalApproved('page-0.md', entries[0].sha256)).toBe(true);
    expect(isGlobalApproved('page-999.md', entries[999].sha256)).toBe(true);
    expect(isGlobalApproved('page-999.md', HASH_A)).toBe(false);
  });
});

describe('approval store shape', () => {
  // An approval the store reads as valid; each row changes one part of the document it is in.
  function approval(changes: Record<string, unknown> = {}): Record<string, unknown> {
    return { storageKey: GLOBAL_STORAGE_KEY, entryId: 'deploy.md', sha256: HASH_A, approvedAt: '2026-12-31T10:00:00.000Z', ...changes };
  }

  const BROKEN_STORES: Array<[string, () => unknown]> = [
    ['a wrong schemaVersion', () => ({ schemaVersion: 2, approvals: [approval()] })],
    ['no approvals list', () => ({ schemaVersion: 1 })],
    ['an approvals object instead of a list', () => ({ schemaVersion: 1, approvals: { 'deploy.md': approval() } })],
    ['a list instead of the document', () => [approval()]],
    ['an empty storage key', () => ({ schemaVersion: 1, approvals: [approval({ storageKey: '' })] })],
    ['an empty entry identifier', () => ({ schemaVersion: 1, approvals: [approval({ entryId: '' })] })],
    ['an empty approval time', () => ({ schemaVersion: 1, approvals: [approval({ approvedAt: '' })] })],
    ['an uppercase sha256', () => ({ schemaVersion: 1, approvals: [approval({ sha256: HASH_A.toUpperCase() })] })],
    ['a short sha256', () => ({ schemaVersion: 1, approvals: [approval({ sha256: 'a'.repeat(63) })] })],
    ['a sha256 that is not hex', () => ({ schemaVersion: 1, approvals: [approval({ sha256: 'g'.repeat(64) })] })],
    ['a repeated approval of one entry', () => ({ schemaVersion: 1, approvals: [approval(), approval({ sha256: HASH_B })] })],
  ];

  it.each(BROKEN_STORES)('grants no library approval from a store with %s, and does not overwrite it', (_label, build) => {
    const path = approvalStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const damaged = JSON.stringify(build());
    writeFileSync(path, damaged);

    expect(() => isGlobalApproved('deploy.md', HASH_A)).toThrow(ApprovalError);
    expect(() => approveGlobalEntry('use-pnpm.md', HASH_B)).toThrow(ApprovalError);
    expect(() => revokeGlobalApproval('deploy.md')).toThrow(ApprovalError);
    expect(readFileSync(path)).toEqual(Buffer.from(damaged));
  });

  it('reads a store and its approvals with unknown keys', () => {
    const path = approvalStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, note: 'kept', approvals: [approval({ note: 'kept' })] }));

    expect(isGlobalApproved('deploy.md', HASH_A)).toBe(true);
  });
});
