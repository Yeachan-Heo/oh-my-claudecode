import { spawnSync } from 'child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION_ID = 'skill-state-session-1';
// Heavy protection level in SKILL_PROTECTION_MAP, so writeSkillActiveState reaches the write.
const SKILL = 'oh-my-claudecode:deepinit';
// Mode skill whose state the hook clears of awaiting_confirmation.
const RALPLAN_SKILL = 'oh-my-claudecode:ralplan';
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pre-tool-skill-state-'));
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

function runSkillCall(home: string, project: string, skill = SKILL) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|CLAUDE|ANTHROPIC_|DISABLE_OMC)/i.test(key)),
  );
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_input: { skill },
      tool_use_id: 'pre-tool-skill-state-1',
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

describe('skill active state', () => {
  it('does not write through a planted .tmp symlink', () => {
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
    expect(lstatSync(join(sessionDir, 'skill-active-state.json.tmp')).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, 'utf-8')).toBe('ORIGINAL');
  });

  it('does not write through a planted skill-active-state.json symlink', () => {
    // Precondition: without the planted link the same call writes the state file.
    const control = makeProject('skill-control');
    const controlRun = runSkillCall(control.home, control.project);
    expect(controlRun.status).toBe(0);
    const statePath = join(control.project, '.omc', 'state', 'sessions', SESSION_ID, 'skill-active-state.json');
    expect(existsSync(statePath)).toBe(true);

    const attacked = makeProject('skill-attacked');
    const victim = join(attacked.home, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL');
    const sessionDir = join(attacked.project, '.omc', 'state', 'sessions', SESSION_ID);
    mkdirSync(sessionDir, { recursive: true });
    symlinkSync(victim, join(sessionDir, 'skill-active-state.json'));

    const run = runSkillCall(attacked.home, attacked.project);

    expect(run.status).toBe(0);
    expect(lstatSync(join(sessionDir, 'skill-active-state.json')).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, 'utf-8')).toBe('ORIGINAL');
  });

  it('does not clear awaiting_confirmation through a planted <mode>-state.json symlink', () => {
    const awaiting = JSON.stringify({ active: true, awaiting_confirmation: true });

    // Precondition: without the planted link the same call clears the flag in the session's state file.
    const control = makeProject('mode-control');
    const controlDir = join(control.project, '.omc', 'state', 'sessions', SESSION_ID);
    mkdirSync(controlDir, { recursive: true });
    const controlState = join(controlDir, 'ralplan-state.json');
    writeFileSync(controlState, awaiting);
    expect(runSkillCall(control.home, control.project, RALPLAN_SKILL).status).toBe(0);
    expect(JSON.parse(readFileSync(controlState, 'utf-8')).awaiting_confirmation).toBeUndefined();

    const attacked = makeProject('mode-attacked');
    const victim = join(attacked.home, 'victim-mode.json');
    writeFileSync(victim, awaiting);
    const sessionDir = join(attacked.project, '.omc', 'state', 'sessions', SESSION_ID);
    mkdirSync(sessionDir, { recursive: true });
    symlinkSync(victim, join(sessionDir, 'ralplan-state.json'));

    const run = runSkillCall(attacked.home, attacked.project, RALPLAN_SKILL);

    expect(run.status).toBe(0);
    expect(readFileSync(victim, 'utf-8')).toBe(awaiting);
  });

  it('does not write outside .omc through a planted sessions symlink', () => {
    // Precondition: without the planted link the same call writes the state file.
    const control = makeProject('sessions-control');
    expect(runSkillCall(control.home, control.project).status).toBe(0);
    expect(existsSync(join(control.project, '.omc', 'state', 'sessions', SESSION_ID, 'skill-active-state.json'))).toBe(true);

    const attacked = makeProject('sessions-attacked');
    const outside = join(attacked.home, 'outside-sessions');
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(attacked.project, '.omc', 'state'), { recursive: true });
    symlinkSync(outside, join(attacked.project, '.omc', 'state', 'sessions'));

    const run = runSkillCall(attacked.home, attacked.project);

    expect(run.status).toBe(0);
    expect(existsSync(join(outside, SESSION_ID, 'skill-active-state.json'))).toBe(false);
  });

  it('does not write outside .omc through a planted session directory symlink', () => {
    // Precondition: without the planted link the same call writes the state file.
    const control = makeProject('session-dir-control');
    expect(runSkillCall(control.home, control.project).status).toBe(0);
    expect(existsSync(join(control.project, '.omc', 'state', 'sessions', SESSION_ID, 'skill-active-state.json'))).toBe(true);

    const attacked = makeProject('session-dir-attacked');
    const outside = join(attacked.home, 'outside-session');
    mkdirSync(outside, { recursive: true });
    const sessionsDir = join(attacked.project, '.omc', 'state', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    symlinkSync(outside, join(sessionsDir, SESSION_ID));

    const run = runSkillCall(attacked.home, attacked.project);

    expect(run.status).toBe(0);
    expect(existsSync(join(outside, 'skill-active-state.json'))).toBe(false);
  });

  it('writes the skill state into the target when the state directory itself is a symbolic link', () => {
    const linked = makeProject('state-dir-link');
    const realState = join(linked.home, 'real-state');
    mkdirSync(realState, { recursive: true });
    mkdirSync(join(linked.project, '.omc'), { recursive: true });
    symlinkSync(realState, join(linked.project, '.omc', 'state'));

    const run = runSkillCall(linked.home, linked.project);

    expect(run.status).toBe(0);
    expect(existsSync(join(realState, 'sessions', SESSION_ID, 'skill-active-state.json'))).toBe(true);
  });
});
