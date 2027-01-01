import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';

import { maybeNudgeLeader } from '../../hooks/team-leader-nudge-hook.js';

const guidanceInputs = vi.hoisted(() => [] as unknown[]);

vi.mock('../leader-nudge-guidance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leader-nudge-guidance.js')>();
  return {
    ...actual,
    deriveTeamLeaderGuidance: (input: Parameters<typeof actual.deriveTeamLeaderGuidance>[0]) => {
      guidanceInputs.push(input);
      return actual.deriveTeamLeaderGuidance(input);
    },
  };
});

function isolateFixtureRoot(root: string): () => void {
  const home = process.env.HOME;
  const userProfile = process.env.USERPROFILE;
  const stateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
  return () => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (userProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = userProfile;
    if (stateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = stateDir;
  };
}

describe('team leader nudge hook', () => {
  let cwd: string;
  let restoreFixtureEnv: (() => void) | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-team-leader-nudge-'));
    restoreFixtureEnv = isolateFixtureRoot(cwd);
    guidanceInputs.length = 0;
  });

  afterEach(async () => {
    const restore = restoreFixtureEnv;
    restoreFixtureEnv = undefined;
    try {
      restore?.();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  async function writeJson(relativePath: string, value: unknown): Promise<void> {
    const fullPath = join(cwd, relativePath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, JSON.stringify(value, null, 2), 'utf-8');
  }

  async function seedTeamState(options: {
    taskStatuses: string[];
    workerStates: Array<{ name: string; state: string; alive?: boolean; lastTurnAt?: string }>;
  }): Promise<void> {
    const teamRoot = '.omc/state/team/demo-team';
    await writeJson(`${teamRoot}/config.json`, {
      workers: options.workerStates.map((worker) => ({ name: worker.name })),
      leader_pane_id: '%1',
    });

    for (const worker of options.workerStates) {
      await writeJson(`${teamRoot}/workers/${worker.name}/status.json`, {
        state: worker.state,
        updated_at: new Date().toISOString(),
      });
      await writeJson(`${teamRoot}/workers/${worker.name}/heartbeat.json`, {
        alive: worker.alive ?? true,
        last_turn_at: worker.lastTurnAt ?? new Date().toISOString(),
      });
    }

    for (let index = 0; index < options.taskStatuses.length; index += 1) {
      await writeJson(`${teamRoot}/tasks/task-${index + 1}.json`, {
        status: options.taskStatuses[index],
      });
    }
  }

  it('nudges leader to reuse current team when workers are idle with active tasks', async () => {
    await seedTeamState({
      taskStatuses: ['pending', 'blocked'],
      workerStates: [
        { name: 'worker-1', state: 'idle' },
        { name: 'worker-2', state: 'done' },
      ],
    });

    const sent: string[] = [];
    const result = await maybeNudgeLeader({
      cwd,
      stateDir: join(cwd, '.omc', 'state'),
      teamName: 'demo-team',
      tmux: {
        async sendKeys(_target, text) {
          sent.push(text);
        },
      },
    });

    expect(result.nudged).toBe(true);
    expect(result.reason).toContain('all_alive_workers_idle');
    expect(sent[0]).toContain('reuse-current-team');

    const eventsRaw = await readFile(join(cwd, '.omc', 'state', 'team', 'demo-team', 'events.jsonl'), 'utf-8');
    expect(eventsRaw).toContain('"next_action":"reuse-current-team"');
  });

  it('nudges leader to shut down when all tasks are terminal', async () => {
    await seedTeamState({
      taskStatuses: ['completed', 'completed'],
      workerStates: [
        { name: 'worker-1', state: 'idle' },
      ],
    });

    const sent: string[] = [];
    const result = await maybeNudgeLeader({
      cwd,
      stateDir: join(cwd, '.omc', 'state'),
      teamName: 'demo-team',
      tmux: {
        async sendKeys(_target, text) {
          sent.push(text);
        },
      },
    });

    expect(result.nudged).toBe(true);
    expect(result.reason).toContain('all_tasks_terminal');
    expect(sent[0]).toContain('shutdown');
  });

  it('passes the real team name to the guidance so the wait hint names it', async () => {
    await seedTeamState({
      taskStatuses: ['pending'],
      workerStates: [{ name: 'worker-1', state: 'idle' }],
    });

    await maybeNudgeLeader({
      cwd,
      stateDir: join(cwd, '.omc', 'state'),
      teamName: 'demo-team',
      tmux: {
        async sendKeys() {},
      },
    });

    expect(guidanceInputs).toHaveLength(1);
    expect(guidanceInputs[0]).toMatchObject({
      wait: { teamName: 'demo-team', running: false },
    });
  });
});
