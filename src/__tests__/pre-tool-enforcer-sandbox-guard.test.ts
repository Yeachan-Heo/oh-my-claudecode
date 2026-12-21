/**
 * The sandbox guard of scripts/pre-tool-enforcer.mjs for sandbox_run and sandbox_batch: the import deny list of python and
 * node, the Bash intercept rules for bash runs, and the role profile of the calling agent (OMC_ROLE_BASH_GUARD=deny).
 * Every hook run gets its own temporary home, state and log directories.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const EXPLORE = 'oh-my-claudecode:explore';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'sandbox-guard-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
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

function callTool(toolName: string, toolInput: Record<string, unknown>, agentType: string | null = null, extraEnv: Record<string, string | undefined> = {}) {
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse',
    session_id: 'ses-sandbox-guard',
    cwd: projectDir,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
  };
  if (agentType !== null) {
    payload.agent_id = 'agent-1';
    payload.agent_type = agentType;
  }
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv({ OMC_ROLE_BASH_GUARD: 'deny', ...extraEnv }),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function reasonOf(result: ReturnType<typeof callTool>): string | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  const output = JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  return output?.hookSpecificOutput?.permissionDecision === 'deny' ? String(output.hookSpecificOutput.permissionDecisionReason) : null;
}

const SANDBOX_RUN = 'mcp__t__sandbox_run';
const SANDBOX_BATCH = 'mcp__t__sandbox_batch';

describe('sandbox guard (pre-tool-enforcer.mjs)', () => {
  it('refuses a python program that imports subprocess, and allows one that imports os', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import subprocess\nprint(1)' }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import os, socket\n' }))).toContain('socket');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import os\nprint(os.sep)' }))).toBeNull();
  });

  it('refuses a node program that loads child_process, with or without the node: prefix', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'node', code: "require('child_process').exec('ls')" }))).toContain('child_process');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'node', code: "import c from 'node:child_process';" }))).toContain('child_process');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'node', code: "console.log(require('path').sep)" }))).toBeNull();
  });

  it('refuses python that starts a process through os, or imports it indirectly, and allows os.sep', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "import os\nos.system('ls')" }))).not.toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "import os\nos.popen('ls')" }))).not.toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'from os import system\nsystem("ls")' }))).not.toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import os\nprint(os.sep)' }))).toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'from subprocess import run\nrun(["ls"])' }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "__import__('subprocess').run(['ls'])" }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "importlib.import_module('socket')" }))).toContain('socket');
  });

  it('refuses a python import that shares its line with another statement, or ends a CRLF line', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import sys; import subprocess' }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import sys\r\nimport subprocess\r\n' }))).toContain('subprocess');
  });

  it('refuses a sandbox_batch command that the role guard refuses, and allows a read-only one', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['ls', 'rm -rf src'] }, EXPLORE))).toContain('ROLE BASH');
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['ls'] }, EXPLORE))).toBeNull();
  });

  it('refuses a bash run that the Bash intercept refuses, only with OMC_BASH_INTERCEPT on', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'cat notes.txt' }, null, { OMC_BASH_INTERCEPT: 'cat' }))).toContain('BASH INTERCEPT');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'cat notes.txt' }))).toBeNull();
  });

  it('refuses rm -rf / for an explore agent (read-only profile) with the role guard on', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'rm -rf /' }, EXPLORE))).toContain('ROLE BASH');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'echo ok' }, EXPLORE))).toBeNull();
  });

  it('judges every bash command of sandbox_batch', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok', 'rm -rf /'], queries: [] }, EXPLORE))).toContain('ROLE BASH');
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok'], queries: [] }, EXPLORE))).toBeNull();
  });
});
