/**
 * Hook side of the skill curator: the lock guard of scripts/pre-tool-enforcer.mjs (sub-step d). Every hook run gets its
 * own temporary home and OMC_HOME.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync, execFileSync } from 'child_process';

import { setSkillFlag } from '../hooks/learner/curator.js';

const PRE_TOOL_SCRIPT = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION_START_SCRIPT = join(process.cwd(), 'scripts', 'session-start.mjs');

let tmp = '';
let homeDir = '';
let omcHome = '';
let projectDir = '';
let skillPath = '';

beforeAll(() => {
  // CI runs the functional suite without a full build; session-start loads the bundled bridge at runtime.
  execFileSync(process.execPath, [join(process.cwd(), 'scripts', 'build-skill-bridge.mjs')], { stdio: 'pipe' });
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
  rmSync(tmp, { recursive: true, force: true });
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

describe('skill curator lock guard through a copied compatibility entry', () => {
  function lockLearnedSkill(name: string): string {
    const source = join(homeDir, '.claude', 'skills', 'omc-learned', `${name}.md`);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, `---\nid: ${name}\nname: ${name}\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# ${name}\n`);
    const savedHome = process.env.OMC_HOME;
    process.env.OMC_HOME = omcHome;
    setSkillFlag(source, 'locked', true, Date.now());
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    return source;
  }

  it('denies Edit on the copied compat entry of a locked skill', () => {
    const source = lockLearnedSkill('locked-copy');
    const compat = join(homeDir, '.claude', 'skills', 'locked-copy', 'SKILL.md');
    mkdirSync(dirname(compat), { recursive: true });
    writeFileSync(compat, readFileSync(source, 'utf8'));

    const result = runPreTool('Edit', compat, { OMC_SKILL_CURATOR: '1' });

    expect(decisionOf(result)).toBe('deny');
    expect(result.stdout).toMatch(/omc skill-curator unlock/);
  });

  it('allows Edit on an independent skill that only shares the locked skill name', () => {
    lockLearnedSkill('same-name-only');
    const independent = join(homeDir, '.claude', 'skills', 'same-name-only', 'SKILL.md');
    mkdirSync(dirname(independent), { recursive: true });
    writeFileSync(independent, '---\nid: user\nname: user\ndescription: user skill\ntriggers: [x]\nsource: manual\n---\n\n# user\n');

    const result = runPreTool('Edit', independent, { OMC_SKILL_CURATOR: '1' });

    expect(decisionOf(result)).not.toBe('deny');
  });
});

describe('session start observation (review fix)', () => {
  it('records the observation run start on SessionStart when OMC_SKILL_CURATOR=1', () => {
    const sessionProject = join(tmp, 'session-project');
    mkdirSync(sessionProject, { recursive: true });
    writeFileSync(join(sessionProject, '.omc-workspace'), '{}');
    const statePath = join(omcHome, 'state', 'skill-curator', 'state.json');
    rmSync(statePath, { force: true });
    const startedAt = Date.now();

    const result = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
      cwd: sessionProject,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'ses-curator-start', cwd: sessionProject }),
      env: hookEnv({ OMC_SKILL_CURATOR: '1', OMC_NOTIFY: '0', OMC_HOOK_BACKGROUND_CHILD: '1', OMC_DISABLE_MULTIREPO: '1' }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });

    expect(result.status, result.stderr).toBe(0);
    const schedule = JSON.parse(readFileSync(statePath, 'utf8')) as { sessionStartAt: number; trackingStartedAt: number };
    expect(schedule.sessionStartAt).toBeGreaterThanOrEqual(startedAt);
    expect(schedule.trackingStartedAt).toBe(schedule.sessionStartAt);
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
