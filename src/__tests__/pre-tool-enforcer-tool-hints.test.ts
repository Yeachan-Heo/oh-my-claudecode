/**
 * The large-output hint of scripts/pre-tool-enforcer.mjs (tool-hints.mjs): a Bash call that would print a file of 256 KiB or more, or a log
 * without a line limit, is told once per session that sandbox_run keeps the output bounded. The hint never refuses a call. Every hook run
 * gets its own temporary home, log directory and state directory; the state directory is shared by the runs of this file, as a session's
 * markers need. The read budget keeps its warn-once state in that state directory, so it is switched off here (see callTool).
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sandboxHint } from '../../scripts/lib/tool-hints.mjs';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION_ID = 'ses-tool-hint';
const SANDBOX_RUN = 'mcp__t__sandbox_run';
const LARGE = 1024 * 1024;
const THRESHOLD_BYTES = 256 * 1024;

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let libStateDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'tool-hints-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  libStateDir = join(tmp, 'lib-state');
  for (const dir of [join(homeDir, '.claude'), projectDir, stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(projectDir, 'big.log'), 'a'.repeat(LARGE));
  writeFileSync(join(projectDir, 'big.password'), 'a'.repeat(LARGE));
  writeFileSync(join(projectDir, 'small.log'), 'a'.repeat(1024));
  writeFileSync(join(projectDir, 'edge.log'), 'a'.repeat(THRESHOLD_BYTES));
  writeFileSync(join(projectDir, 'under.log'), 'a'.repeat(THRESHOLD_BYTES - 1));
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

interface CallOptions {
  sessionId?: string;
  permissionMode?: string;
  env?: Record<string, string | undefined>;
}

function callTool(toolName: string, toolInput: Record<string, unknown>, options: CallOptions = {}) {
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse',
    session_id: options.sessionId ?? SESSION_ID,
    cwd: projectDir,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
  };
  if (options.permissionMode !== undefined) payload.permission_mode = options.permissionMode;
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(payload),
    // The read budget warns once per file across sessions and denies the next full read of it; this file tests the hint, not that gate.
    env: hookEnv({ OMC_ENABLE_TOOLS: 'sandbox-run', OMC_READ_BUDGET: 'off', PLUGIN_ROOT: undefined, ...options.env }),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

// The hook prints one JSON document; the advisory messages are printed indented (pre-tool-enforcer.mjs, emitPreToolUseOutput(..., 2)).
function outputOf(result: ReturnType<typeof callTool>): any {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  return JSON.parse(text);
}

// The hint text of an output, or null. The hint is the only context of this test that names sandbox_run.
function hintOf(result: ReturnType<typeof callTool>): string | null {
  const context = outputOf(result)?.hookSpecificOutput?.additionalContext;
  return typeof context === 'string' && context.includes('sandbox_run') ? context : null;
}

function decisionOf(result: ReturnType<typeof callTool>): string | null {
  return outputOf(result)?.hookSpecificOutput?.permissionDecision ?? null;
}

describe('large-output hint of the Bash tool (sandbox-run group)', () => {
  it('hints a cat of a 1 MiB log once per session: the second identical call gets none', () => {
    const session = 'ses-hint-once';
    expect(hintOf(callTool('Bash', { command: 'cat big.log' }, { sessionId: session }))).toContain('sandbox_run');
    expect(hintOf(callTool('Bash', { command: 'cat big.log' }, { sessionId: session }))).toBeNull();
  });

  it('hints another session, which has its own hint', () => {
    expect(hintOf(callTool('Bash', { command: 'cat big.log' }, { sessionId: 'ses-hint-other' }))).not.toBeNull();
  });

  it('is off without the sandbox-run group, and that call leaves the session hint for a later call', () => {
    const session = 'ses-hint-group-off';
    const off = callTool('Bash', { command: 'cat big.log' }, { sessionId: session, env: { OMC_ENABLE_TOOLS: undefined } });
    expect(hintOf(off)).toBeNull();
    expect(off.stdout).not.toContain('sandbox_run');
    expect(hintOf(callTool('Bash', { command: 'cat big.log' }, { sessionId: session }))).not.toBeNull();
  });

  it('gives no hint to a small file, a pipe, a short git log, curl or npm run build', () => {
    const commands = ['cat small.log', 'cat big.log | wc -l', 'git log -5', 'curl -s https://example.invalid/', 'npm run build'];
    commands.forEach((command, index) => {
      expect(hintOf(callTool('Bash', { command }, { sessionId: `ses-hint-none-${index}` })), command).toBeNull();
    });
  });

  it('gives no hint to a call that a later guard refuses, and keeps the session hint for the next call', () => {
    // The injection scan denies a password-file read in bypassPermissions; the same call without the scan would be hinted.
    const control = callTool('Bash', { command: 'cat big.password' }, { sessionId: 'ses-hint-refused-control' });
    expect(hintOf(control)).not.toBeNull();

    const session = 'ses-hint-refused';
    const refused = callTool('Bash', { command: 'cat big.password' }, { sessionId: session, permissionMode: 'bypassPermissions', env: { OMC_INJECTION_SCAN: 'on' } });
    expect(decisionOf(refused)).toBe('deny');
    expect(hintOf(refused)).toBeNull();
    expect(hintOf(callTool('Bash', { command: 'cat big.log' }, { sessionId: session }))).not.toBeNull();
  });

  it('gives no hint to sandbox_run calls, and keeps the session hint for the Bash tool', () => {
    const session = 'ses-hint-sandbox';
    expect(hintOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'cat big.log' }, { sessionId: session }))).toBeNull();
    expect(hintOf(callTool('Bash', { command: 'cat big.log' }, { sessionId: session }))).not.toBeNull();
  });
});

describe('sandboxHint', () => {
  const hintFor = (command: string, sessionId = 'ses-lib') => sandboxHint({ command, cwd: projectDir, stateDir: libStateDir, sessionId });

  it('hints the large file operands of the file readers', () => {
    expect(hintFor('cat big.log')).not.toBeNull();
    expect(hintFor('cat -n big.log')).not.toBeNull();
    expect(hintFor('sort big.log')).not.toBeNull();
    expect(hintFor('sed -n 1p big.log')).not.toBeNull();
    expect(hintFor('jq . big.log')).not.toBeNull();
    expect(hintFor('awk -f prog.awk big.log')).not.toBeNull();
  });

  it('hints a file of exactly 256 KiB, and not a smaller one, a missing file or a directory', () => {
    expect(hintFor('cat edge.log')).not.toBeNull();
    expect(hintFor('cat under.log')).toBeNull();
    expect(hintFor('cat missing.log')).toBeNull();
    expect(hintFor('cat .')).toBeNull();
  });

  it('judges the log commands by their line limit', () => {
    expect(hintFor('git log')).not.toBeNull();
    expect(hintFor('git log --oneline')).not.toBeNull();
    expect(hintFor('git log -n 5')).toBeNull();
    expect(hintFor('git log -n5')).toBeNull();
    expect(hintFor('git log --max-count=5')).toBeNull();
    expect(hintFor('journalctl -u nginx')).not.toBeNull();
    expect(hintFor('journalctl -n 20 -u nginx')).toBeNull();
    expect(hintFor('docker logs web')).not.toBeNull();
    expect(hintFor('docker logs --tail 50 web')).toBeNull();
  });

  it('does not judge a call that is more than one simple command, or that quotes, redirects, substitutes or breaks a line', () => {
    const commands = ['cat big.log | wc -l', 'cat big.log; ls', 'cat big.log && ls', 'cat big.log &', 'cat big.log > out.txt', "cat 'big.log'", 'cat "big.log"', 'cat $(echo big.log)', 'cat big.log\nls'];
    for (const command of commands) {
      expect(hintFor(command), command).toBeNull();
    }
  });

  it('gives no hint without a session id', () => {
    expect(hintFor('cat big.log', '')).toBeNull();
  });

  it('gives one hint per session once its marker is committed, and writes the marker under tool-hints by the sha256 of the session id', () => {
    const session = 'ses-lib-commit';
    const hint = hintFor('cat big.log', session);
    expect(hint).not.toBeNull();
    hint?.commit();
    expect(existsSync(join(libStateDir, 'tool-hints', createHash('sha256').update(session).digest('hex')))).toBe(true);
    expect(hintFor('cat big.log', session)).toBeNull();
    expect(hintFor('cat big.log', 'ses-lib-commit-other')).not.toBeNull();
  });
});
