// Edit claims: one owner per file while OMC_FILE_LOCKS=1 (scripts/lib/file-edit-claims.mjs).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimFile,
  fileClaimPath,
  fileLocksOn,
  listFileClaims,
  releaseFileClaim,
  releaseOwnerClaims,
} from '../../scripts/lib/file-edit-claims.mjs';

const LEASE_MS = 600_000;
let root;
let stateDir;
let project;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'edit-claims-'));
  stateDir = join(root, 'state');
  project = join(root, 'project');
  mkdirSync(join(project, 'src'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Tracker state of a session with the given agents: { agent_id: status }. */
function trackerState(sessionId, agents) {
  const dir = join(stateDir, 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  const list = Object.entries(agents).map(([agent_id, status]) => ({ agent_id, agent_type: 'executor', status }));
  writeFileSync(join(dir, 'subagent-tracking-state.json'), JSON.stringify({ agents: list }));
}

const file = (name) => join(project, name);
const claimsDir = () => join(stateDir, 'file-claims');
const claimCount = () => (existsSync(claimsDir()) ? readdirSync(claimsDir()).filter((n) => n.endsWith('.json')).length : 0);
const readRecord = (path) => JSON.parse(readFileSync(fileClaimPath(stateDir, path), 'utf8'));

describe('fileLocksOn', () => {
  it('is on only for OMC_FILE_LOCKS=1', () => {
    expect(fileLocksOn({ OMC_FILE_LOCKS: '1' })).toBe(true);
    expect(fileLocksOn({ OMC_FILE_LOCKS: 'true' })).toBe(false);
    expect(fileLocksOn({})).toBe(false);
  });
});

describe('claimFile', () => {
  it('claims a free file and writes one record under file-claims', () => {
    trackerState('s1', { a1: 'running' });
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    expect(result.status).toBe('claimed');
    expect(claimCount()).toBe(1);
    const record = readRecord(file('src/x.ts'));
    expect(record).toMatchObject({
      schema: 'omc.file_claim.v0',
      path: file('src/x.ts'),
      owner: { agent_id: 'a1', session_id: 's1' },
      tool: 'Edit',
      claimed_at: 1_000,
      renewed_at: 1_000,
      lease_ms: LEASE_MS,
    });
  });

  it('holds a file out from another agent while the owner runs and its lease is fresh', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_000 });
    expect(result.status).toBe('held_by_other');
    expect(result.record.owner.agent_id).toBe('a1');
    expect(readRecord(file('src/x.ts')).owner.agent_id).toBe('a1');
  });

  it('renews the lease of the owner who claims again', () => {
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Write', now: 5_000 });
    expect(result.status).toBe('renewed');
    expect(readRecord(file('src/x.ts'))).toMatchObject({ claimed_at: 1_000, renewed_at: 5_000, tool: 'Write' });
  });

  it('takes over a record whose lease is older than the lease and writes one incident row', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const eleven = 1_000 + 11 * 60_000;
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: eleven });
    expect(result.status).toBe('taken_over');
    expect(readRecord(file('src/x.ts')).owner.agent_id).toBe('a2');
    const rows = readFileSync(join(claimsDir(), 'incidents.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'file_lock_incident_v0', previous_owner: 'a1', new_owner: 'a2' });
  });

  it('takes over from an owner that no longer runs, even with a fresh lease', () => {
    trackerState('s1', { a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_000 });
    expect(result.status).toBe('taken_over');
    expect(readFileSync(join(claimsDir(), 'incidents.jsonl'), 'utf8')).toContain('"type":"file_lock_incident_v0"');
  });

  it('keeps the main thread live on its lease alone and holds a file against agents', () => {
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'main', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 2_000 });
    expect(result.status).toBe('held_by_other');
    expect(result.record.owner.agent_id).toBe('main');
  });

  it('reads the lease length from OMC_FILE_LOCK_LEASE_SEC', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    const env = { OMC_FILE_LOCK_LEASE_SEC: '1' };
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', env, now: 1_000 });
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', env, now: 3_000 });
    expect(result.status).toBe('taken_over');
  });

  it('keys the record by the real path, so a symlink names the same file', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    const link = join(project, 'alias.ts');
    writeFileSync(file('src/x.ts'), '');
    symlinkSync(file('src/x.ts'), link);
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const result = claimFile({ stateDir, filePath: link, agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_000 });
    expect(result.status).toBe('held_by_other');
    expect(claimCount()).toBe(1);
  });
});

describe('releaseOwnerClaims', () => {
  it('removes only the records of the given agent in the given session', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    claimFile({ stateDir, filePath: file('src/y.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 1_000 });
    expect(releaseOwnerClaims({ stateDir, agentId: 'a1', sessionId: 's1' })).toBe(1);
    expect(existsSync(fileClaimPath(stateDir, file('src/x.ts')))).toBe(false);
    expect(existsSync(fileClaimPath(stateDir, file('src/y.ts')))).toBe(true);
  });

  it('removes the main-thread records of a session on session end', () => {
    trackerState('s1', {});
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'main', sessionId: 's1', tool: 'Edit', now: 1_000 });
    expect(releaseOwnerClaims({ stateDir, agentId: 'main', sessionId: 's1' })).toBe(1);
    expect(claimCount()).toBe(0);
  });
});

describe('releaseFileClaim (operator release)', () => {
  it('refuses to remove a live owner unless forced', () => {
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    expect(releaseFileClaim({ stateDir, filePath: file('src/x.ts') }).status).toBe('refused');
    expect(claimCount()).toBe(1);
    expect(releaseFileClaim({ stateDir, filePath: file('src/x.ts'), force: true }).status).toBe('released');
    expect(claimCount()).toBe(0);
  });

  it('lists each record with its live flag', () => {
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    const [entry] = listFileClaims({ stateDir });
    expect(entry).toMatchObject({ path: file('src/x.ts'), live: true });
  });
});
