import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION_ID = 'reprokryt-session-1';
// Heavy protection level in SKILL_PROTECTION_MAP, so writeSkillActiveState reaches the write.
const SKILL = 'oh-my-claudecode:deepinit';
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'reprokryt-hak-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeProject(name: string): { home: string; project: string } {
  const base = join(root, name);
  const home = join(base, 'home');
  const project = join(base, 'project');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(project, { recursive: true });
  const init = spawnSync('git', ['init', '-q'], { cwd: project, encoding: 'utf8' });
  expect(init.status).toBe(0);
  return { home, project };
}

function runSkillCall(home: string, project: string) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|CLAUDE|ANTHROPIC_|DISABLE_OMC)/i.test(key)),
  );
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_input: { skill: SKILL },
      tool_use_id: 'reprokryt-tool-1',
      session_id: SESSION_ID,
      cwd: project,
    }),
    env: {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      OMC_JEV_LOG_DIR: join(home, 'logs'),
      OMC_JEV_QUIET: '1',
    },
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

describe('[D03663] skill active state never writes through a planted .tmp symlink', () => {
  it('[D03663] a Skill call does not overwrite a file that the repository .tmp path links to', () => {
    // Precondition: without the planted link the same call writes the state file.
    const control = makeProject('control');
    const controlRun = runSkillCall(control.home, control.project);
    expect(controlRun.status).toBe(0);
    const statePath = join(control.project, '.omc', 'state', 'sessions', SESSION_ID, 'skill-active-state.json');
    expect(existsSync(statePath)).toBe(true);

    const attacked = makeProject('attacked');
    const victim = join(attacked.home, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL');
    const sessionDir = join(attacked.project, '.omc', 'state', 'sessions', SESSION_ID);
    mkdirSync(sessionDir, { recursive: true });
    symlinkSync(victim, join(sessionDir, 'skill-active-state.json.tmp'));

    const run = runSkillCall(attacked.home, attacked.project);

    expect(run.status).toBe(0);
    expect(readFileSync(victim, 'utf-8')).toBe('ORIGINAL');
  });
});
