// Regression: a real killed scale-up process that leaves a Git post-checkout hook
// alive must keep active_scale_up blocking shutdown until the hook's descendants end.

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstance,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  isProcessIdentityDead,
  publishOwnerEpoch,
} from '../team-owner-epoch.js';
import { inspectScaleUpDescendants } from '../scale-up-descendants.js';

const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';

function bumpTicks(identity: string): string {
  const linux = /^linux:(\d+)$/.exec(identity);
  return linux ? `linux:${Number(linux[1]) + 1}` : identity;
}

function bumpStrict(identity: string): string {
  const linux = /^linux:([^:]+):(\d+)$/.exec(identity);
  return linux ? `linux:${linux[1]}:${Number(linux[2]) + 1}` : bumpTicks(identity);
}

describe('killed scale-up fence even with a surviving hook', () => {
  const cleanupDirs: string[] = [];
  let previousStateDir: string | undefined;

  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    vi.unstubAllEnvs();
    for (const dir of cleanupDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort test cleanup
      }
    }
  });

  it.skipIf(process.platform !== 'linux').each(['keeps', 'clears'] as const)(
    'keeps the fence while a killed scaling process leaves a Git hook that %s its environment, then clears it',
    async (environment) => {
      previousStateDir = process.env.OMC_STATE_DIR;
      const repoDir = mkdtempSync(join(tmpdir(), 'omc-scale-killed-'));
      const binDir = mkdtempSync(join(homedir(), 'omc-scale-bin-'));
      const scriptDir = mkdtempSync(join(tmpdir(), 'omc-scale-script-'));
      cleanupDirs.push(repoDir, binDir, scriptDir);
      process.env.OMC_STATE_DIR = join(repoDir, '.omc', 'state');
      const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
        cwd, encoding: 'utf-8', stdio: 'pipe',
      }).trim();
      git(repoDir, 'init', '-q', '-b', 'feature');
      git(repoDir, 'config', 'user.email', 'test@example.invalid');
      git(repoDir, 'config', 'user.name', 'test');
      git(repoDir, 'config', 'commit.gpgsign', 'false');
      writeFileSync(join(repoDir, 'README.md'), '# scale test\n');
      git(repoDir, 'add', 'README.md');
      git(repoDir, 'commit', '-qm', 'init');

      const teamName = `scale-killed-${Date.now().toString(36)}`;
      const token = `hook-token-${teamName}`;
      const started = join(repoDir, `hook-started-${token}`);
      const finished = join(repoDir, `hook-finished-${token}`);
      const release = join(repoDir, `hook-release-${token}`);
      const hook = join(repoDir, '.git', 'hooks', 'post-checkout');
      writeFileSync(hook, [
        '#!/bin/sh',
        ...(environment === 'clears' ? [`[ -n "$CLEARED" ] || exec env -i CLEARED=1 "PATH=$PATH" "$0"`, "trap '' INT"] : []),
        `printf 'started\\n' > '${started}'`,
        `i=0; while [ ! -f '${release}' ] && [ "$i" -lt 300 ]; do sleep 0.05; i=$((i + 1)); done`,
        `printf 'finished\\n' > '${finished}'`,
        'exit 0',
        '',
      ].join('\n'));
      chmodSync(hook, 0o755);

      const fakeClaude = join(binDir, 'claude');
      writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n');
      chmodSync(fakeClaude, 0o755);

      await reserveTeamInstance({ teamName, cwd: repoDir, instanceId: INSTANCE_ID });
      const binding = createTeamInstanceBinding({ teamName, cwd: repoDir, instanceId: INSTANCE_ID });
      mkdirSync(binding.state_root, { recursive: true });
      const start = currentProcessStartIdentity();
      const strict = currentStrictProcessStartIdentity();
      if (!start || !strict) throw new Error('fixture process identity unavailable');
      const owner = publishOwnerEpoch(repoDir, teamName, 1, {
        pid: 2_147_483_647,
        processStartedAt: bumpTicks(start),
        serviceOwnerStartedAt: bumpStrict(strict),
        nonce: 'dead-scale-owner',
      });
      const now = new Date().toISOString();
      const tmuxIdentity = {
        socket_path: '/tmp/omc-scale-killed-test.sock',
        server_pid: 4242,
        process_started_at: 'linux:424242',
      };
      const configPath = absPath(repoDir, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        name: teamName,
        instance_id: INSTANCE_ID,
        tmux_session: `herdr:${teamName}`,
        leader_pane_id: 'w1:p1',
        tmux_server_identity: tmuxIdentity,
        leader_cwd: repoDir,
        team_state_root: binding.state_root,
        task: 'scale-up hook fence',
        agent_type: 'claude',
        worker_launch_mode: 'interactive',
        worker_count: 0,
        max_workers: 20,
        workers: [],
        next_task_id: 1,
        next_worker_index: 1,
        worktree_mode: 'named',
        created_at: now,
        state_revision: 1,
        lifecycle_state: 'active',
        runtime_owner_epoch: owner,
        service_descriptor: {
          schema_version: 1,
          service_generation: 1,
          service_attempt_id: 'launch',
          workspace_root: repoDir,
          leader_branch: 'feature',
          auto_merge_enabled: true,
          cadence_policy: 'disabled',
        },
      }));
      writeFileSync(
        absPath(repoDir, TeamPaths.config(teamName)).replace(/config\.json$/, 'manifest.json'),
        JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID, tmux_server_identity: tmuxIdentity }),
      );
      await withTeamInstanceLifecycleLock(repoDir, teamName, async () => {
        await activateTeamInstanceUnderLock(binding);
      });

      const tsxLoader = pathToFileURL(join(process.cwd(), 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
      const scalingUrl = pathToFileURL(join(process.cwd(), 'src', 'team', 'scaling.ts')).href;
      const childScript = join(scriptDir, 'scale-child.mts');
      writeFileSync(childScript, [
        `import { scaleUp } from '${scalingUrl}';`,
        `const result = await scaleUp(${JSON.stringify(teamName)}, 1, 'claude',`,
        `  [{ subject: 'demo', description: 'demo task' }], ${JSON.stringify(repoDir)}, process.env);`,
        `process.stdout.write(JSON.stringify(result));`,
        '',
      ].join('\n'));
      const scale = spawn(process.execPath, ['--import', tsxLoader, childScript], {
        cwd: repoDir,
        env: {
          ...process.env,
          OMC_STATE_DIR: process.env.OMC_STATE_DIR,
          OMC_TEAM_SCALING_ENABLED: '1',
          OMC_DISABLE_MULTIREPO: '1',
          OMC_TEAM_SKIP_READY_WAIT: '1',
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: environment === 'clears',
      });
      if (!scale.pid) throw new Error('scale process did not start');
      const scalePid = scale.pid;
      let childOutput = '';
      scale.stdout?.on('data', chunk => { childOutput += String(chunk); });
      scale.stderr?.on('data', chunk => { childOutput += String(chunk); });
      let markerForCleanup: string | undefined;
      let markerStartForCleanup: string | undefined;
      try {
        const deadline = Date.now() + 15_000;
        while (!existsSync(started)) {
          if (Date.now() >= deadline) throw new Error(`scale-up did not reach worktree hook: ${childOutput}`);
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        const fenceConfig = JSON.parse(readFileSync(configPath, 'utf-8')) as {
          active_scale_up?: { operation_id: string; phase: string; pid: number; process_started_at: string; descendant_marker?: string };
        };
        expect(fenceConfig.active_scale_up).toMatchObject({ phase: 'effects', pid: scalePid, descendant_marker: expect.any(String) });
        const marker = fenceConfig.active_scale_up!.descendant_marker!;
        const operationId = fenceConfig.active_scale_up!.operation_id;
        const markerStart = fenceConfig.active_scale_up!.process_started_at;
        markerForCleanup = marker;
        markerStartForCleanup = markerStart;

        const scaleExit = new Promise<void>(resolve => scale.once('exit', () => resolve()));
        // Cancelling the group also ends Git, so only the hook is left.
        if (environment === 'clears') process.kill(-scalePid, 'SIGINT');
        else process.kill(scalePid, 'SIGKILL');
        await scaleExit;
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(isProcessIdentityDead({ pid: scalePid, process_started_at: markerStart })).toBe(true);
        const groups = environment === 'clears' ? [scalePid] : [];
        const inspect = () => inspectScaleUpDescendants(marker, markerStart, scalePid, 'scale_up', groups);
        await vi.waitFor(() => expect(inspect().status).toBe(environment === 'clears' ? 'unknown' : 'alive'), { timeout: 5_000 });

        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        const reason = environment === 'clears' ? 'unverified:proc_unmarked_in_operation_group' : 'alive';
        await expect(shutdownTeamV2(teamName, repoDir, {
          force: environment === 'keeps',
          timeoutMs: 0,
          instanceId: INSTANCE_ID,
        })).rejects.toThrow(new RegExp(`shutdown_blocked:active_scale_up:${operationId}:scale_up_descendants_${reason}:`));
        const blockedState = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
        expect(blockedState.lifecycle_state).toBe('active');
        expect(blockedState.active_scale_up).toMatchObject({ operation_id: operationId, descendant_marker: marker });

        writeFileSync(release, 'release\n');
        const releaseDeadline = Date.now() + 10_000;
        while (!existsSync(finished)) {
          if (Date.now() >= releaseDeadline) throw new Error('hook did not finish after release');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        while (inspect().status !== 'stopped') {
          if (Date.now() >= releaseDeadline) throw new Error('scale-up descendants did not stop');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await expect(shutdownTeamV2(teamName, repoDir, {
          force: true,
          timeoutMs: 0,
          instanceId: INSTANCE_ID,
        })).resolves.toEqual({ outcome: 'cleaned' });
        expect(existsSync(configPath)).toBe(false);
      } finally {
        if (markerForCleanup) {
          const survivors = inspectScaleUpDescendants(markerForCleanup, markerStartForCleanup);
          if (survivors.status === 'alive') {
            for (const pid of survivors.pids) {
              try {
                process.kill(pid, 'SIGKILL');
              } catch {
                // already gone
              }
            }
          }
        }
        try {
          process.kill(scalePid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
    },
    30_000,
  );
});
