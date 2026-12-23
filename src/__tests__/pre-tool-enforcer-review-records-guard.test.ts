/**
 * Review records guard of scripts/pre-tool-enforcer.mjs (OMC_ULTRAGOAL_STRICT_GATE=1).
 * The review records file is written only by the SubagentStop hook, so every file-writing tool is denied on it.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const EXECUTOR = 'oh-my-claudecode:executor';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let logPath = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'review-records-guard-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  logPath = join(logDir, 'review-records-guard.jsonl');
  for (const dir of [join(homeDir, '.claude'), projectDir, stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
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
    OMC_STATE_DIR: stateDir,
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
function callTool(tool: string, path: string, options: { agentType?: string | null; strict?: string; env?: Record<string, string> } = {}) {
  const { agentType = null, strict = '1', env = {} } = options;
||||||| merged common ancestors
function callTool(tool: string, path: string, options: { agentType?: string | null; strict?: string } = {}) {
  const { agentType = null, strict = '1' } = options;
=======
function callTool(tool: string, path: string, options: { agentType?: string | null; strict?: string; input?: string } = {}) {
  const { agentType = null, strict = '1', input } = options;
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
  const field = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: input === undefined ? { [field]: path } : { input },
    session_id: 'ses-review-records',
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd: projectDir,
  };
  if (agentType !== null) {
    payload.agent_id = 'agent-1';
    payload.agent_type = agentType;
  }
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv({ OMC_ULTRAGOAL_STRICT_GATE: strict === '' ? undefined : strict, ...env }),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function decisionOf(result: ReturnType<typeof callTool>): 'allow' | 'deny' {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return 'allow';
  let output: Record<string, any> | null;
  try {
    output = JSON.parse(text);
  } catch {
    output = JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
  return output?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'allow';
}

function logRows(): Array<Record<string, any>> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const RECORDS = join('.omc', 'ultragoal', 'review-records.jsonl');

describe('review records guard (OMC_ULTRAGOAL_STRICT_GATE=1)', () => {
  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])('denies %s on the records file from the main session', (tool) => {
    const result = callTool(tool, join(projectDir, RECORDS));
    expect(decisionOf(result)).toBe('deny');
  });

  it('denies a subagent write on the records file, whatever its agent type', () => {
    expect(decisionOf(callTool('Write', RECORDS, { agentType: EXECUTOR }))).toBe('deny');
  });

  it('logs the denial with its own point', () => {
    callTool('Write', RECORDS, { agentType: EXECUTOR });
    const rows = logRows();
    expect(rows.some((row) => row.point === 'review-records-guard' && row.decision === 'deny')).toBe(true);
  });

  it('denies an edit_file section that names the records file, and a quoted MV onto it', () => {
    const EDIT_FILE = 'mcp__plugin_oh-my-claudecode_t__edit_file';
    expect(decisionOf(callTool(EDIT_FILE, '', { input: `[${RECORDS}#ABCD]\nPUT 1.=1:\n+x` }))).toBe('deny');
    expect(decisionOf(callTool(EDIT_FILE, '', { input: `[notes.txt#ABCD]\nMV "${RECORDS}"` }))).toBe('deny');
  });

  it('allows the ledger through edit_file under the same strict gate', () => {
    const EDIT_FILE = 'mcp__plugin_oh-my-claudecode_t__edit_file';
    expect(decisionOf(callTool(EDIT_FILE, '', { agentType: EXECUTOR, input: '[.omc/ultragoal/ledger.jsonl#ABCD]\nPUT 1.=1:\n+x' }))).toBe('allow');
  });

  it('allows the ledger and other ultragoal files under the same strict gate', () => {
    expect(decisionOf(callTool('Write', join(projectDir, '.omc', 'ultragoal', 'ledger.jsonl'), { agentType: EXECUTOR }))).toBe('allow');
  });

<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  it('denies writes to the records file when only the boundary review is on', () => {
    expect(decisionOf(callTool('Write', RECORDS, { strict: '', env: { OMC_ULTRAGOAL_BOUNDARY_REVIEW: '1' } }))).toBe('deny');
  });

  it('denies writes to the records file when only the reviewer list is set', () => {
    expect(decisionOf(callTool('Write', RECORDS, { strict: '', env: { OMC_ULTRAGOAL_STRICT_REVIEWERS: 'critic' } }))).toBe('deny');
  });

||||||| merged common ancestors
=======
  it('lets an edit_file section that names the records file through when the strict gate is off', () => {
    const EDIT_FILE = 'mcp__plugin_oh-my-claudecode_t__edit_file';
    expect(decisionOf(callTool(EDIT_FILE, '', { strict: '', input: `[${RECORDS}#ABCD]\nPUT 1.=1:\n+x` }))).toBe('allow');
    expect(decisionOf(callTool(EDIT_FILE, '', { strict: '', input: `[notes.txt#ABCD]\nMV "${RECORDS}"` }))).toBe('allow');
  });

>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
  it('allows writes to the records file when the strict gate is off', () => {
    expect(decisionOf(callTool('Write', RECORDS, { strict: '' }))).toBe('allow');
  });
});
