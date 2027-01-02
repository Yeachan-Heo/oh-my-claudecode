import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

import { decideDeadOwnerActiveFences, decideStoppedScaleUpFence } from '../runtime-owner-shutdown.js';
import { SCALE_UP_DESCENDANT_ENV_KEY } from '../scale-up-descendants.js';

const children: ChildProcess[] = [];

function spawnLiveChild(env: NodeJS.ProcessEnv = {}): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
  if (!child.pid) throw new Error('child process did not start');
  children.push(child);
  return child;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // already gone
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

function scaleDownFence(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    operation_id: 'scale-down-op',
    phase: 'effects' as const,
    pid: 2_147_483_647,
    process_started_at: 'linux:1',
    descendant_marker: 'scale-down-marker',
    workers: [],
    state_revision: 2,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function deadOwner(overrides: Record<string, unknown> = {}) {
  return {
    epoch: 1,
    nonce: 'owner-nonce',
    pid: 2_147_483_647,
    process_started_at: 'linux:1',
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('a scale-up that ended while the team owner lives', () => {
  afterEach(async () => {
    for (const child of children.splice(0)) await stopChild(child);
  });

  it.each(['effects', 'failed'])('blocks a shutdown in phase %s without force while its Git and hook children are unknown', (phase) => {
    const record = scaleDownFence({ phase, descendant_marker: undefined }) as never;
    expect(decideStoppedScaleUpFence({ active_scale_up: record })).toEqual({
      release: false, block: true,
      detail: 'scale_up_descendants_unverified:scale_up_descendant_marker_missing:force_shutdown_releases_fence',
    });
    expect(decideStoppedScaleUpFence({ active_scale_up: record }, true)).toEqual({ release: true, block: false });
  });

  it.skipIf(process.platform !== 'linux')('blocks a forced shutdown while one of its children runs', async () => {
    const marker = `scale-up-alive-${Date.now()}`;
    const child = spawnLiveChild({ [SCALE_UP_DESCENDANT_ENV_KEY]: marker });
    const record = scaleDownFence({ descendant_marker: marker }) as never;
    await expect.poll(() => decideStoppedScaleUpFence({ active_scale_up: record }, true), { timeout: 5_000 })
      .toEqual({ release: false, block: true, detail: `scale_up_descendants_alive:${child.pid}` });
  });

  it('does not block a shutdown with a committed scale-up', () => {
    expect(decideStoppedScaleUpFence({ active_scale_up: scaleDownFence({ phase: 'committed' }) as never }).block).toBe(false);
  });
});

describe('dead-owner scale-down fence decisions', () => {
  afterEach(async () => {
    for (const child of children.splice(0)) await stopChild(child);
  });

  it.skipIf(process.platform !== 'linux').each([
    ['effects', {}],
    ['failed', { phase: 'failed' }],
    ['resumed draining', { phase: 'draining', created_at: '2026-01-01T00:00:00.000Z' }],
    // The process that resumed the operation started after the child of the first attempt.
    ['resumed effects', { process_started_at: 'linux:999999999999' }],
  ])(
    'keeps a scale-down (%s) blocked while a surviving descendant carries its marker',
    async (_name, overrides) => {
      const marker = `scale-down-alive-${Date.now()}`;
      const child = spawnLiveChild({ [SCALE_UP_DESCENDANT_ENV_KEY]: marker });
      const deadline = Date.now() + 5_000;
      while (true) {
        const decisions = decideDeadOwnerActiveFences(
          { active_recovery: undefined, active_scale_down: scaleDownFence({ descendant_marker: marker, ...overrides }) as never },
          deadOwner() as never,
          true,
        );
        if (decisions.detail?.active_scale_down?.includes(`scale_down_descendants_alive:${child.pid}`)) {
          expect(decisions.block.active_scale_down).toBe(true);
          expect(decisions.release.active_scale_down).toBe(false);
          break;
        }
        if (Date.now() >= deadline) throw new Error('descendant was not observed alive');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
  );

  it('keeps an effects-phase scale-down with unverifiable descendants blocked unless forced', () => {
    const unforced = withPlatform('darwin', () => decideDeadOwnerActiveFences(
      { active_recovery: undefined, active_scale_down: scaleDownFence() as never },
      deadOwner() as never,
      false,
    ));
    expect(unforced.block.active_scale_down).toBe(true);
    expect(unforced.release.active_scale_down).toBe(false);
    expect(unforced.detail?.active_scale_down).toBe(
      'scale_down_descendants_unverified:scale_down_descendants_unverifiable:darwin:force_shutdown_releases_fence',
    );
    const forced = withPlatform('darwin', () => decideDeadOwnerActiveFences(
      { active_recovery: undefined, active_scale_down: scaleDownFence() as never },
      deadOwner() as never,
      true,
    ));
    expect(forced.block.active_scale_down).toBe(false);
    expect(forced.release.active_scale_down).toBe(true);
  });

  it.each([false, true])(
    'keeps an effects-phase scale-down from a version without the marker blocked unless forced (force: %s)',
    (force) => {
      const decisions = decideDeadOwnerActiveFences(
        {
          active_recovery: undefined,
          active_scale_down: scaleDownFence({ descendant_marker: undefined }) as never,
        },
        deadOwner() as never,
        force,
      );
      expect(decisions.block.active_scale_down).toBe(!force);
      expect(decisions.release.active_scale_down).toBe(force);
      expect(decisions.detail?.active_scale_down).toBe(force
        ? undefined
        : 'scale_down_descendants_unverified:scale_down_descendant_marker_missing:force_shutdown_releases_fence');
    },
  );

  it('releases a dead-owner draining scale-down by PID without inspecting descendants', () => {
    const decisions = withPlatform('darwin', () => decideDeadOwnerActiveFences(
      {
        active_recovery: undefined,
        active_scale_down: scaleDownFence({ phase: 'draining' }) as never,
      },
      deadOwner() as never,
      false,
    ));
    expect(decisions.release.active_scale_down).toBe(true);
    expect(decisions.block.active_scale_down).toBe(false);
  });
});
