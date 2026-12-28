import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { atomicWriteJson } from '../fs-utils.js';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

const inboxGate = vi.hoisted(() => {
  let armed = false;
  let entered: Promise<void> = Promise.resolve();
  let blocked: Promise<void> = Promise.resolve();
  let markEntered: (() => void) | undefined;
  return {
    arm(): { entered: Promise<void>; release: () => void } {
      armed = true;
      let markBlocked: (() => void) | undefined;
      let released = false;
      entered = new Promise<void>((resolve) => { markEntered = resolve; });
      blocked = new Promise<void>((resolve) => { markBlocked = resolve; });
      return {
        entered,
        release: () => {
          armed = false;
          if (released) return;
          released = true;
          markBlocked?.();
        },
      };
    },
    hold(message: string): Promise<void> | undefined {
      if (!armed || !message.startsWith('### Rebase conflict:')) return undefined;
      armed = false;
      markEntered?.();
      return blocked;
    },
  };
});

vi.mock('../worker-bootstrap.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-bootstrap.js')>();
  return {
    ...actual,
    appendToInbox: async (teamName: string, workerName: string, message: string, cwd: string): Promise<void> => {
      const held = inboxGate.hold(message);
      if (held) await held;
      return actual.appendToInbox(teamName, workerName, message, cwd);
    },
  };
});

describe('auto-merge superseded service state', () => {
  const context = useMergeFixture({ workerCount: 3 });
  const { start, ancestryStatus } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;
  let persistedPath: string;

  beforeEach(() => {
    ({ fixture, config } = context);
    persistedPath = join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
  });

  function readState(): {
    lastShas?: Record<string, string>;
    service?: { generation: number; attemptId: string; instanceId?: string };
    pendingFanOut?: unknown;
  } {
    return JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      lastShas?: Record<string, string>;
      service?: { generation: number; attemptId: string; instanceId?: string };
      pendingFanOut?: unknown;
    };
  }

  it.each([
    { label: 'without an instanceId', service: { generation: 1, attemptId: 'earlier-team' } },
    { label: 'from another instance', service: { generation: 1, attemptId: 'earlier-team', instanceId: 'earlier-team' } },
  ])('overwrites a leftover same-generation record $label', async ({ service }) => {
    const worker = fixture.workers[0];
    config.instanceId = 'new-team';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'new-team-attempt';
    atomicWriteJson(persistedPath, {
      lastShas: { 'earlier-team-worker': 'a'.repeat(40) },
      pendingFanOut: {
        instanceId: 'earlier-team',
        leaderBranch: config.leaderBranch,
        workers: {
          'earlier-team-worker': {
            workerSha: 'b'.repeat(40),
            leaderSha: 'c'.repeat(40),
            candidate: 'd'.repeat(40),
          },
        },
      },
      service,
    });

    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.pollOnce();

    const saved = readState();
    expect(saved.service).toEqual({ generation: 1, attemptId: 'new-team-attempt', instanceId: 'new-team' });
    expect(saved.lastShas).toEqual({ [worker.name]: fixture.getBranchSha(worker.branch) });
    expect(saved.pendingFanOut).toBeUndefined();
  });

  it('overwrites a leftover higher-generation record from another instance', async () => {
    const worker = fixture.workers[0];
    config.instanceId = 'new-team';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'new-team-attempt';
    atomicWriteJson(persistedPath, {
      lastShas: { 'earlier-team-worker': 'a'.repeat(40) },
      service: { generation: 7, attemptId: 'earlier-team', instanceId: 'earlier-team' },
    });

    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.pollOnce();

    const saved = readState();
    expect(saved.service).toEqual({ generation: 1, attemptId: 'new-team-attempt', instanceId: 'new-team' });
    expect(saved.lastShas).toEqual({ [worker.name]: fixture.getBranchSha(worker.branch) });
  });

  it('refuses to write when another process saved a newer generation of the same instance', async () => {
    const [firstWorker, otherWorker] = fixture.workers;
    config.instanceId = 'same-instance';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'attempt-1';
    const handle = await start();
    await handle.registerWorker(firstWorker.name);

    const newerState = {
      lastShas: { 'other-process-worker': 'f'.repeat(40) },
      service: { generation: 2, attemptId: 'attempt-2', instanceId: 'same-instance' },
    };
    atomicWriteJson(persistedPath, newerState);

    await handle.registerWorker(otherWorker.name);
    await handle.pollOnce();

    expect(readState()).toEqual(newerState);
  });

  it('keeps the newer generation pending publication when a superseded conflict fan-out resumes', async () => {
    const { leaderBranch } = config;
    const [receiver, oldSender, newSender] = fixture.workers;
    config.instanceId = 'superseded-service';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'generation-1';
    const base = fixture.getBranchSha(leaderBranch);
    await fixture.commitFile(receiver.name, 'README.md', 'receiver edit\n');
    await fixture.commitFile(oldSender.name, 'README.md', 'old sender edit\n');

    const handles: Array<Awaited<ReturnType<typeof start>>> = [];
    let pendingPoll: Promise<void> | undefined;
    const gate = inboxGate.arm();
    try {
      const first = await start();
      handles.push(first);
      await first.registerWorker(oldSender.name, base);
      await first.registerWorker(newSender.name, base);
      await first.registerWorker(receiver.name, base);

      pendingPoll = first.pollOnce();
      await gate.entered;

      config.serviceGeneration = 2;
      config.serviceAttemptId = 'generation-2';
      const second = await start();
      handles.push(second);
      await second.registerWorker(newSender.name, base);
      await second.registerWorker(receiver.name, base);
      await second.registerWorker(oldSender.name, base);
      const newSenderSha = await fixture.commitFile(newSender.name, 'new.txt', 'new sender work\n');
      await second.pollOnce();

      const newer = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
        service?: { generation: number; attemptId: string; instanceId?: string };
        pendingFanOut?: { workers?: Record<string, { receiverBases?: Record<string, string> }> };
      };
      expect(newer.service).toEqual({ generation: 2, attemptId: 'generation-2', instanceId: 'superseded-service' });
      expect(newer.pendingFanOut?.workers?.[newSender.name]?.receiverBases?.[receiver.name]).toBe(base);

      gate.release();
      await pendingPoll;
      pendingPoll = undefined;

      const saved = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
        service?: { generation: number; attemptId: string; instanceId?: string };
        pendingFanOut?: { workers?: Record<string, { receiverBases?: Record<string, string> }> };
      };
      expect(saved.service).toEqual({ generation: 2, attemptId: 'generation-2', instanceId: 'superseded-service' });
      expect(saved.pendingFanOut?.workers?.[newSender.name]?.receiverBases?.[receiver.name]).toBe(base);

      await second.drainAndStop({ handOff: true });

      writeFileSync(join(receiver.worktreePath, 'README.md'), 'resolved conflict\n');
      git(receiver.worktreePath, 'add', '--', 'README.md');
      git(receiver.worktreePath, '-c', 'core.editor=true', 'rebase', '--continue');
      expect(ancestryStatus(newSenderSha, receiver.branch)).toBe(1);

      config.serviceGeneration = 3;
      config.serviceAttemptId = 'generation-3';
      const third = await start();
      handles.push(third);
      await third.registerWorker(newSender.name);
      await third.registerWorker(receiver.name);
      await third.registerWorker(oldSender.name);
      await third.pollOnce();
      expect(ancestryStatus(newSenderSha, receiver.branch)).toBe(0);
    } finally {
      gate.release();
      await pendingPoll?.catch(() => undefined);
      for (const handle of handles) {
        await handle.drainAndStop({ handOff: true }).catch(() => undefined);
      }
    }
  });
});
