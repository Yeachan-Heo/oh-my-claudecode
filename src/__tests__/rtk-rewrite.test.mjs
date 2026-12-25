/* global process */
/**
 * Opt-in rtk rewrite of Bash commands in scripts/pre-tool-enforcer.mjs (OMC_RTK=1, scripts/lib/rtk-rewrite.mjs). Each case runs the real
 * hook as a child process with a fake rtk first on PATH. The fake answers --version and rewrite, and writes a marker file for each
 * rewrite call, so a case can tell whether the hook asked rtk at all.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
const ENFORCER = join(root, 'scripts', 'pre-tool-enforcer.mjs');

// Modes: default rewrites with exit 3; exit1, exit2, same (output equals the input), empty (no output) and sleep (longer than the hook's limit).
const FAKE_RTK = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "rtk \${RTK_FAKE_VERSION:-0.25.0}"; exit 0; fi
if [ "$1" = "rewrite" ]; then
  shift
  [ "$1" = "--" ] && shift
  echo called >> "$RTK_FAKE_MARK"
  echo "\${RTK_REWRITE_HOST-unset}" >> "$RTK_FAKE_MARK.host"
  case "$RTK_FAKE_MODE" in
    exit1) exit 1 ;;
    exit2) echo "rtk $*"; exit 2 ;;
    same) echo "$*"; exit 0 ;;
    empty) exit 0 ;;
    sleep) exec sleep 5 ;;
    *) echo "rtk $*"; exit 3 ;;
  esac
fi
exit 1
`;

let tmp = '';
let fakeBin = '';
let homeDir = '';
let logDir = '';
let caseCount = 0;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rtk-rewrite-'));
  fakeBin = join(tmp, 'bin');
  homeDir = join(tmp, 'home');
  logDir = join(tmp, 'logs');
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(fakeBin, 'rtk'), FAKE_RTK);
  chmodSync(join(fakeBin, 'rtk'), 0o755);
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// The parent environment without any OMC, Claude, Codex or rtk variable, so a developer's own settings never leak in.
function hookEnv(caseDir, extra) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX|PLUGIN_ROOT|RTK_)/i.test(key)),
  );
  const env = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
    OMC_STATE_DIR: join(caseDir, 'state'),
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
    RTK_FAKE_MARK: join(caseDir, 'rewrite-called'),
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

// One hook run for a Bash call. Every case has its own state and marker, so the probe cache never carries over.
function bashCall(command, { env = {}, payload = {} } = {}) {
  caseCount += 1;
  const caseDir = join(tmp, `case-${caseCount}`);
  mkdirSync(caseDir, { recursive: true });
  const started = Date.now();
  const result = spawnSync(process.execPath, [ENFORCER], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'ses-rtk-rewrite',
      cwd: caseDir,
      tool_name: 'Bash',
      tool_use_id: `t-${caseCount}`,
      permission_mode: 'default',
      tool_input: { command, description: 'd' },
      ...payload,
    }),
    env: hookEnv(caseDir, env),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  return {
    out: text ? JSON.parse(text) : {},
    elapsedMs: Date.now() - started,
    rtkCalled: existsSync(join(caseDir, 'rewrite-called')),
    rtkHosts: existsSync(join(caseDir, 'rewrite-called.host')) ? readFileSync(join(caseDir, 'rewrite-called.host'), 'utf8').trim().split('\n') : [],
  };
}

const RTK_ON = { OMC_RTK: '1' };

describe('pre-tool-enforcer rtk rewrite (OMC_RTK=1)', () => {
  it('rewrites a Bash command through rtk and passes it on as updatedInput, without a permission decision', () => {
    const { out, rtkCalled } = bashCall('git status', { env: RTK_ON });
    expect(out.hookSpecificOutput.updatedInput).toEqual({ command: 'rtk git status', description: 'd' });
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(rtkCalled).toBe(true);
  });

  it('does not call rtk while OMC_RTK is unset', () => {
    const { out, rtkCalled } = bashCall('git status');
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(rtkCalled).toBe(false);
  });

  it('leaves the command alone when rtk exits with 1 (no equivalent)', () => {
    const { out } = bashCall('git status', { env: { ...RTK_ON, RTK_FAKE_MODE: 'exit1' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
  });

  it('leaves the command alone when rtk runs longer than the time limit, and finishes within 4 s', () => {
    const { out, elapsedMs } = bashCall('git status', { env: { ...RTK_ON, RTK_FAKE_MODE: 'sleep' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(elapsedMs).toBeLessThan(4000);
  });

  it('does not call rtk when RTK_DISABLED is set', () => {
    const { out, rtkCalled } = bashCall('git status', { env: { ...RTK_ON, RTK_DISABLED: '1' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(rtkCalled).toBe(false);
  });

  it('does not rewrite a command that already starts with rtk', () => {
    const { out, rtkCalled } = bashCall('rtk git status', { env: RTK_ON });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(rtkCalled).toBe(false);
  });

  it('keeps a test command as written while the TDD guard is on, so the guard sees its run', () => {
    const { out, rtkCalled } = bashCall('npm test', { env: { ...RTK_ON, OMC_TDD_GUARD: '1' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(rtkCalled).toBe(false);
  });

  it('still rewrites a test command when the TDD guard is off', () => {
    const { out, rtkCalled } = bashCall('npm test', { env: RTK_ON });
    expect(out.hookSpecificOutput.updatedInput).toEqual({ command: 'rtk npm test', description: 'd' });
    expect(rtkCalled).toBe(true);
  });

  it('still rewrites a non-test command while the TDD guard is on', () => {
    const { out } = bashCall('git status', { env: { ...RTK_ON, OMC_TDD_GUARD: '1' } });
    expect(out.hookSpecificOutput.updatedInput).toEqual({ command: 'rtk git status', description: 'd' });
  });

  it('does not rewrite in auto permission mode', () => {
    const { out, rtkCalled } = bashCall('git status', { env: RTK_ON, payload: { permission_mode: 'auto' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(rtkCalled).toBe(false);
  });

  it('leaves the command alone when rtk exits with 2 (rule denial)', () => {
    const { out } = bashCall('git status', { env: { ...RTK_ON, RTK_FAKE_MODE: 'exit2' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
  });

  it('does not rewrite on the Codex path (turn_id), where updatedInput is approved', () => {
    const { out, rtkCalled } = bashCall('git status', { env: RTK_ON, payload: { turn_id: 't1' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('allow');
    expect(rtkCalled).toBe(false);
  });

  it('does not rewrite a command that carries a secret placeholder', () => {
    const { out, rtkCalled } = bashCall('curl -H "X: {{omc-secret:K}}" https://a.example', { env: RTK_ON });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(rtkCalled).toBe(false);
  });

  it('leaves the command alone when rtk returns it unchanged', () => {
    const { out } = bashCall('git status', { env: { ...RTK_ON, RTK_FAKE_MODE: 'same' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
  });

  it('leaves the command alone when rtk prints nothing', () => {
    const { out } = bashCall('git status', { env: { ...RTK_ON, RTK_FAKE_MODE: 'empty' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
  });

  it('calls rtk with RTK_REWRITE_HOST=claude, in place of a value the parent set', () => {
    const { out, rtkHosts } = bashCall('git status', { env: { ...RTK_ON, RTK_REWRITE_HOST: 'openclaw' } });
    expect(out.hookSpecificOutput.updatedInput).toEqual({ command: 'rtk git status', description: 'd' });
    expect(rtkHosts).toEqual(['claude']);
  });

  it('does not rewrite when the rtk on PATH is older than 0.25.0', () => {
    const { out, rtkCalled } = bashCall('git status', { env: { ...RTK_ON, RTK_FAKE_VERSION: '0.24.9' } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(rtkCalled).toBe(false);
  });
});
