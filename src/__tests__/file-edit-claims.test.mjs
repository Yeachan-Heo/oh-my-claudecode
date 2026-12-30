/* global console */
// Edit claims: one owner per file while OMC_FILE_LOCKS=1 (scripts/lib/file-edit-claims.mjs).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { processSubagentStop } from '../hooks/subagent-tracker/index.ts';
import { runForegroundSessionEndCleanup } from '../hooks/session-end/index.ts';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.ts';
import { listLocks, locksCommand, releaseLock } from '../cli/commands/file-claims.ts';
import { claimFile,
  fileClaimPath,
  fileLocksOn,
  listFileClaims,
  releaseFileClaim,
  releaseOwnerClaims, markFileClaimWarned, fileClaimWarning } from '../../scripts/lib/file-edit-claims.mjs';

const LEASE_MS = 600_000;
let root;
let stateDir;
let project;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'edit-claims-'));
  project = join(root, 'project');
  stateDir = join(project, '.omc', 'state');
  mkdirSync(join(project, 'src'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Tracker state of a session with the given agents: { agent_id: status }. started_at is set because the tracker merges a
 * pending write with the disk state by the agents' timestamps, and an agent without one would keep the disk copy.
 */
function trackerState(sessionId, agents) {
  const dir = join(stateDir, 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  const started_at = new Date().toISOString();
  const list = Object.entries(agents).map(([agent_id, status]) => ({ agent_id, agent_type: 'executor', status, started_at }));
  writeFileSync(join(dir, 'subagent-tracking-state.json'), JSON.stringify({ agents: list }));
}

const file = (name) => join(project, name);
const claimsDir = () => join(stateDir, 'file-claims');
const claimCount = () => (existsSync(claimsDir()) ? readdirSync(claimsDir()).filter((n) => n.endsWith('.json')).length : 0);
const readRecord = (path) => JSON.parse(readFileSync(fileClaimPath(stateDir, path), 'utf8'));
/** The file_ownership list that the real subagent tracker wrote for one agent of a session (undefined when none). */
const ownershipOf = (sessionId, agentId) => {
  const state = JSON.parse(readFileSync(join(stateDir, 'sessions', sessionId, 'subagent-tracking-state.json'), 'utf8'));
  return state.agents.find((a) => a.agent_id === agentId)?.file_ownership;
};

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

  it('warns an owner about a live holder once, and gives the same owner no second warning', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const first = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_000 });
    expect(first).toMatchObject({ status: 'held_by_other', warn: true });
    markFileClaimWarned({ stateDir, holder: first.record, warnKey: first.warnKey, now: 2_000 });
    expect(claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 3_000 })).toMatchObject({ status: 'held_by_other', warn: false });
  });

  it('takes a file over from a claim whose host session no longer runs', () => {
    trackerState('s1', { a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', env: { OMC_SESSION_OWNER_PID: '2147483647' }, now: 1_000 });
    expect(claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_000 }).status).toBe('taken_over');
  });

  it('records a warning as given only through markFileClaimWarned, so a warning that was not emitted comes again', () => {
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const first = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_000 });
    expect(first).toMatchObject({ status: 'held_by_other', warn: true });
    expect(claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_500 })).toMatchObject({ warn: true });
    markFileClaimWarned({ stateDir, holder: first.record, warnKey: first.warnKey, now: 2_000 });
    expect(claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 3_000 })).toMatchObject({ warn: false });
  });

  it('names no branch in a warning given outside a git repository', () => {
    const line = fileClaimWarning(file('src/x.ts'), { owner: { agent_id: 'a1', session_id: 's1' }, branch: null, claimed_at: 1_000 });
    expect(line).toContain('in session s1 with no branch since ');
    expect(line).not.toContain('detached');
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

  it('holds a file against an owner that no longer runs while its lease is fresh', () => {
    trackerState('s1', { a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: 1_000 });
    const result = claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: 2_000 });
    expect(result.status).toBe('held_by_other');
    expect(readRecord(file('src/x.ts')).owner.agent_id).toBe('a1');
    expect(existsSync(join(claimsDir(), 'incidents.jsonl'))).toBe(false);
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

describe('pre-tool hook (OMC_FILE_LOCKS=1)', () => {
  const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
  const HOOK = join(ROOT, 'scripts', 'pre-tool-enforcer.mjs');
  let home;

  beforeEach(() => {
    // A project outside git keeps its state under HOME/.omc (state-root.mjs), so the hook's state dir is HOME's.
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    stateDir = join(home, '.omc', 'state');
  });

  /** Run the PreToolUse hook the way Claude Code runs it: stdin JSON, cwd = the project, HOME isolated. */
  const hook = (data, env = {}) => spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: 's1', cwd: project, hook_event_name: 'PreToolUse', ...data }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, OMC_FILE_LOCKS: '1', ...env },
  });

  const decisionOf = (r) => {
    if (!r.stdout.trim()) return null;
    return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision ?? null;
  };
  const warningOf = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? null : null);
  // The [FILE LOCK] note is one line; the Edit reminder follows it after a blank line.
  const lockNoteOf = (r) => warningOf(r)?.split('\n').find((l) => l.includes('[FILE LOCK]')) ?? null;
  const editOf = (agent, name) => ({
    tool_name: 'Edit',
    agent_id: agent,
    tool_input: { file_path: join(project, name), old_string: 'a', new_string: 'b' },
  });

  it('lets the first agent edit and warns a second agent once about the same file', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook(editOf('a1', 'src/x.ts')))).toBeNull();
    expect(claimCount()).toBe(1);
    const denied = hook(editOf('a2', 'src/x.ts'));
    expect(decisionOf(denied)).toBeNull();
    expect(warningOf(denied)).toContain('a1');
    expect(warningOf(denied)).toContain('src/x.ts');
  });

  it('claims a notebook through notebook_path with the agent as owner', () => {
    trackerState('s1', { a2: 'running' });
    const r = hook({
      tool_name: 'NotebookEdit',
      agent_id: 'a2',
      tool_input: { notebook_path: join(project, 'n.ipynb'), new_source: 'x' },
    });
    expect(decisionOf(r)).toBeNull();
    expect(readRecord(join(project, 'n.ipynb')).owner).toMatchObject({ agent_id: 'a2', session_id: 's1' });
  });

  it('warns about a Bash write to a file that another live owner claimed', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    const denied = hook({
      tool_name: 'Bash',
      agent_id: 'a2',
      tool_input: { command: `echo hi > ${join(project, 'src/x.ts')}` },
    });
    expect(decisionOf(denied)).toBeNull();
    expect(warningOf(denied)).toContain('src/x.ts');
  });

  it('does not claim a pseudo device that a Bash redirect writes to, so two agents and the main thread get no warning', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: 'npm test > /dev/null 2>&1' } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: 'make 2>/dev/null' } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', tool_input: { command: 'cmd >/dev/null' } }))).toBeNull();
    expect(claimCount()).toBe(0);
  });

  it('lets an agent edit a file that no other agent claimed', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    expect(decisionOf(hook(editOf('a2', 'src/y.ts')))).toBeNull();
  });

  it('lets a second agent edit after the first agent stopped and its claims were released', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    expect(releaseOwnerClaims({ stateDir, agentId: 'a1', sessionId: 's1' })).toBe(1);
    expect(decisionOf(hook(editOf('a2', 'src/x.ts')))).toBeNull();
  });

  it('keeps a claim made in a submodule under OMC_STATE_DIR where the hook, SubagentStop and releaseLock all read it', () => {
    // The hook, SubagentStop and releaseLock resolve the claim root from the git toplevel of the submodule, so one state dir serves all three.
    const central = join(root, 'central');
    const sub = join(project, 'mysub');
    const subSource = join(root, 'sub-source');
    const identity = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    const git = (cwd, args) => spawnSync('git', args, { cwd, env: { ...process.env, ...identity }, encoding: 'utf8' });
    mkdirSync(subSource, { recursive: true });
    git(subSource, ['init', '-q']);
    writeFileSync(join(subSource, 'README.md'), 'sub\n');
    git(subSource, ['add', 'README.md']);
    git(subSource, ['commit', '-q', '-m', 'init']);
    git(project, ['init', '-q']);
    git(project, ['commit', '-q', '--allow-empty', '-m', 'init']);
    git(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'mysub']);
    const previous = process.env.OMC_STATE_DIR;
    try {
      process.env.OMC_STATE_DIR = central;
      stateDir = join(getOmcRoot(getGitTopLevel(sub)), 'state');
      trackerState('s1', { a1: 'running' });
      const edit = { tool_name: 'Edit', agent_id: 'a1', cwd: sub, tool_input: { file_path: join(sub, 'src/x.ts'), old_string: 'a', new_string: 'b' } };
      expect(decisionOf(hook(edit, { OMC_STATE_DIR: central }))).toBeNull();
      expect(releaseLock(join(sub, 'src/x.ts'), { directory: sub })).toBe(1);
      processSubagentStop({ session_id: 's1', cwd: sub, agent_id: 'a1', agent_type: 'executor' });
      expect(releaseLock(join(sub, 'src/x.ts'), { directory: sub })).toBe(0);
      expect(claimCount()).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }
  });

  it('warns with the holder session, its branch and the time of the claim, on one line', () => {
    spawnSync('git', ['init', '-q', '-b', 'feat/holder'], { cwd: project });
    stateDir = join(project, '.omc', 'state');
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    const line = lockNoteOf(hook(editOf('a2', 'src/x.ts')));
    expect(line).toContain('in session s1 on branch feat/holder since ');
    expect(line).not.toContain('\n');
  });

  it('warns a second session once, and not after the first session has released its claims', () => {
    trackerState('s1', { a1: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    const other = { ...editOf('b1', 'src/x.ts'), session_id: 's2' };
    expect(lockNoteOf(hook(other))).toContain('in session s1');
    expect(lockNoteOf(hook(other))).toBeNull();
    expect(releaseOwnerClaims({ stateDir, agentId: 'a1', sessionId: 's1' })).toBe(1);
    expect(lockNoteOf(hook(other))).toBeNull();
    expect(readRecord(file('src/x.ts')).owner).toMatchObject({ agent_id: 'b1', session_id: 's2' });
  });

  it('does not warn about a claim whose session no longer runs, and takes the file over', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'), { OMC_SESSION_OWNER_PID: '2147483647' });
    expect(warningOf(hook(editOf('a2', 'src/x.ts')))).toBeNull();
    expect(readRecord(file('src/x.ts')).owner.agent_id).toBe('a2');
  });

  it('does nothing without OMC_FILE_LOCKS=1: no warning and no claims directory', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    const env = { OMC_FILE_LOCKS: '' };
    expect(decisionOf(hook(editOf('a1', 'src/x.ts'), env))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/x.ts'), env))).toBeNull();
    expect(existsSync(join(stateDir, 'file-claims'))).toBe(false);
  });

  // The tracker tests run the built plugin (dist/, from the build of the test job), so the real recordFileOwnership writes the state.
  const PLUGIN = { CLAUDE_PLUGIN_ROOT: ROOT };

  it('records the claimed file in the file_ownership of the running agent through the real tracker', () => {
    trackerState('s1', { a1: 'running' });
    hook(editOf('a1', 'src/x.ts'), PLUGIN);
    expect(ownershipOf('s1', 'a1')).toEqual(['src/x.ts']);
  });

  it('does not record the ownership again for a renewed claim, so the tracker is not loaded for every write', () => {
    trackerState('s1', { a1: 'running' });
    hook(editOf('a1', 'src/x.ts'), PLUGIN);
    expect(ownershipOf('s1', 'a1')).toEqual(['src/x.ts']); // the tracker does record a new claim, so the next check means something
    trackerState('s1', { a1: 'running' }); // the entry is gone; a renewal by the same owner must not write it back
    hook(editOf('a1', 'src/x.ts'), PLUGIN);
    expect(ownershipOf('s1', 'a1') ?? []).toEqual([]);
  });

  it('records a takeover of an owner whose lease has ended under the agent that takes the file over', () => {
    trackerState('s1', { a1: 'stopped', a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() - LEASE_MS - 1_000 });
    expect(decisionOf(hook(editOf('a2', 'src/x.ts'), PLUGIN))).toBeNull();
    expect(ownershipOf('s1', 'a2')).toEqual(['src/x.ts']);
    expect(ownershipOf('s1', 'a1') ?? []).toEqual([]);
    expect(readFileSync(join(claimsDir(), 'incidents.jsonl'), 'utf8')).toContain('"new_owner":"a2"');
  });

  it('claims every target of a Bash call, and warns once about the one another agent holds', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    const warned = hook({
      tool_name: 'Bash',
      agent_id: 'a2',
      tool_input: { command: `echo 1 > ${file('src/y.ts')} && echo 2 > ${file('src/x.ts')}` },
    });
    expect(decisionOf(warned)).toBeNull();
    expect(warningOf(warned)).toContain('src/x.ts');
    expect(existsSync(fileClaimPath(stateDir, file('src/y.ts')))).toBe(true);
    expect(claimCount()).toBe(2);
  });

  it('warns a second agent about a claim of the root, when the call runs in a subdirectory of a git repository', () => {
    spawnSync('git', ['init', '-q'], { cwd: project });
    const sub = join(project, 'packages', 'a');
    mkdirSync(sub, { recursive: true });
    const rootSession = join(project, '.omc', 'state', 'sessions', 's1');
    mkdirSync(rootSession, { recursive: true });
    const started_at = new Date().toISOString();
    writeFileSync(join(rootSession, 'subagent-tracking-state.json'), JSON.stringify({ agents: [
      { agent_id: 'a1', agent_type: 'executor', status: 'running', started_at },
      { agent_id: 'a2', agent_type: 'executor', status: 'running', started_at },
    ] }));
    const edit = (agent) => hook({ tool_name: 'Edit', agent_id: agent, session_id: 's1', cwd: sub, tool_input: { file_path: file('src/x.ts'), old_string: 'a', new_string: 'b' } }, PLUGIN);
    expect(decisionOf(edit('a1'))).toBeNull();
    expect(decisionOf(edit('a2'))).toBeNull();
    expect(existsSync(join(project, '.omc', 'state', 'file-claims'))).toBe(true);
  });

  it('claims the file a chmod names, not its mode operand, so two agents on different files do not block each other', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `chmod +x ${file('src/a.sh')}` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `chmod +x ${file('src/b.sh')}` } }))).toBeNull();
    expect(claimCount()).toBe(2);
  });

  it('warns about a chmod of a file another agent claimed, and claims no mode operand', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `chmod +x ${file('src/a.sh')}` } });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `chmod 755 ${file('src/a.sh')}` } }))).toBeNull();
    expect(claimCount()).toBe(1);
  });

  it('claims the file a copy writes into a directory, not the directory, so two agents copying into one directory do not block each other', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp ${file('a.ts')} ${file('src')}/` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `cp ${file('b.ts')} ${file('src')}/` } }))).toBeNull();
    expect(claimCount()).toBe(2);
  });

  it('warns about a copy into a directory that overwrites a file another agent claimed', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    const denied = hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `cp ${file('other/x.ts')} ${file('src')}/` } });
    expect(decisionOf(denied)).toBeNull();
    expect(warningOf(denied)).toContain('x.ts');
  });

  it('claims no directory of a tar extraction, since the member names are not read', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `tar -xf ${file('pkg.tar')} -C ${file('src')}` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `cp ${file('b.ts')} ${file('src')}/` } }))).toBeNull();
    expect(claimCount()).toBe(1);
  });

  it('claims the target itself for cp -T and ln -n, not a path inside the directory they name', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    mkdirSync(file('dir'), { recursive: true });
    mkdirSync(join(project, 'releases', 'v1'), { recursive: true });
    symlinkSync(join(project, 'releases', 'v1'), file('current'));
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp -T ${file('a.ts')} ${file('dir')}` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `ln -sfn releases/v2 ${file('current')}` } }))).toBeNull();
    expect(existsSync(fileClaimPath(stateDir, file('dir')))).toBe(true);
    expect(existsSync(fileClaimPath(stateDir, join(file('dir'), 'a.ts')))).toBe(false);
    expect(existsSync(fileClaimPath(stateDir, file('current')))).toBe(true);
    expect(existsSync(fileClaimPath(stateDir, join(project, 'releases', 'v1', 'v2')))).toBe(false);
  });

  it('claims no file for the value of an rsync option, nor for a source with a trailing slash', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `rsync -a --exclude node_modules ${file('a')}/ ${file('out')}/` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `rsync -a --exclude node_modules ${file('b')}/ ${file('out')}/` } }))).toBeNull();
    expect(claimCount()).toBe(0);
  });

  it('claims the file an install writes into a directory, not the value of a long option such as --mode', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `install --mode 755 ${file('x.sh')} ${file('dir')}/` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `install --mode 755 ${file('y.sh')} ${file('dir')}/` } }))).toBeNull();
    expect(claimCount()).toBe(2);
  });

  it('claims the file a copy writes into a directory named without a trailing slash, and warns about an overwrite of it', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp ${file('a.ts')} ${file('src')}` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `cp ${file('b.ts')} ${file('src')}` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/a.ts')))).toBeNull();
    expect(claimCount()).toBe(2);
  });

  it('warns about a copy into a directory named without a trailing slash that overwrites a file another agent claimed', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    hook(editOf('a1', 'src/x.ts'));
    const denied = hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `cp ${file('other/x.ts')} ${file('src')}` } });
    expect(decisionOf(denied)).toBeNull();
    expect(warningOf(denied)).toContain('x.ts');
  });

  it('claims the file a move writes into a directory, named after its source', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `mv ${file('a.ts')} ${file('src')}/` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/a.ts')))).toBeNull();
  });

  it('claims the file a copy writes into the directory of -t, named after its source', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp -t ${file('src')} ${file('a.ts')}` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/a.ts')))).toBeNull();
  });

  it('claims the file an rsync of one file writes into a directory, named after its source', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `rsync -a ${file('a.ts')} ${file('src')}/` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/a.ts')))).toBeNull();
  });

  it('claims the file an rsync -T writes into a directory, since -T there takes a value and is no target', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `rsync -a -T ${file('tmp')} ${file('a.ts')} ${file('src')}/` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/a.ts')))).toBeNull();
    expect(existsSync(fileClaimPath(stateDir, file('src')))).toBe(false);
  });

  it('claims the link path of an ln -sfn into a real directory, not the directory itself', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    mkdirSync(file('dir'), { recursive: true });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `ln -sfn ${file('a.ts')} ${file('dir')}` } }))).toBeNull();
    expect(existsSync(fileClaimPath(stateDir, join(file('dir'), 'a.ts')))).toBe(true);
    expect(existsSync(fileClaimPath(stateDir, file('dir')))).toBe(false);
  });

  it('claims no file for a copy whose source is a glob, since the name is not one file', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp ${file('build')}/*.d.ts ${file('src')}/` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `cp ${file('other')}/*.d.ts ${file('src')}/` } }))).toBeNull();
    expect(claimCount()).toBe(0);
  });

  it('claims the file a copy writes into a directory when a directory of its source holds brackets, not the name', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    mkdirSync(file('app/posts'), { recursive: true });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp '${file('app/[id]/page.tsx')}' ${file('app/posts')}/` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'app/posts/page.tsx')))).toBeNull();
  });

  it('claims the file a copy writes into a directory when its source is an existing file whose name holds brackets', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    mkdirSync(file('pages'), { recursive: true });
    writeFileSync(file('pages/[slug].tsx'), '');
    mkdirSync(file('backup'), { recursive: true });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp '${file('pages/[slug].tsx')}' ${file('backup')}/` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'backup/[slug].tsx')))).toBeNull();
  });

  it('claims the file a copy writes into a -t directory that does not exist yet, named after its source', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp -t ${file('fresh')} ${file('a.ts')}` } }))).toBeNull();
    expect(existsSync(fileClaimPath(stateDir, file('fresh')))).toBe(false);
    expect(decisionOf(hook(editOf('a2', 'fresh/a.ts')))).toBeNull();
  });

  it('claims no file for an unzip -j member whose base name is a pattern, since that name is not one file', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `unzip -j ${file('a.zip')} 'src/*.ts' -d ${file('out')}` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `unzip -j ${file('b.zip')} 'lib/*.ts' -d ${file('out')}` } }))).toBeNull();
    expect(claimCount()).toBe(0);
  });

  it('claims the base name of a member that unzip -j extracts into a directory', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `unzip -jo ${file('pkg.zip')} src/x.ts -d ${file('out')}` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'out/x.ts')))).toBeNull();
  });

  it('claims a named member of an unzip, so an edit of that file by another agent is warned about', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `unzip -o ${file('pkg.zip')} src/x.ts` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/x.ts')))).toBeNull();
  });

  it('claims no directory that install -d makes', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `install -d ${file('out')}` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `install -d ${file('out')}` } }))).toBeNull();
    expect(claimCount()).toBe(0);
  });

  it('claims no file for a copy of a source directory into a directory', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    mkdirSync(file('pkgdir'), { recursive: true });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp -r ${file('pkgdir')} ${file('dst')}/` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `cp -r ${file('pkgdir')} ${file('dst')}/` } }))).toBeNull();
    expect(claimCount()).toBe(0);
  });

  it('claims the file a chmod -x names, since -x is the mode and not an option', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `chmod -x ${file('src/a.sh')}` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a2', tool_input: { command: `chmod -x ${file('src/a.sh')}` } }))).toBeNull();
  });

  it('claims the file a copy writes when its source path holds a variable', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `cp "$BUILD_DIR/x.ts" ${file('src')}/` } }))).toBeNull();
    expect(decisionOf(hook(editOf('a2', 'src/x.ts')))).toBeNull();
  });

  it('claims a scratch file under /dev/shm, so a second agent is warned about it', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    const scratch = `/dev/shm/omc-w2-e14-${process.pid}.txt`;
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `echo x > ${scratch}` } }))).toBeNull();
    const denied = hook({ tool_name: 'Edit', agent_id: 'a2', tool_input: { file_path: scratch, old_string: 'a', new_string: 'b' } });
    expect(decisionOf(denied)).toBeNull();
    expect(warningOf(denied)).toContain(`omc-w2-e14-${process.pid}.txt`);
  });

  it('warns about an apply_patch that names a file another agent holds, and claims the file before it', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook(editOf('a1', 'src/x.ts')))).toBeNull();
    // Relative headers are resolved against CLAUDE_PROJECT_DIR (the writer's root), set here to the project.
    const patch = '*** Begin Patch\n*** Update File: src/free.ts\n@@\n-a\n+b\n*** Update File: src/x.ts\n@@\n-a\n+b\n*** End Patch';
    const denied = hook({ tool_name: 'mcp__t__apply_patch', agent_id: 'a2', tool_input: { input: patch } }, { CLAUDE_PROJECT_DIR: project });
    expect(decisionOf(denied)).toBeNull();
    expect(warningOf(denied)).toContain('[FILE LOCK]');
    expect(warningOf(denied)).toContain('agent a1');
    expect(warningOf(denied)).toContain('src/x.ts');
    expect(existsSync(fileClaimPath(stateDir, file('src/free.ts')))).toBe(true);
    expect(claimCount()).toBe(2);
  });

  it('claims the path of a text_edit and warns about a text_edit of a file another agent holds', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook(editOf('a1', 'src/x.ts')))).toBeNull();
    const held = hook({ tool_name: 'mcp__t__text_edit', agent_id: 'a2', tool_input: { path: file('src/x.ts'), old_string: 'a', new_string: 'b' } });
    expect(decisionOf(held)).toBeNull();
    expect(warningOf(held)).toContain('[FILE LOCK]');
    expect(decisionOf(hook({ tool_name: 'mcp__t__text_edit', agent_id: 'a2', tool_input: { path: file('src/free.ts'), old_string: 'a', new_string: 'b' } }))).toBeNull();
    expect(readRecord(file('src/free.ts')).owner).toMatchObject({ agent_id: 'a2', session_id: 's1' });
  });

  it('claims no start directory of a find, since -delete and -exec act on the entries the walk finds', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `find ${project} -name '*.pyc' -delete` } }))).toBeNull();
    expect(decisionOf(hook({ tool_name: 'Bash', agent_id: 'a1', tool_input: { command: `find ${project} -name '*.pyc' -exec rm {} \\;` } }))).toBeNull();
    expect(claimCount()).toBe(0);
  });
});

describe('claim release at the end of an agent and of a session', () => {
  let home;
  let savedHome;

  beforeEach(() => {
    // The TypeScript side resolves the state root from HOME, the way the hook does for a project outside git.
    savedHome = process.env.HOME;
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    stateDir = join(home, '.omc', 'state');
  });

  afterEach(() => {
    process.env.HOME = savedHome;
  });

  it('removes the claims of a stopped subagent when its SubagentStop is processed', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    claimFile({ stateDir, filePath: file('src/y.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: Date.now() });
    processSubagentStop({ session_id: 's1', cwd: project, agent_id: 'a1', agent_type: 'executor' });
    expect(existsSync(fileClaimPath(stateDir, file('src/x.ts')))).toBe(false);
    expect(existsSync(fileClaimPath(stateDir, file('src/y.ts')))).toBe(true);
  });

  it('removes the claims of a stopped subagent when its SubagentStop comes from a subdirectory of a git repository', () => {
    spawnSync('git', ['init', '-q'], { cwd: project });
    stateDir = join(project, '.omc', 'state');
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    const sub = join(project, 'packages', 'a');
    mkdirSync(sub, { recursive: true });
    processSubagentStop({ session_id: 's1', cwd: sub, agent_id: 'a1', agent_type: 'executor' });
    expect(claimCount()).toBe(0);
  });

  it('removes the main-thread claims of a session when its foreground cleanup runs', async () => {
    trackerState('s1', {});
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'main', sessionId: 's1', tool: 'Edit', now: Date.now() });
    await runForegroundSessionEndCleanup(project, 's1', false);
    expect(claimCount()).toBe(0);
  });
});

describe('omc locks', () => {
  let savedHome;

  beforeEach(() => {
    savedHome = process.env.HOME;
    process.env.HOME = join(root, 'home');
    mkdirSync(process.env.HOME, { recursive: true });
    stateDir = join(process.env.HOME, '.omc', 'state');
  });

  afterEach(() => {
    process.env.HOME = savedHome;
  });

  it('refuses to release a claim within its lease, and the message says that the lease holds it', () => {
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(releaseLock(file('src/x.ts'), { directory: project })).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('is still within its lease'));
    } finally {
      error.mockRestore();
    }
    expect(claimCount()).toBe(1);
  });

  it('refuses to release a claim of a live owner (exit 1, record kept) and removes it with --force', () => {
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    expect(releaseLock(file('src/x.ts'), { directory: project })).toBe(1);
    expect(claimCount()).toBe(1);
    expect(releaseLock(file('src/x.ts'), { directory: project, force: true })).toBe(0);
    expect(claimCount()).toBe(0);
  });

  it('releases a claim from a subdirectory of a git repository, where the hook keeps the claims', () => {
    spawnSync('git', ['init', '-q'], { cwd: project });
    stateDir = join(project, '.omc', 'state');
    trackerState('s1', {});
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'main', sessionId: 's1', tool: 'Edit', now: Date.now() });
    const sub = join(project, 'packages', 'a');
    mkdirSync(sub, { recursive: true });
    expect(releaseLock(file('src/x.ts'), { directory: sub, force: true })).toBe(0);
    expect(claimCount()).toBe(0);
  });

  it('refuses to release a live claim from a subdirectory of a git repository without --force', () => {
    spawnSync('git', ['init', '-q'], { cwd: project });
    stateDir = join(project, '.omc', 'state');
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    const sub = join(project, 'packages', 'a');
    mkdirSync(sub, { recursive: true });
    expect(releaseLock(file('src/x.ts'), { directory: sub })).toBe(1);
    expect(claimCount()).toBe(1);
  });

  it('lists the claims and exits 0, and a claim time that does not parse reads as an unknown time', () => {
    trackerState('s1', { a1: 'running', a2: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    claimFile({ stateDir, filePath: file('src/y.ts'), agentId: 'a2', sessionId: 's1', tool: 'Edit', now: Date.now() });
    const broken = readRecord(file('src/y.ts'));
    writeFileSync(fileClaimPath(stateDir, file('src/y.ts')), JSON.stringify({ ...broken, claimed_at: 'abc' }));
    expect(() => fileClaimWarning(file('src/y.ts'), { owner: { agent_id: 'a2', session_id: 's1' }, branch: null, claimed_at: 'abc' })).not.toThrow();
    expect(fileClaimWarning(file('src/y.ts'), { owner: { agent_id: 'a2', session_id: 's1' }, branch: null, claimed_at: 'abc' })).toContain('since an unknown time.');
    const logs = [];
    const log = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      expect(listLocks({ directory: project })).toBe(0);
    } finally {
      console.log = log;
    }
    expect(logs).toHaveLength(2);
    expect(logs.some((line) => line.startsWith(`live  ${file('src/x.ts')}  agent a1  since `))).toBe(true);
    expect(logs.some((line) => line === `live  ${file('src/y.ts')}  agent a2  since an unknown time`)).toBe(true);
  });

  it('removes a live claim through the program with --force, and keeps it without --force', () => {
    trackerState('s1', { a1: 'running' });
    claimFile({ stateDir, filePath: file('src/x.ts'), agentId: 'a1', sessionId: 's1', tool: 'Edit', now: Date.now() });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const parseLocks = (args) => {
      const program = new Command();
      program.addCommand(locksCommand());
      program.parse(['locks', ...args], { from: 'user' });
    };
    try {
      parseLocks(['release', file('src/x.ts')]);
      expect(exit).toHaveBeenLastCalledWith(1);
      expect(claimCount()).toBe(1);
      parseLocks(['release', file('src/x.ts'), '--force']);
      expect(exit).toHaveBeenLastCalledWith(0);
      expect(claimCount()).toBe(0);
    } finally {
      cwd.mockRestore();
      exit.mockRestore();
      errors.mockRestore();
    }
  });

  it('registers the list and release commands, and release takes --force', () => {
    const names = locksCommand().commands.map((c) => c.name()).sort();
    expect(names).toEqual(['list', 'release']);
    const release = locksCommand().commands.find((c) => c.name() === 'release');
    expect(release.options.map((o) => o.long)).toContain('--force');
  });
});
