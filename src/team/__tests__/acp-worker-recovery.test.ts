import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { realpathSync, writeFileSync } from 'fs';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolveWorkerConversation } from '../worker-conversation.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

// The recovery of an ACP worker: its launch runs the runtime CLI in --acp-worker mode, so the recovery starts that CLI as
// recorded at start, with the runtime CLI installed now and no provider conversation to reopen. The provider and tmux are
// not started; the team state files are real.

vi.mock('../model-contract.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../model-contract.js')>(),
  resolveValidatedBinaryPath: (agentType?: string) => `/usr/bin/${agentType ?? 'claude'}`,
  buildWorkerArgv: (agentType?: string) => [`/usr/bin/${agentType ?? 'claude'}`],
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

vi.mock('../worker-conversation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-conversation.js')>();
  return { ...actual, resolveWorkerConversation: vi.fn(actual.resolveWorkerConversation) };
});

const TEAM = 'acp-worker-recovery';
const WORKER = 'worker-1';
const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';
const RECOVERY = 'recovery-acp';
const RUNTIME_RECORDED = '/recorded/install/runtime-cli.cjs';
const RUNTIME_CURRENT = '/current/install/runtime-cli.cjs';
const OWNERSHIP = {
  provider: 'tmux',
  providerTarget: 'demo-session:0',
  paneId: '%2',
  splitTarget: '',
  leaderPaneId: '%1',
  reservedPaneIds: [],
  source: 'adopted',
};

// A git repository with one commit. The identity comes from the environment, not from the repository configuration.
function initLeaderRepo(dir: string): void {
  const identity = {
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@test.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@test.com',
  };
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, ...identity } });
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, '.gitignore'), '.omc/\n');
  writeFileSync(join(dir, 'README.md'), '# Test\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial commit']);
}

describe('a recovery of an ACP worker', () => {
  let cwd = '';
  let home = '';
  let program = '';

  beforeEach(async () => {
    home = realpathSync.native(await mkdtemp(join(tmpdir(), 'acp-worker-recovery-home-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    // The runtime CLI installed now is the one OMC_RUNTIME_CLI_PATH names; the launch recorded another path.
    vi.stubEnv('OMC_RUNTIME_CLI_PATH', RUNTIME_CURRENT);
    // The transport is recorded in the launch; an empty OMC_TEAM_ACP does not change it.
    vi.stubEnv('OMC_TEAM_ACP', '');
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'acp-worker-recovery-')));
    initLeaderRepo(cwd);
    program = join(cwd, 'gemini-acp');
    await writeFile(program, '#!/bin/sh\n', 'utf8');
    vi.mocked(resolveWorkerConversation).mockClear();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (cwd) removeWithPushGuards(cwd);
    if (home) await rm(home, { recursive: true, force: true });
  });

  /** The launch an ACP worker recorded at its start, with its program at `programPath`. */
  function acpLaunch(programPath = program): Record<string, unknown> {
    return {
      schema_version: 1,
      provider: 'gemini',
      model: null,
      binary: process.execPath,
      args: [RUNTIME_RECORDED, '--acp-worker', '--provider', 'gemini', '--origin', 'user', '--', programPath],
      transport: 'acp',
    };
  }

  /** Builds the recovery pane of the worker with the given launch; `resume` sets the owner's resume request. */
  async function pendingFor(launch: Record<string, unknown>, resume: boolean) {
    const { buildRecoveryPaneContext } = await import('../runtime-v2.js');
    return buildRecoveryPaneContext(
      {
        teamName: TEAM,
        cwd,
        workerName: WORKER,
        requestId: 'request-1',
        instanceId: INSTANCE_ID,
        ...(resume ? { resumeConversation: true } : {}),
      } as never,
      { workerName: WORKER, recoveryId: RECOVERY, replacementGeneration: 1 } as never,
      {
        name: WORKER,
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        worker_cli: launch.provider,
        working_dir: cwd,
        launch_env: {},
      } as never,
      launch as never,
      OWNERSHIP as never,
      'pane-attempt-1',
      INSTANCE_ID as never,
    );
  }

  it('starts the runtime CLI installed now, in --acp-worker mode, with no conversation to resume', async () => {
    const pending = await pendingFor(acpLaunch(), true);

    expect(pending.gate.providerArgv).toEqual([
      process.execPath,
      RUNTIME_CURRENT,
      '--acp-worker',
      '--provider',
      'gemini',
      '--origin',
      'user',
      '--',
      program,
    ]);
    expect(pending.transport).toBe('acp');
    expect(pending.gate.env?.OMC_TEAM_WORKER_TRANSPORT).toBe('acp');
    expect(pending.promptMode).toBe(false);
    expect(pending.conversation).toMatchObject({ conversation: 'fresh', reason: 'acp_worker', session_id: null });
    expect(resolveWorkerConversation).not.toHaveBeenCalled();
  });

  it('starts the same runtime CLI call for a recovery that does not ask to resume', async () => {
    const pending = await pendingFor(acpLaunch(), false);

    expect(pending.gate.providerArgv).toEqual([
      process.execPath,
      RUNTIME_CURRENT,
      '--acp-worker',
      '--provider',
      'gemini',
      '--origin',
      'user',
      '--',
      program,
    ]);
    expect(pending.conversation).toBeUndefined();
    expect(pending.gate.env).not.toHaveProperty('OMC_TEAM_WORKER_TRANSPORT');
    expect(resolveWorkerConversation).not.toHaveBeenCalled();
  });

  it('refuses a recovery whose ACP program no longer exists, as a changed provider path', async () => {
    await expect(pendingFor(acpLaunch(join(cwd, 'missing-acp')), true)).rejects.toThrow('provider path changed');
  });

  it('refuses a recovery whose runtime CLI file no longer exists, as a changed provider path', async () => {
    await expect(pendingFor({ ...acpLaunch(), binary: join(cwd, 'missing-node') }, true)).rejects.toThrow(
      'provider path changed',
    );
  });

  it('keeps a native launch as recorded, with no runtime CLI substitution', async () => {
    const native = {
      schema_version: 1,
      provider: 'gemini',
      model: null,
      binary: '/usr/bin/gemini',
      args: ['--model', 'm1'],
    };
    const pending = await pendingFor(native, false);

    expect(pending.gate.providerArgv).toEqual(['/usr/bin/gemini', '--model', 'm1']);
    expect(pending.transport).toBeUndefined();
  });
});
