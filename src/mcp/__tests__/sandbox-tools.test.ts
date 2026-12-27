import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../../features/sandbox/local-worktree.js';
import { buildAllTools } from '../tool-registry.js';

// The sandbox group has the worktree tools; the sandbox-run group has the run tools and store_add.
const SANDBOX_TOOL_NAMES = ['sandbox_destroy', 'sandbox_fork', 'sandbox_list', 'sandbox_release', 'sandbox_snapshot'];
const SANDBOX_RUN_TOOL_NAMES = ['sandbox_batch', 'sandbox_run', 'store_add'];

function groupToolNames(env: Record<string, string | undefined>, category: string): string[] {
  return buildAllTools(env)
    .filter((tool) => tool.category === category)
    .map((tool) => tool.name)
    .sort();
}

describe('sandbox tool groups', () => {
  it('are not registered unless OMC_ENABLE_TOOLS names them', () => {
    expect(groupToolNames({}, 'sandbox')).toEqual([]);
    expect(groupToolNames({}, 'sandbox-run')).toEqual([]);
    expect(groupToolNames({ OMC_ENABLE_TOOLS: 'sqlite' }, 'sandbox-run')).toEqual([]);
  });

  it('register the worktree tools with sandbox and the run tools with sandbox-run, and no tool of the other group', () => {
    expect(groupToolNames({ OMC_ENABLE_TOOLS: 'sandbox' }, 'sandbox')).toEqual(SANDBOX_TOOL_NAMES);
    expect(groupToolNames({ OMC_ENABLE_TOOLS: 'sandbox' }, 'sandbox-run')).toEqual([]);
    expect(groupToolNames({ OMC_ENABLE_TOOLS: 'sandbox-run' }, 'sandbox-run')).toEqual(SANDBOX_RUN_TOOL_NAMES);
    expect(groupToolNames({ OMC_ENABLE_TOOLS: 'sandbox-run' }, 'sandbox')).toEqual([]);
  });

  it('is off when OMC_DISABLE_TOOLS names it too', () => {
    expect(groupToolNames({ OMC_ENABLE_TOOLS: 'sandbox', OMC_DISABLE_TOOLS: 'sandbox' }, 'sandbox')).toEqual([]);
    expect(groupToolNames({ OMC_ENABLE_TOOLS: 'sandbox-run', OMC_DISABLE_TOOLS: 'sandbox-run' }, 'sandbox-run')).toEqual([]);
  });
});

describe('sandbox tool handlers', () => {
  let repo: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-mcp-')));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'owner@example.invalid'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'owner'], { cwd: repo });
    writeFileSync(join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    rmSync(repo, { recursive: true, force: true });
  });

  it('snapshots, forks, lists, destroys and releases through the tools, and names the code of a failure', async () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'sandbox' });
    const call = (name: string, args: unknown = {}) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`missing tool ${name}`);
      return tool.handler(args);
    };

    const snapshot = await call('sandbox_snapshot');
    const snapshotId = /Snapshot ([0-9a-f]{12}) created/.exec(snapshot.content[0].text)?.[1];
    expect(snapshotId).toBeDefined();

    const fork = await call('sandbox_fork', { snapshot_id: snapshotId });
    const branchId = /Branch ([0-9a-f]{12}) at/.exec(fork.content[0].text)?.[1];
    expect(branchId).toBeDefined();

    const listing = await call('sandbox_list');
    expect(listing.content[0].text).toContain(branchId as string);

    const destroyed = await call('sandbox_destroy', { branch_id: branchId });
    expect(destroyed.isError).toBeUndefined();

    const released = await call('sandbox_release', { snapshot_id: snapshotId });
    expect(released.isError).toBeUndefined();
    expect((await call('sandbox_list')).content[0].text).toBe('No sandbox snapshots or branches.');

    const failure = await call('sandbox_fork', { snapshot_id: 'ffffffffffff' });
    expect(failure.isError).toBe(true);
    expect(failure.content[0].text).toContain('snapshot_not_found');
  });

  it('rejects malformed arguments in the handler, so the standalone server cannot pass them through', async () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'sandbox' });
    const call = (name: string, args: unknown = {}) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`missing tool ${name}`);
      return tool.handler(args);
    };

    const missingBranch = await call('sandbox_destroy', {});
    expect(missingBranch.isError).toBe(true);
    expect(missingBranch.content[0].text).toContain('branch_id');

    const prototypeBranch = await call('sandbox_destroy', { branch_id: '__proto__' });
    expect(prototypeBranch.isError).toBe(true);

    const missingSnapshot = await call('sandbox_release');
    expect(missingSnapshot.isError).toBe(true);
    expect(missingSnapshot.content[0].text).toContain('snapshot_id');

    const malformedFork = await call('sandbox_fork', { snapshot_id: 'zz' });
    expect(malformedFork.isError).toBe(true);
  });

  it('says when a destroy or release removed nothing, and does not claim it did', async () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'sandbox' });
    const call = (name: string, args: unknown) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`missing tool ${name}`);
      return tool.handler(args);
    };

    const destroyed = await call('sandbox_destroy', { branch_id: '000000000000' });
    expect(destroyed.isError).toBeUndefined();
    expect(destroyed.content[0].text).toBe('Branch 000000000000 not found: nothing destroyed.');

    const released = await call('sandbox_release', { snapshot_id: 'ffffffffffff' });
    expect(released.isError).toBeUndefined();
    expect(released.content[0].text).toBe('Snapshot ffffffffffff not found or not held by the parent: nothing released.');
  });
});

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisteredTool = { handler: (args: unknown) => Promise<Reply> };

describe('sandbox tools of a session', () => {
  it('run and store in the session directory when it is not the process directory', async () => {
    const session = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-session-')));
    try {
      execFileSync('git', ['init', '-q'], { cwd: session });
      writeFileSync(join(session, 'note.txt'), 'a note of the session\n');
      vi.stubEnv('OMC_ENABLE_TOOLS', 'sandbox-run');
      vi.resetModules();
      const { createOmcToolsServer } = await import('../omc-tools-server.js');
      const registered = (createOmcToolsServer({ workingDirectory: session }).instance as unknown as {
        _registeredTools: Record<string, RegisteredTool | undefined>;
      })._registeredTools;
      const tool = (name: string): RegisteredTool => {
        const found = registered[name];
        if (!found) throw new Error(`${name} is not registered`);
        return found;
      };

      const run = await tool('sandbox_run').handler({ language: 'bash', code: 'pwd' });
      expect(run.content[0].text).toContain(session);

      const stored = await tool('store_add').handler({ path: 'note.txt', label: 'session' });
      expect(stored.isError).toBeUndefined();
      expect(stored.content[0].text).toContain('1 document(s) under doc:session');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(session, { recursive: true, force: true });
    }
  });
});
