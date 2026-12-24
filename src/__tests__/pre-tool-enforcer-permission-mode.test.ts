/**
 * PreToolUse records the permission mode of the main session for omc_info (scripts/pre-tool-enforcer.mjs). The file is
 * written only while OMC_ENABLE_TOOLS names `info` and OMC_DISABLE_TOOLS does not. Every run gets its own home directory.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');

let tmp = '';
let homeDir = '';
let projectDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'permission-mode-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function runHook(session: string, env: Record<string, string | undefined>, payload: Record<string, unknown> = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const merged: Record<string, string | undefined> = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_JEV_LOG_DIR: join(tmp, 'logs'),
    OMC_JEV_QUIET: '1',
    ...env,
  };
  const hookEnv = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as NodeJS.ProcessEnv;
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_input: { file_path: 'README.md' },
      tool_use_id: 'tool-permission-mode',
      session_id: session,
      cwd: projectDir,
      permission_mode: 'plan',
      ...payload,
    }),
    env: hookEnv,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

// The state of a session without a git repository: <home>/.omc/state/sessions/<session>/permission-mode.json
const recordedFile = (session: string) => join(homeDir, '.omc', 'state', 'sessions', session, 'permission-mode.json');

describe('PreToolUse permission mode record (OMC_ENABLE_TOOLS=info)', () => {
  it('records the permission mode of the main session', () => {
    const session = 'ses-pm-recorded';
    runHook(session, { OMC_ENABLE_TOOLS: 'info' });
    expect(JSON.parse(readFileSync(recordedFile(session), 'utf8'))).toEqual({ permission_mode: 'plan' });
  });

  it('writes nothing while the info group is off', () => {
    const session = 'ses-pm-off';
    runHook(session, {});
    expect(existsSync(recordedFile(session))).toBe(false);
  });

  it('writes nothing when OMC_DISABLE_TOOLS names the info group', () => {
    const session = 'ses-pm-disabled';
    runHook(session, { OMC_ENABLE_TOOLS: 'info', OMC_DISABLE_TOOLS: 'info' });
    expect(existsSync(recordedFile(session))).toBe(false);
  });

  it('writes nothing for a call made by a subagent', () => {
    const session = 'ses-pm-subagent';
    runHook(session, { OMC_ENABLE_TOOLS: 'info' }, { agent_id: 'agent-pm-1' });
    expect(existsSync(recordedFile(session))).toBe(false);
  });
});
