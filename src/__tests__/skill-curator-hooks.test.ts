/**
 * Hook side of the skill curator: the lock guard of scripts/pre-tool-enforcer.mjs (sub-step d) and the switch that keeps
 * the session-start trigger silent (sub-step e). Every hook run gets its own temporary home and OMC_HOME.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

import { setSkillFlag } from '../hooks/learner/curator.js';
// The gate is plain .mjs with no declaration file, so it is loaded through a URL the type checker cannot resolve.
const SKILL_CURATOR_SPAWN_URL = pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'skill-curator-spawn.mjs')).href;
type SpawnGate = (env: Record<string, string | undefined>, source: string | undefined) => boolean;
async function gateFor(): Promise<SpawnGate> {
  const mod = (await import(/* @vite-ignore */ SKILL_CURATOR_SPAWN_URL)) as { shouldSpawnSkillCuratorChild: SpawnGate };
  return mod.shouldSpawnSkillCuratorChild;
}

const LOCK_GUARD_URL = pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'skill-curator-lock.mjs')).href;
type LockGuard = (
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv,
) => string | null;

const PRE_TOOL_SCRIPT = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION_START_SCRIPT = join(process.cwd(), 'scripts', 'session-start.mjs');
const SKILL_CURATOR_CHILD_FLAG = '--run-skill-curator';
const DIST_CURATOR_SCAN = join(process.cwd(), 'dist', 'hooks', 'learner', 'curator-scan.js');

let tmp = '';
let homeDir = '';
let omcHome = '';
let projectDir = '';
let skillPath = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'skill-curator-hooks-'));
  homeDir = join(tmp, 'home');
  omcHome = join(tmp, 'omc-home');
  projectDir = join(tmp, 'project');
  skillPath = join(omcHome, 'skills', 'locked.md');
  for (const dir of [join(homeDir, '.claude'), join(projectDir, '.omc'), join(omcHome, 'skills')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(skillPath, '---\nid: locked\nname: locked\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# locked\n');
  const savedHome = process.env.OMC_HOME;
  process.env.OMC_HOME = omcHome;
  setSkillFlag(skillPath, 'locked', true, Date.now());
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
});

afterAll(() => {
  // Detached children of the switch-on runs may still hold files under tmp; retry instead of failing the suite.
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function hookEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_HOME: omcHome,
    OMC_STATE_DIR: join(tmp, 'state'),
    OMC_JEV_LOG_DIR: join(tmp, 'logs'),
    OMC_JEV_QUIET: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runPreTool(toolName: string, filePath: string, extra: Record<string, string | undefined> = {}) {
  const input = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: { file_path: filePath, old_string: 'a', new_string: 'b' },
    session_id: 'ses-skill-curator',
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd: projectDir,
  });
  return spawnSync(process.execPath, [PRE_TOOL_SCRIPT], {
    input,
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function lockSkill(path: string): void {
  const savedHome = process.env.OMC_HOME;
  process.env.OMC_HOME = omcHome;
  setSkillFlag(path, 'locked', true, Date.now());
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
}

function decisionOf(result: ReturnType<typeof runPreTool>): string | undefined {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return undefined;
  // The hook prints one JSON object, possibly pretty-printed over several lines.
  let parsed: { hookSpecificOutput?: { permissionDecision?: string } } | null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
  return parsed?.hookSpecificOutput?.permissionDecision;
}

describe('skill curator lock guard (sub-step d)', () => {
  it('denies Edit on a locked learned skill when OMC_SKILL_CURATOR=1', () => {
    const result = runPreTool('Edit', skillPath, { OMC_SKILL_CURATOR: '1' });

    expect(decisionOf(result)).toBe('deny');
    expect(result.stdout).toMatch(/omc skill-curator unlock/);
  });

  it('denies Write and MultiEdit on the same locked path', () => {
    expect(decisionOf(runPreTool('Write', skillPath, { OMC_SKILL_CURATOR: '1' }))).toBe('deny');
    expect(decisionOf(runPreTool('MultiEdit', skillPath, { OMC_SKILL_CURATOR: '1' }))).toBe('deny');
  });

  it('does not deny the same file without a lock', () => {
    const unlockedPath = join(omcHome, 'skills', 'free.md');
    writeFileSync(unlockedPath, '# free\n');

    expect(decisionOf(runPreTool('Edit', unlockedPath, { OMC_SKILL_CURATOR: '1' }))).not.toBe('deny');
  });

  it('does not deny the locked file when OMC_SKILL_CURATOR is off', () => {
    expect(decisionOf(runPreTool('Edit', skillPath, { OMC_SKILL_CURATOR: undefined }))).not.toBe('deny');
  });

  it('denies edits to a copy-style compatibility entry of a locked skill', () => {
    const source = join(homeDir, '.claude', 'skills', 'omc-learned', 'copy-locked.md');
    const body = '---\nid: copy-locked\nname: copy-locked\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# copy\n';
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, body);
    const savedHome = process.env.OMC_HOME;
    process.env.OMC_HOME = omcHome;
    setSkillFlag(source, 'locked', true, Date.now());
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    const compat = join(homeDir, '.claude', 'skills', 'copy-locked', 'SKILL.md');
    mkdirSync(dirname(compat), { recursive: true });
    writeFileSync(compat, body);

    expect(decisionOf(runPreTool('Write', compat, { OMC_SKILL_CURATOR: '1' }))).toBe('deny');
  });

  it('does not deny an unrelated user skill that shares a locked project skill name', () => {
    const projectSkill = join(projectDir, '.omc', 'skills', 'alpha.md');
    mkdirSync(dirname(projectSkill), { recursive: true });
    writeFileSync(projectSkill, '# project alpha\n');
    const savedHome = process.env.OMC_HOME;
    process.env.OMC_HOME = omcHome;
    setSkillFlag(projectSkill, 'locked', true, Date.now());
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    const unrelated = join(homeDir, '.claude', 'skills', 'alpha', 'SKILL.md');
    mkdirSync(dirname(unrelated), { recursive: true });
    writeFileSync(unrelated, '# unrelated user alpha\n');

    expect(decisionOf(runPreTool('Write', unrelated, { OMC_SKILL_CURATOR: '1' }))).not.toBe('deny');
  });
});

describe('skill curator lock guard through a symlink', () => {
  it.skipIf(process.platform === 'win32')('denies Edit through a symlink that points at a locked skill', () => {
    // The learner exposes each learned skill to Claude Code as ~/.claude/skills/<name>/SKILL.md, a link to the file.
    const alias = join(homeDir, '.claude', 'skills', 'locked', 'SKILL.md');
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(skillPath, alias);

    const result = runPreTool('Edit', alias, { OMC_SKILL_CURATOR: '1' });

    expect(decisionOf(result)).toBe('deny');
    expect(result.stdout).toMatch(/omc skill-curator unlock/);
  });
});

describe('skill curator lock guard on a copied compatibility entry', () => {
  it('denies Edit on the file-copy fallback of a locked learned skill', () => {
    // Without symlink permission the learner copies the skill to ~/.claude/skills/<name>/SKILL.md instead of linking
    // it. The copy has its own real path, so the lock must match it by the compat path.
    const learnedDir = join(homeDir, '.claude', 'skills', 'omc-learned');
    const learned = join(learnedDir, 'copied.md');
    const body = '---\nid: copied\nname: copied\ndescription: d\ntriggers: [copied]\nsource: extracted\n---\n\n# copied\n';
    mkdirSync(learnedDir, { recursive: true });
    writeFileSync(learned, body);
    const compat = join(homeDir, '.claude', 'skills', 'copied', 'SKILL.md');
    mkdirSync(dirname(compat), { recursive: true });
    writeFileSync(compat, body);
    lockSkill(learned);

    const result = runPreTool('Edit', compat, { OMC_SKILL_CURATOR: '1' });

    expect(decisionOf(result)).toBe('deny');
    expect(result.stdout).toMatch(/omc skill-curator unlock/);
  });

  it('leaves an independent native skill with the same name editable', () => {
    // ensureClaudeCodeUserSkillCompat refuses to replace a native skill directory, so a different file at the compat
    // path is not the learned skill's copy and its lock must not reach it.
    const learnedDir = join(homeDir, '.claude', 'skills', 'omc-learned');
    const learned = join(learnedDir, 'native.md');
    mkdirSync(learnedDir, { recursive: true });
    writeFileSync(learned, '---\nid: native\nname: native\nsource: extracted\n---\n\n# learned\n');
    const native = join(homeDir, '.claude', 'skills', 'native', 'SKILL.md');
    mkdirSync(dirname(native), { recursive: true });
    writeFileSync(native, '# a different native skill\n');
    lockSkill(learned);

    const result = runPreTool('Edit', native, { OMC_SKILL_CURATOR: '1' });

    expect(decisionOf(result)).not.toBe('deny');
  });
});

describe('skill curator lock guard with unreadable usage state', () => {
  it('denies edits to learned skills when usage.json does not parse', () => {
    const corruptHome = join(tmp, 'omc-home-corrupt');
    const usageFile = join(corruptHome, 'state', 'skill-curator', 'usage.json');
    mkdirSync(dirname(usageFile), { recursive: true });
    writeFileSync(usageFile, '{ not json');
    const learned = join(homeDir, '.claude', 'skills', 'omc-learned', 'corrupt-state.md');
    mkdirSync(dirname(learned), { recursive: true });
    writeFileSync(learned, '# learned\n');
    const free = join(projectDir, 'unrelated.md');
    writeFileSync(free, '# unrelated\n');
    const native = join(homeDir, '.claude', 'skills', 'corrupt-state', 'SKILL.md');
    mkdirSync(dirname(native), { recursive: true });
    writeFileSync(native, '# a different native skill\n');

    const denied = runPreTool('Edit', learned, { OMC_SKILL_CURATOR: '1', OMC_HOME: corruptHome });
    const allowed = runPreTool('Edit', free, { OMC_SKILL_CURATOR: '1', OMC_HOME: corruptHome });
    const nativeAllowed = runPreTool('Edit', native, { OMC_SKILL_CURATOR: '1', OMC_HOME: corruptHome });

    expect(decisionOf(denied)).toBe('deny');
    expect(denied.stdout).toMatch(/usage file cannot be read/);
    expect(decisionOf(allowed)).not.toBe('deny');
    expect(decisionOf(nativeAllowed)).not.toBe('deny');
  });
});

describe('skill curator lock guard on Windows home resolution', () => {
  it('reads the lock state from HOME when USERPROFILE and OMC_HOME are unset', async () => {
    const home = join(tmp, 'win-home');
    const claudeDir = join(home, '.claude');
    const learned = join(claudeDir, 'skills', 'omc-learned', 'win.md');
    mkdirSync(dirname(learned), { recursive: true });
    writeFileSync(learned, '# learned\n');
    const usageFile = join(home, '.omc', 'state', 'skill-curator', 'usage.json');
    mkdirSync(dirname(usageFile), { recursive: true });
    writeFileSync(usageFile, JSON.stringify({ [learned]: { locked: true } }));

    const env: NodeJS.ProcessEnv = { ...hookEnv(), HOME: home, CLAUDE_CONFIG_DIR: claudeDir, OMC_SKILL_CURATOR: '1' };
    delete env.USERPROFILE;
    delete env.OMC_HOME;
    delete env.XDG_STATE_HOME;
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const mod = (await import(/* @vite-ignore */ LOCK_GUARD_URL)) as { skillCuratorLockDeny: LockGuard };

      expect(mod.skillCuratorLockDeny('Edit', { file_path: learned }, home, env)).toMatch(/locked learned skill/);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    }
  });
});

describe('multi-repo path gate (scripts/lib/skill-curator-lock.mjs)', () => {
  it('reports no raw .omc construction in the lock guard', () => {
    const gate = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'ci', 'check-multirepo-paths.mjs')], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });

    // The gate reports its verdict only after it scanned the tree; a crash would otherwise pass this check vacuously.
    expect(`${gate.stdout}${gate.stderr}`).toMatch(/multirepo-paths gate: (OK|FAIL)/);
    expect(gate.stderr).not.toMatch(/skill-curator-lock\.mjs/);
  });
});

describe('skill curator session-start trigger (sub-step e)', () => {
  it('writes no curator state when OMC_SKILL_CURATOR is off', () => {
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'ses-off', cwd: tmp });
    const result = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
      input: payload,
      env: hookEnv({ OMC_SKILL_CURATOR: undefined }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(omcHome, 'state', 'skill-curator', 'state.json'))).toBe(false);
  });
});

describe('skill curator session-start trigger with the switch on', () => {
  // The detached child loads dist/hooks/learner/curator-scan.js. A fresh checkout has no dist/, so it is built here.
  beforeAll(() => {
    if (existsSync(DIST_CURATOR_SCAN)) return;
    const build = spawnSync(process.execPath, [join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 600000,
      windowsHide: true,
    });
    expect(build.status, `${build.stdout}${build.stderr}`).toBe(0);
    expect(existsSync(DIST_CURATOR_SCAN)).toBe(true);
  }, 600000);

  it('the detached child records the start of an observation run', () => {
    const home = join(tmp, 'omc-home-child-on');
    const before = Date.now();
    const result = spawnSync(process.execPath, [SESSION_START_SCRIPT, SKILL_CURATOR_CHILD_FLAG], {
      env: hookEnv({ OMC_SKILL_CURATOR: '1', OMC_HOME: home, OMC_SKILL_CURATOR_SESSION_ID: 'ses-child' }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });

    expect(result.status, result.stderr).toBe(0);
    const stateFile = join(home, 'state', 'skill-curator', 'state.json');
    expect(existsSync(stateFile), 'the child wrote no curator state').toBe(true);
    const schedule = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(schedule.trackingStartedAt).toBeGreaterThanOrEqual(before);
    expect(schedule.trackingStartedAt).toBeLessThanOrEqual(Date.now());
    expect(schedule.sessionStartAt).toBe(schedule.trackingStartedAt);
    const sessions = JSON.parse(readFileSync(join(home, 'state', 'skill-curator', 'sessions.json'), 'utf8'));
    expect(sessions.active['ses-child']).toBeGreaterThanOrEqual(before);
  }, 60000);

  it('the detached child registers using the session-start event time', () => {
    const home = join(tmp, 'omc-home-child-started-at');
    const startedAt = Date.now() - 5000;
    const result = spawnSync(process.execPath, [SESSION_START_SCRIPT, SKILL_CURATOR_CHILD_FLAG], {
      env: hookEnv({
        OMC_SKILL_CURATOR: '1',
        OMC_HOME: home,
        OMC_SKILL_CURATOR_SESSION_ID: 'ses-event-time',
        OMC_SKILL_CURATOR_STARTED_AT: String(startedAt),
      }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });

    expect(result.status, result.stderr).toBe(0);
    const sessions = JSON.parse(readFileSync(join(home, 'state', 'skill-curator', 'sessions.json'), 'utf8'));
    expect(sessions.active['ses-event-time']).toBe(startedAt);
  }, 60000);

  it('the detached child writes nothing when the switch is off', () => {
    const home = join(tmp, 'omc-home-child-off');
    const result = spawnSync(process.execPath, [SESSION_START_SCRIPT, SKILL_CURATOR_CHILD_FLAG], {
      env: hookEnv({ OMC_SKILL_CURATOR: undefined, OMC_HOME: home }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(home, 'state', 'skill-curator', 'state.json'))).toBe(false);
  }, 60000);

  // A SessionStart payload reaches the child through runSkillCuratorInBackground(). The child is detached, so the test
  // polls for its state file within a bounded wait.
  async function sessionStartWithSwitchOn(cwd: string, home: string, source = 'startup', sessionId = 'ses-on'): Promise<boolean> {
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: sessionId, cwd });
    const result = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
      input: payload,
      env: hookEnv({ OMC_SKILL_CURATOR: '1', OMC_HOME: home }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    expect(result.status, result.stderr).toBe(0);
    const sessionsFile = join(home, 'state', 'skill-curator', 'sessions.json');
    const deadline = Date.now() + 30000;
    while (!existsSync(sessionsFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!existsSync(sessionsFile)) return false;
    const sessions = JSON.parse(readFileSync(sessionsFile, 'utf8')) as { active?: Record<string, unknown> };
    return typeof sessions.active?.[sessionId] === 'number';
  }

  it('a SessionStart outside a workspace starts the curator child', async () => {
    // No .git or .omc-workspace marker: the no-workspace branch of main() runs runSkillCuratorInBackground().
    const cwd = join(tmp, 'no-workspace');
    mkdirSync(cwd, { recursive: true });

    expect(await sessionStartWithSwitchOn(cwd, join(tmp, 'omc-home-start-nows'))).toBe(true);
  }, 60000);

  it('a SessionStart inside a workspace starts the curator child', async () => {
    // A .git marker is the workspace anchor validateCwd accepts (see session-start-cache-cleanup.test.ts).
    const cwd = join(tmp, 'workspace');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(join(cwd, '.omc', 'state'), { recursive: true });

    expect(await sessionStartWithSwitchOn(cwd, join(tmp, 'omc-home-start-ws'))).toBe(true);
  }, 60000);

  it('a clear session start registers the new session without running a pass', async () => {
    const home = join(tmp, 'omc-home-clear');
    const cwd = join(tmp, 'clear-cwd');
    mkdirSync(cwd, { recursive: true });

    expect(await sessionStartWithSwitchOn(cwd, home, 'clear', 'dst-2')).toBe(true);
    expect(existsSync(join(home, 'state', 'skill-curator', 'state.json'))).toBe(false);
  }, 60000);

  it('a compact session start, which continues a live session, starts no curator child', async () => {
    const home = join(tmp, 'omc-home-compact');
    const cwd = join(tmp, 'compact-cwd');
    mkdirSync(cwd, { recursive: true });
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', session_id: 'ses-compact', cwd });
    const result = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
      input: payload,
      env: hookEnv({ OMC_SKILL_CURATOR: '1', OMC_HOME: home }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });

    expect(result.status, result.stderr).toBe(0);
    // A child that was started writes its files within a few seconds; wait past that before asserting.
    await new Promise((resolve) => setTimeout(resolve, 8000));
    expect(existsSync(join(home, 'state', 'skill-curator', 'sessions.json'))).toBe(false);
    expect(existsSync(join(home, 'state', 'skill-curator', 'state.json'))).toBe(false);
  }, 60000);
});

describe('skill curator child gate (scripts/lib/skill-curator-spawn.mjs)', () => {
  async function registerGateFor(): Promise<SpawnGate> {
    const mod = (await import(/* @vite-ignore */ SKILL_CURATOR_SPAWN_URL)) as { shouldRegisterSkillCuratorSession: SpawnGate };
    return mod.shouldRegisterSkillCuratorSession;
  }

  it('spawns the child only for a new session with the switch on and outside a background child', async () => {
    const shouldSpawn = await gateFor();
    expect(shouldSpawn({ OMC_SKILL_CURATOR: '1' }, 'startup')).toBe(true);
    expect(shouldSpawn({ OMC_SKILL_CURATOR: '1' }, 'resume')).toBe(true);
    expect(shouldSpawn({ OMC_SKILL_CURATOR: '1' }, 'compact')).toBe(false);
    expect(shouldSpawn({ OMC_SKILL_CURATOR: '1' }, 'clear')).toBe(false);
    expect(shouldSpawn({ OMC_SKILL_CURATOR: '1', OMC_HOOK_BACKGROUND_CHILD: '1' }, 'startup')).toBe(false);
  });

  it('registers clear sessions without allowing a curation pass', async () => {
    const shouldRegister = await registerGateFor();
    expect(shouldRegister({ OMC_SKILL_CURATOR: '1' }, 'clear')).toBe(true);
    expect(shouldRegister({ OMC_SKILL_CURATOR: '1' }, 'startup')).toBe(false);
    expect(shouldRegister({ OMC_SKILL_CURATOR: '1' }, 'compact')).toBe(false);
    expect(shouldRegister({ OMC_SKILL_CURATOR: '1', OMC_HOOK_BACKGROUND_CHILD: '1' }, 'clear')).toBe(false);
    expect(shouldRegister({}, 'clear')).toBe(false);
  });

  it('spawns nothing while the switch is off', async () => {
    const shouldSpawn = await gateFor();
    expect(shouldSpawn({}, 'startup')).toBe(false);
    expect(shouldSpawn({ OMC_SKILL_CURATOR: '0' }, 'startup')).toBe(false);
  });
});
