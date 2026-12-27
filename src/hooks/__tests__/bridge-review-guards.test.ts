import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractAskUserQuestionPrompts, processHook } from '../bridge.js';
import { getSessionStateDir } from '../../lib/worktree-paths.js';
import { completeBackgroundTask, getRunningTaskCount } from '../../hud/background-tasks.js';
import { readAutopilotState } from '../autopilot/index.js';

vi.mock('../../hud/background-tasks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hud/background-tasks.js')>();
  return {
    ...actual,
    getRunningTaskCount: vi.fn().mockReturnValue(0),
    completeBackgroundTask: vi.fn().mockReturnValue(true),
  };
});

vi.mock('../../config/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/loader.js')>();
  return {
    ...actual,
    loadConfig: vi.fn().mockReturnValue({
      permissions: { maxBackgroundTasks: 5 },
    }),
  };
});

const mockedCompleteBackgroundTask = vi.mocked(completeBackgroundTask);
const mockedGetRunningTaskCount = vi.mocked(getRunningTaskCount);

const LONG_TAIL = Array.from({ length: 55 }, (_, i) => `detail${i}`).join(' ');

describe('team-worker Bash guard cannot be bypassed by quoting or bare tmux', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-bash-'));
    process.env = { ...originalEnv, OMC_TEAM_WORKER: 'demo-team/worker-1' };
    delete process.env.OMX_TEAM_WORKER;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([
    '"tmux" split-window -h',
    'tmux',
    "t''mux split-window -h",
    'echo ok; tmux new-session -d',
    'omc "team" 3:executor "do work"',
    `bash -c "'omc' team 2:codex --task x"`,
    `sh -c '"tmux" kill-server'`,
    `echo "$(t''mux new)"`,
    `eval "'omc' team 3:executor"`,
    'env -u X "tmux" kill-server',
    'sudo -u root "tmux" kill-server',
    'timeout 5 "tmux" kill-server',
    'timeout -s KILL 5 "tmux" kill-server',
    'nice -n 5 "tmux" kill-server',
    'stdbuf -oL "tmux" kill-server',
    'env -u X omc "team" 3:executor "do work"',
    "$'tmux' kill-server",
    '$"tmux" kill-server',
    "t$'mux' kill-server",
    't\\\nmux kill-server',
    't""mux kill-server',
    '$(echo) "tmux" kill-server',
    'echo `"tmux" kill-server`',
    'X=1 "tmux" kill-server',
    "env -S 'tmux kill-server'",
    'flock /tmp/lock "tmux" kill-server',
    'xargs "tmux" kill-server <<< x',
    'find . -maxdepth 0 -exec "tmux" kill-server \\;',
    `watch -n 1 '"tmux" kill-server'`,
    `su root -c '"tmux" kill-server'`,
    'doas -u root "tmux" kill-server',
    'chroot / "tmux" kill-server',
    'busybox "tmux" kill-server',
    "echo '`' `\"tmux\" kill-server`",
    "echo $'`' `\"tmux\" kill-server`",
    '# `\necho `"tmux" kill-server`',
    'X=$("tmux" kill-server)',
    `watch '$(echo) "tmux"'`,
    `watch '"$(echo)"t""mux'`,
    'flock x tmux$(echo) kill-server',
    'flock x $(echo tmux) kill-server',
    'flock /tmp/lock -c "$(echo tmux) kill-server"',
    'flock -nc "tmux kill-server" /tmp/lock',
    'xargs tmux$(echo) kill-server',
    'watch "tmux$(echo) kill-server"',
    'tmux$x kill-server',
    // Blocked as their unquoted forms are: the raw tmux pattern reads the command text.
    'grep tmux README.md',
    'echo "tmux docs"',
  ])('blocks %s', async (command) => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Bash',
      toolInput: { command },
      directory: tempDir,
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-bash-blocked');
  });

  it.each([
    'echo tmux',
    'grep team plan.md',
    'env -u X echo tmux',
    'timeout 5 grep team plan.md',
    "omc team api claim-task --input '{}' --json",
    'sudo -u root cat README.md',
    'git commit -m "mention tmux"',
    'echo "about tmux"',
    `git commit -m '$(x) usage note'`,
    'commit=$(git rev-parse HEAD)',
    'X=$(date) echo hi',
    'X=`date` touch x',
    'A="$(date)" touch x',
    'echo $((1 + 2))',
    'echo ${x:-a b}',
    'echo $HOME',
    'git commit -m "$(cat msg)"',
    'git commit -m "built $(date)"',
    'flock /tmp/lock echo ok',
  ])('still allows %s', async (command) => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Bash',
      toolInput: { command },
      directory: tempDir,
    });

    expect(result.reason).not.toBe('team-worker-bash-blocked');
  });
});

describe('team-worker Bash guard reads nested words with a depth limit', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-depth-'));
    process.env = { ...originalEnv, OMC_TEAM_WORKER: 'demo-team/worker-1' };
    delete process.env.OMX_TEAM_WORKER;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  // Wraps `inner` in `levels` quoted `watch "..."` words, escaping the quotes and backslashes of each level.
  const nestWatch = (inner: string, levels: number): string => {
    let command = inner;
    for (let level = 0; level < levels; level++) {
      command = `watch "${command.replace(/["\\]/g, (char) => `\\${char}`)}"`;
    }
    return command;
  };

  it.each([
    [nestWatch('"tmux" kill-server', 2), true],
    [nestWatch('echo ok', 10), true],
    [nestWatch('echo ok', 2), false],
  ])('guards %s', async (command, blocked) => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Bash',
      toolInput: { command },
      directory: tempDir,
    });

    if (blocked) {
      expect(result.continue).toBe(false);
      expect(result.reason).toBe('team-worker-bash-blocked');
    } else {
      expect(result.reason).not.toBe('team-worker-bash-blocked');
    }
  });
});

describe('keyword detector honours OMX_TEAM_WORKER', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-keyword-'));
    execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
    process.env = { ...originalEnv };
    delete process.env.OMC_TEAM_WORKER;
    process.env.OMX_TEAM_WORKER = 'demo-team/worker-1';
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('does not activate ralph inside an OMX team worker', async () => {
    const result = await processHook('keyword-detector', {
      sessionId: 'omx-worker-session',
      prompt: `ralph fix the regression in src/hooks/bridge.ts ${LONG_TAIL}`,
      directory: tempDir,
    });

    expect(result.continue).toBe(true);
    expect(result.message).toBeUndefined();
  });
});

describe('explicit workflow slash prompts seed state only when the mode survives the gates', () => {
  const originalEnv = process.env;
  let tempDir: string;

  const readSlot = (sessionId: string): Record<string, unknown> => {
    const slotPath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'skill-active-state.json');
    if (!existsSync(slotPath)) return {};
    const slot = JSON.parse(readFileSync(slotPath, 'utf-8')) as { active_skills?: Record<string, unknown> };
    return slot.active_skills ?? {};
  };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-slash-'));
    execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
    process.env = { ...originalEnv, OMC_SLASH_SEED_AFTER_FILTERS: '1' };
    delete process.env.OMC_TEAM_WORKER;
    delete process.env.OMX_TEAM_WORKER;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps autopilot armed for an explicit slash on a substantial anchored prompt', async () => {
    const sessionId = 'slash-control-session';
    await processHook('keyword-detector', {
      sessionId,
      prompt: `/autopilot implement the retry logic in src/hooks/bridge.ts ${LONG_TAIL}`,
      directory: tempDir,
    });

    expect(readSlot(sessionId).autopilot).toBeDefined();
  });

  it('does not arm autopilot for an explicit slash suppressed as a small task', async () => {
    const sessionId = 'slash-small-session';
    await processHook('keyword-detector', {
      sessionId,
      prompt: '/autopilot fix src/app.ts',
      directory: tempDir,
    });

    expect(readSlot(sessionId).autopilot).toBeUndefined();
    expect((await readAutopilotState(tempDir, sessionId))?.active).not.toBe(true);
  });

  it('does not arm autopilot for an explicit slash redirected by the ralplan gate', async () => {
    const sessionId = 'slash-gate-session';
    await processHook('keyword-detector', {
      sessionId,
      prompt: '/autopilot build a dashboard',
      directory: tempDir,
    });

    expect(readSlot(sessionId).autopilot).toBeUndefined();
    expect((await readAutopilotState(tempDir, sessionId))?.active).not.toBe(true);
  });

  it('does not arm ralph for an explicit slash redirected by the ralplan gate', async () => {
    const sessionId = 'slash-ralph-gate-session';
    await processHook('keyword-detector', {
      sessionId,
      prompt: '/ralph build a dashboard',
      directory: tempDir,
    });

    expect(readSlot(sessionId).ralph).toBeUndefined();
  });
});

describe('explicit workflow slash prompts seed before the gates by default', () => {
  const originalEnv = process.env;
  let tempDir: string;

  const readSlot = (sessionId: string): Record<string, unknown> => {
    const slotPath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'skill-active-state.json');
    if (!existsSync(slotPath)) return {};
    const slot = JSON.parse(readFileSync(slotPath, 'utf-8')) as { active_skills?: Record<string, unknown> };
    return slot.active_skills ?? {};
  };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-slash-default-'));
    execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
    process.env = { ...originalEnv };
    delete process.env.OMC_TEAM_WORKER;
    delete process.env.OMX_TEAM_WORKER;
    delete process.env.OMC_SLASH_SEED_AFTER_FILTERS;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('arms autopilot for an explicit slash that the task-size filter suppresses', async () => {
    const sessionId = 'slash-default-small-session';
    await processHook('keyword-detector', {
      sessionId,
      prompt: '/autopilot fix src/app.ts',
      directory: tempDir,
    });

    expect(readSlot(sessionId).autopilot).toBeDefined();
  });

  it('arms autopilot for an explicit slash that the ralplan gate redirects', async () => {
    const sessionId = 'slash-default-gate-session';
    await processHook('keyword-detector', {
      sessionId,
      prompt: '/autopilot build a dashboard',
      directory: tempDir,
    });

    expect(readSlot(sessionId).autopilot).toBeDefined();
  });

  it('keeps the default when OMC_SLASH_SEED_AFTER_FILTERS is set to a value other than 1', async () => {
    process.env.OMC_SLASH_SEED_AFTER_FILTERS = '0';
    const sessionId = 'slash-default-off-value-session';
    await processHook('keyword-detector', {
      sessionId,
      prompt: '/autopilot fix src/app.ts',
      directory: tempDir,
    });

    expect(readSlot(sessionId).autopilot).toBeDefined();
  });
});

describe('mission cleanup removes only the session own missions', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-mission-'));
    execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
    process.env = { ...originalEnv, OMC_TEST_BOOT_ID: 'new-boot', OMC_NOTIFY: '0' };
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('does not delete missions of another session whose id ends with the abandoned id', async () => {
    const stateRoot = join(tempDir, '.omc', 'state');
    const abandonedDir = getSessionStateDir('1', tempDir);
    mkdirSync(abandonedDir, { recursive: true });
    writeFileSync(
      join(abandonedDir, 'session-started.json'),
      JSON.stringify({ session_id: '1', boot_id: 'old-boot' }),
    );
    const missionPath = join(stateRoot, 'mission-state.json');
    writeFileSync(
      missionPath,
      JSON.stringify({
        missions: [
          { id: 'session:1', source: 'session' },
          { id: 'session:team-1', source: 'session' },
          { id: 'session:other', source: 'session' },
        ],
      }),
    );

    await processHook('session-start', { sessionId: 'current-session', directory: tempDir });

    const missions = (JSON.parse(readFileSync(missionPath, 'utf-8')) as { missions: Array<{ id: string }> }).missions;
    expect(missions.map((mission) => mission.id)).toEqual(['session:team-1', 'session:other']);
  });

  it('keeps a legacy bare mission id that ends with the abandoned session id, as session-end does', async () => {
    const stateRoot = join(tempDir, '.omc', 'state');
    const abandonedDir = getSessionStateDir('1', tempDir);
    mkdirSync(abandonedDir, { recursive: true });
    writeFileSync(
      join(abandonedDir, 'session-started.json'),
      JSON.stringify({ session_id: '1', boot_id: 'old-boot' }),
    );
    const missionPath = join(stateRoot, 'mission-state.json');
    writeFileSync(
      missionPath,
      JSON.stringify({
        missions: [
          { id: 'ralph-1', source: 'session' },
          { id: 'session:1', source: 'session' },
        ],
      }),
    );

    await processHook('session-start', { sessionId: 'current-session', directory: tempDir });

    const missions = (JSON.parse(readFileSync(missionPath, 'utf-8')) as { missions: Array<{ id: string }> }).missions;
    expect(missions.map((mission) => mission.id)).toEqual(['ralph-1']);
  });
});

describe('Agent tool calls get the same delegation guards as Task', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-agent-'));
    process.env = { ...originalEnv };
    delete process.env.OMC_TEAM_WORKER;
    delete process.env.OMX_TEAM_WORKER;
    vi.clearAllMocks();
  });

  afterEach(() => {
    mockedGetRunningTaskCount.mockReturnValue(0);
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(['Task', 'Agent'])('blocks a %s spawn inside a team worker', async (toolName) => {
    process.env.OMC_TEAM_WORKER = 'demo-team/worker-1';

    const result = await processHook('pre-tool-use', {
      toolName,
      toolInput: { description: 'spawn helper', prompt: 'do work' },
      directory: tempDir,
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-task-blocked');
  });

  it.each(['Task', 'Agent'])('blocks a background %s at the task limit', async (toolName) => {
    mockedGetRunningTaskCount.mockReturnValue(5);

    const result = await processHook('pre-tool-use', {
      toolName,
      toolInput: { description: 'bg work', prompt: 'do work', run_in_background: true },
      sessionId: 'agent-limit-session',
      directory: tempDir,
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toContain('Background process limit reached (5/5)');
    expect(mockedGetRunningTaskCount).toHaveBeenCalledWith(expect.any(String), 'agent-limit-session');
  });
});

describe('TaskOutput completes a background task only on a terminal status', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-taskoutput-'));
    process.env = { ...originalEnv };
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(['running', 'pending'])('does not complete a live task at <status>%s</status>', async (status) => {
    await processHook('post-tool-use', {
      sessionId: 'taskoutput-session',
      toolName: 'TaskOutput',
      toolOutput: ['<task_id>a8de3dd</task_id>', `<status>${status}</status>`].join('\n'),
      directory: tempDir,
    });

    expect(mockedCompleteBackgroundTask).not.toHaveBeenCalled();
  });

  it('still completes the task at <status>completed</status>', async () => {
    await processHook('post-tool-use', {
      sessionId: 'taskoutput-session',
      toolName: 'TaskOutput',
      toolOutput: ['<task_id>a8de3dd</task_id>', '<status>completed</status>'].join('\n'),
      directory: tempDir,
    });

    expect(mockedCompleteBackgroundTask).toHaveBeenCalledWith(
      'a8de3dd',
      expect.any(String),
      false,
      'taskoutput-session',
    );
  });
});

describe('SessionStart budget keeps the closing untrusted-content delimiter', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-budget-'));
    execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
    process.env = { ...originalEnv, OMC_NOTIFY: '0' };
    delete process.env.OMX_TEAM_WORKER;
    delete process.env.OMC_TEAM_WORKER;
    delete process.env.OMC_SESSION_START_CONTEXT_BUDGET;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps the untrusted AGENTS.md closer and the session-restore tag when the budget cuts it', async () => {
    process.env.OMC_SESSION_START_CONTEXT_BUDGET = '3000';
    writeFileSync(join(tempDir, 'AGENTS.md'), `# Project\n${'a'.repeat(8000)}\n`);

    const result = await processHook('session-start', {
      sessionId: 'budget-session',
      directory: tempDir,
    });

    const message = result.message ?? '';
    expect(message.length).toBeLessThanOrEqual(3000);
    expect(message).toContain('truncated to preserve SessionStart context budget');
    expect(message).toContain('[ROOT AGENTS.md LOADED]');
    expect(message).toContain('--- END UNTRUSTED FILE CONTENT ---');
    expect(message).toContain('</session-restore>');
  });
});

describe('AskUserQuestion tolerates null question and option entries', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-askuser-'));
    // A git root keeps worktree resolution quiet, so the console.error spy only sees hook failures.
    execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
    process.env = { ...originalEnv, OMC_NOTIFY: '0' };
    delete process.env.OMX_TEAM_WORKER;
    delete process.env.OMC_TEAM_WORKER;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('skips a null question entry', () => {
    expect(extractAskUserQuestionPrompts({ questions: [null] })).toEqual([]);
  });

  it('skips a null option entry', () => {
    const prompts = extractAskUserQuestionPrompts({
      questions: [{ question: 'Pick one', options: [null, { label: 'A' }] }],
    });
    expect(prompts[0]?.options).toEqual([{ label: 'A' }]);
  });

  it('does not throw inside a pre-tool AskUserQuestion with a null question', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await processHook('pre-tool-use', {
        toolName: 'AskUserQuestion',
        toolInput: { questions: [null] },
        sessionId: 'askuser-session',
        directory: tempDir,
      });

      expect(result.continue).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('Skill calls from other plugin namespaces leave OMC mode state alone', () => {
  const originalEnv = process.env;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bridge-review-skill-ns-'));
    execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
    process.env = { ...originalEnv };
    delete process.env.OMC_TEAM_WORKER;
    delete process.env.OMX_TEAM_WORKER;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  const readActiveSkills = (sessionId: string): Record<string, unknown> => {
    const slotPath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'skill-active-state.json');
    if (!existsSync(slotPath)) return {};
    const slot = JSON.parse(readFileSync(slotPath, 'utf-8')) as { active_skills?: Record<string, unknown> };
    return slot.active_skills ?? {};
  };

  it('does not seed the autopilot workflow slot for my-plugin:autopilot', async () => {
    const sessionId = 'foreign-slot-session';
    await processHook('pre-tool-use', {
      toolName: 'Skill',
      toolInput: { skill: 'my-plugin:autopilot' },
      sessionId,
      directory: tempDir,
    });

    expect(readActiveSkills(sessionId).autopilot).toBeUndefined();
  });

  it('still seeds the autopilot workflow slot for oh-my-claudecode:autopilot', async () => {
    const sessionId = 'omc-slot-control-session';
    await processHook('pre-tool-use', {
      toolName: 'Skill',
      toolInput: { skill: 'oh-my-claudecode:autopilot' },
      sessionId,
      directory: tempDir,
    });

    expect(readActiveSkills(sessionId).autopilot).toBeDefined();
  });

  it('does not start a ralph loop for my-plugin:ralph', async () => {
    const sessionId = 'foreign-ralph-session';
    await processHook('post-tool-use', {
      toolName: 'Skill',
      toolInput: { skill: 'my-plugin:ralph' },
      sessionId,
      directory: tempDir,
    });

    expect(existsSync(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
  });

  it('starts a ralph loop for oh-my-claudecode:ralph', async () => {
    const sessionId = 'omc-ralph-control-session';
    await processHook('post-tool-use', {
      toolName: 'Skill',
      toolInput: { skill: 'oh-my-claudecode:ralph' },
      sessionId,
      directory: tempDir,
    });

    expect(existsSync(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });
});
