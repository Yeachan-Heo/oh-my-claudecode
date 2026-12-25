/**
 * Hook-level tests for the repeated-failure series (on by default; OMC_JEV_FAILURE_SERIES=0 turns it
 * off) in
 * scripts/post-tool-use-failure.mjs: the switch off (no counting), the 30-minute window, the success that ends a series
 * the per-signature series with one nudge at the third failure and one final state
 * at the fourth, separate series for different errors of one tool, the path-keyed series for
 * mutating commands, the package rule (one attempt per model response) by the transcript message
 * id and via its time-gap fallback, the 4 KiB state limit, and the threshold overrides.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { afterEach, describe, expect, it } from 'vitest';

import { callKey, errorSeriesKey, failureSignature, hashSignature } from '../../scripts/lib/jev-failure-signature.mjs';
import { clearFailureSeriesOnSuccess } from '../../scripts/lib/jev-failure-series.mjs';

const NODE = process.execPath;
const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'post-tool-use-failure.mjs');
// Repo-local temp root: each case is initialized as its own Git worktree so the hook resolves state under
// that case's cwd, not the repository root that contains the fixture directory.
const TEST_TMP_ROOT = join(REPO_ROOT, '.tmp-post-tool-use-failure-series-tests');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Environment with the series switches stripped, so "unset" cases stay unset regardless of the
// host environment.
function baseEnv() {
  const env = { ...process.env, OMC_STATE_DIR: '' };
  for (const key of ['OMC_JEV_FAILURE_SERIES', 'OMC_JEV_FAILURE_SERIES_NUDGE', 'OMC_JEV_FAILURE_SERIES_FINAL', 'OMC_SESSION_ID', 'DISABLE_OMC', 'OMC_SKIP_HOOKS']) {
    delete env[key];
  }
  return env;
}

const tempDirs = [];
function makeTempDir() {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEST_TMP_ROOT, 'case-'));
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function runHook(input, extraEnv = {}) {
  const raw = execFileSync(NODE, [SCRIPT_PATH], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: { ...baseEnv(), CLAUDE_PLUGIN_ROOT: REPO_ROOT, NODE_ENV: 'test', ...extraEnv },
    timeout: 20000,
  }).trim();
  return JSON.parse(raw);
}

function failingInput(cwd, sessionId, overrides = {}) {
  return {
    hook_event_name: 'PostToolUseFailure',
    tool_name: 'Bash',
    tool_input: { command: 'cat /p/missing-file.txt' },
    error: 'Error: ENOENT: no such file or directory',
    cwd,
    session_id: sessionId,
    ...overrides,
  };
}

// A transcript whose last assistant message id is unique per file name and message count, so a
// new count means a new model response.
function writeTranscript(dir, name, messageCount) {
  const path = join(dir, name);
  writeFileSync(path, Array.from({ length: messageCount }, (_, j) => JSON.stringify({ type: 'assistant', message: { id: `msg_${name}-${j}` } })).join('\n') + '\n');
  return path;
}

function sessionStatePath(cwd, sessionId) {
  return join(cwd, '.omc', 'state', 'sessions', sessionId, 'last-tool-error-state.json');
}

function readState(cwd, sessionId) {
  return JSON.parse(readFileSync(sessionStatePath(cwd, sessionId), 'utf-8'));
}

// A series state (version 2) written before the hook runs; the fields not given keep the defaults.
function seedSeriesState(cwd, sessionId, fields) {
  mkdirSync(join(cwd, '.omc', 'state', 'sessions', sessionId), { recursive: true });
  writeFileSync(sessionStatePath(cwd, sessionId), JSON.stringify({
    version: 2,
    tool_name: 'Bash',
    error: 'Tool execution failed (details omitted for privacy).',
    timestamp: new Date().toISOString(),
    retry_count: 1,
    signature_hash: 'seeded',
    path_hash: null,
    package_key: null,
    package_ts: 0,
    nudge_sent: 0,
    end_sent: 0,
    ...fields,
  }, null, 2));
}

describe('post-tool-use-failure.mjs failure series (on by default)', () => {
  it('counts a series when the switch is unset: the nudge fires at the third failure, state v2', () => {
    const cwd = makeTempDir();
    const sid = 'default-on';
    const outs = [1, 2, 3].map((n) => runHook(failingInput(cwd, sid, { transcript_path: writeTranscript(cwd, 'default.jsonl', n) })));
    expect(String(outs[1].hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    expect(String(outs[2].hookSpecificOutput?.additionalContext ?? '')).toContain('[OMC FAILURE SERIES]');
    expect(readState(cwd, sid)).toMatchObject({ version: 2, retry_count: 3, nudge_sent: 1 });
  });

  it('OMC_JEV_FAILURE_SERIES=0 turns all counting off: base text every time, retry_count 1, state v1', () => {
    const cwd = makeTempDir();
    const sid = 'switch-off';
    for (let n = 1; n <= 5; n++) {
      const out = runHook(failingInput(cwd, sid, { transcript_path: writeTranscript(cwd, 'off-all.jsonl', n) }), { OMC_JEV_FAILURE_SERIES: '0' });
      expect(String(out.hookSpecificOutput?.additionalContext ?? '')).toBe('Tool "Bash" failed. Analyze the error, fix the issue, and continue working.');
    }
    const state = readState(cwd, sid);
    expect('version' in state).toBe(false);
    expect('error_key' in state).toBe(false);
    expect(state.retry_count).toBe(1);
  });

  it('fires the nudge at the third failure and the final state at the fourth, once per series', async () => {
    const cwd = makeTempDir();
    const sid = 'series-on';
    const outputs = [];
    for (let i = 1; i <= 5; i++) {
      if (i > 1) await sleep(2100); // cross the package gap: every run is a new attempt
      outputs.push(runHook(failingInput(cwd, sid), { OMC_JEV_FAILURE_SERIES: '1' }));
    }
    const texts = outputs.map((o) => String(o.hookSpecificOutput?.additionalContext ?? ''));
    expect(texts[0]).not.toContain('OMC FAILURE SERIES');
    expect(texts[1]).not.toContain('OMC FAILURE SERIES');
    expect(texts[2]).toContain('[OMC FAILURE SERIES]');
    expect(texts[2]).not.toContain('FINAL');
    expect(texts[2]).toContain('BLOCKED: <reason, at least 20 characters>');
    expect(texts[3]).toContain('[OMC FAILURE SERIES: FINAL]');
    expect(texts[3]).toContain('failed 4 times');
    expect(texts[4]).not.toContain('OMC FAILURE SERIES');
    const input = failingInput(cwd, sid);
    const expectedKey = errorSeriesKey('Bash', input.tool_input, input.error);
    const state = readState(cwd, sid);
    expect(state.version).toBe(2);
    expect(state.retry_count).toBe(5);
    expect(state.nudge_sent).toBe(1);
    expect(state.end_sent).toBe(1);
    expect(state.signature_hash).toBe(hashSignature(failureSignature(input.error)));
    expect(state.error_key).toBe(expectedKey.key);
    expect(state.tool_name).toBe('Bash');
  }, 45000);

  it('counts one model response as one attempt by the transcript message id (package key)', () => {
    const cwd = makeTempDir();
    const sid = 'package-key';
    const transcript = writeTranscript(cwd, 'package.jsonl', 1); // same transcript = same model response
    const run = () => runHook(failingInput(cwd, sid, { transcript_path: transcript }), { OMC_JEV_FAILURE_SERIES: '1' });
    run();
    run();
    const third = run();
    expect(String(third.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    const state = readState(cwd, sid);
    expect(state.retry_count).toBe(1); // three calls of one response are one attempt
    expect(state.package_key).toBe('msg_package.jsonl-0'); // the key comes from the transcript
  });

  it('fires the nudge and the final state when every failure has its own message id (no time gap needed)', () => {
    const cwd = makeTempDir();
    const sid = 'package-key-series';
    const outputs = [];
    for (let i = 1; i <= 5; i++) {
      const transcript = writeTranscript(cwd, 'series.jsonl', i); // a new assistant message per run = a new attempt
      outputs.push(runHook(failingInput(cwd, sid, { transcript_path: transcript }), { OMC_JEV_FAILURE_SERIES: '1' }));
    }
    const texts = outputs.map((o) => String(o.hookSpecificOutput?.additionalContext ?? ''));
    expect(texts[0]).not.toContain('OMC FAILURE SERIES');
    expect(texts[1]).not.toContain('OMC FAILURE SERIES');
    expect(texts[2]).toContain('[OMC FAILURE SERIES]');
    expect(texts[2]).not.toContain('FINAL');
    expect(texts[3]).toContain('[OMC FAILURE SERIES: FINAL]');
    expect(texts[4]).not.toContain('OMC FAILURE SERIES');
    const state = readState(cwd, sid);
    expect(state.retry_count).toBe(5);
    expect(state.package_key).toBe('msg_series.jsonl-4');
    expect(state.nudge_sent).toBe(1);
    expect(state.end_sent).toBe(1);
  });

  it('does not read the transcript while the switch is off (package key stays absent)', () => {
    const cwd = makeTempDir();
    const sid = 'package-key-off';
    const transcript = writeTranscript(cwd, 'off.jsonl', 2);
    runHook(failingInput(cwd, sid, { transcript_path: transcript }), { OMC_JEV_FAILURE_SERIES: '0' });
    const state = readState(cwd, sid);
    expect('package_key' in state).toBe(false);
    expect(state.retry_count).toBe(1);
  });

  it('does not add up two different errors of the same tool (separate series)', async () => {
    const cwd = makeTempDir();
    const sid = 'two-errors';
    const run = (error, command) => runHook(failingInput(cwd, sid, { error, tool_input: { command } }), { OMC_JEV_FAILURE_SERIES: '1' });
    run('Error: ENOENT: no such file or directory', 'cat a.txt');
    await sleep(2100);
    run('Error: ENOENT: no such file or directory', 'cat b.txt');
    await sleep(2100);
    const third = run('Error: EACCES: permission denied', 'chmod 000 file');
    await sleep(2100);
    const fourth = run('Error: EACCES: permission denied', 'chmod 000 file2');
    expect(String(third.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    expect(String(fourth.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    const state = readState(cwd, sid);
    expect(state.retry_count).toBe(2); // the new-signature series counts 2, not 4
  }, 40000);

  it('does not form a series from different Bash commands that all fail with a bare Exit code 1', () => {
    const cwd = makeTempDir();
    const sid = 'exit-code-commands';
    const bash = (command, error, messageCount) => runHook(
      failingInput(cwd, sid, { tool_input: { command }, error, transcript_path: writeTranscript(cwd, 'exit.jsonl', messageCount) }),
      { OMC_JEV_FAILURE_SERIES: '1' },
    );
    // Three responses, three unrelated commands: grep with no match, a test run, a diff check.
    const outputs = [
      bash('grep foo x', 'Exit code 1', 1),
      bash('npm test', 'Exit code 1\nnpm ERR! test failed', 2),
      bash('git diff --exit-code', 'Exit code 1', 3),
    ];
    for (const out of outputs) expect(String(out.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    expect(readState(cwd, sid).retry_count).toBe(1); // the last command starts its own series
  });

  it('does not form a series from different commands behind a shared cd prefix (bare Exit code 1)', () => {
    const cwd = makeTempDir();
    const sid = 'exit-code-cd-prefix';
    const bash = (command, messageCount) => runHook(
      failingInput(cwd, sid, { tool_input: { command: `cd /repo && ${command}` }, error: 'Exit code 1', transcript_path: writeTranscript(cwd, 'cd.jsonl', messageCount) }),
      { OMC_JEV_FAILURE_SERIES: '1' },
    );
    const outputs = [bash('grep -q foo x', 1), bash('test -f y', 2), bash('git diff --exit-code', 3)];
    for (const out of outputs) expect(String(out.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    expect(readState(cwd, sid).retry_count).toBe(1); // the last command starts its own series
  });

  it('still fires the nudge for one Bash command that keeps failing with a bare Exit code 1', () => {
    const cwd = makeTempDir();
    const sid = 'exit-code-loop';
    const outputs = [1, 2, 3].map((messageCount) => runHook(
      failingInput(cwd, sid, { tool_input: { command: 'npm test' }, error: 'Exit code 1', transcript_path: writeTranscript(cwd, 'loop.jsonl', messageCount) }),
      { OMC_JEV_FAILURE_SERIES: '1' },
    ));
    expect(String(outputs[2].hookSpecificOutput?.additionalContext ?? '')).toContain('[OMC FAILURE SERIES]');
    expect(readState(cwd, sid).retry_count).toBe(3);
  });

  it('catches mutating commands on the same file as one series across different commands and messages', async () => {
    const cwd = makeTempDir();
    const sid = 'mutating';
    const target = join(cwd, 'target.json');
    const runs = [
      { tool_input: { command: `rm -f ${target}` }, error: 'rm: cannot remove: Permission denied' },
      { tool_input: { command: `rm -f ${target}` }, error: 'rm: cannot remove: Permission denied' },
      { tool_input: { command: `sed -i 's/a/b/' ${target}` }, error: 'sed: cannot rename: Device busy' },
      { tool_input: { command: `tee ${target} < data` }, error: 'tee: write error' },
    ];
    const outputs = [];
    for (let i = 0; i < runs.length; i++) {
      if (i > 0) await sleep(2100);
      outputs.push(runHook(failingInput(cwd, sid, runs[i]), { OMC_JEV_FAILURE_SERIES: '1' }));
    }
    const texts = outputs.map((o) => String(o.hookSpecificOutput?.additionalContext ?? ''));
    expect(texts[0]).not.toContain('OMC FAILURE SERIES');
    expect(texts[1]).not.toContain('OMC FAILURE SERIES');
    expect(texts[2]).toContain('[OMC FAILURE SERIES]');
    expect(texts[3]).toContain('[OMC FAILURE SERIES: FINAL]');
    const state = readState(cwd, sid);
    expect(state.retry_count).toBe(4);
    expect(state.error_key).toMatch(/^[0-9a-f]{16}$/); // a fixed-length key (94dca06522, #6188); the path is checked through path_hash
    expect(state.path_hash).toMatch(/^[0-9a-f]{16}$/);
  }, 45000);

  it('counts failures within the package gap as one attempt (time-gap fallback)', () => {
    const cwd = makeTempDir();
    const sid = 'package-gap';
    const input = failingInput(cwd, sid);
    const key = errorSeriesKey('Bash', input.tool_input, input.error).key;
    const statePath = sessionStatePath(cwd, sid);
    mkdirSync(join(cwd, '.omc', 'state', 'sessions', sid), { recursive: true });
    const seed = (packageTs) => writeFileSync(statePath, JSON.stringify({
      version: 2,
      tool_name: 'Bash',
      error: 'Tool execution failed (details omitted for privacy).',
      timestamp: new Date().toISOString(),
      retry_count: 1,
      signature_hash: 'seeded',
      path_hash: null,
      error_key: key,
      package_key: null,
      package_ts: packageTs,
      nudge_sent: 0,
      end_sent: 0,
    }, null, 2));
    seed(Date.now() + 3600000); // far future: the delta stays within the gap
    const same = runHook(input, { OMC_JEV_FAILURE_SERIES: '1' });
    expect(String(same.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    expect(readState(cwd, sid).retry_count).toBe(1);
    seed(Date.now() - 5000); // past the gap: a new attempt
    const next = runHook(input, { OMC_JEV_FAILURE_SERIES: '1' });
    expect(readState(cwd, sid).retry_count).toBe(2);
    expect(String(next.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
  }, 30000);

  it('keeps counting a repeat more than one minute after the last one (the window is 30 minutes)', () => {
    const cwd = makeTempDir();
    const sid = 'window-minute';
    const input = failingInput(cwd, sid);
    seedSeriesState(cwd, sid, {
      retry_count: 2,
      error_key: errorSeriesKey('Bash', input.tool_input, input.error).key,
      timestamp: new Date(Date.now() - 61 * 1000).toISOString(),
    });
    const out = runHook(input);
    expect(String(out.hookSpecificOutput?.additionalContext ?? '')).toContain('[OMC FAILURE SERIES]');
    expect(readState(cwd, sid).retry_count).toBe(3);
  });

  it('starts a new series after 30 minutes without a failure of the same signature', () => {
    const cwd = makeTempDir();
    const sid = 'window-30min';
    const input = failingInput(cwd, sid);
    seedSeriesState(cwd, sid, {
      retry_count: 3,
      error_key: errorSeriesKey('Bash', input.tool_input, input.error).key,
      timestamp: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
      nudge_sent: 1,
    });
    const out = runHook(input);
    expect(String(out.hookSpecificOutput?.additionalContext ?? '')).not.toContain('OMC FAILURE SERIES');
    expect(readState(cwd, sid)).toMatchObject({ retry_count: 1, nudge_sent: 0 });
  });

  it('keeps the series state under the 4 KiB limit (pathologically long tool name)', () => {
    const cwd = makeTempDir();
    const sid = 'state-limit';
    runHook(failingInput(cwd, sid, { tool_name: 'B'.repeat(5000) }), { OMC_JEV_FAILURE_SERIES: '1' });
    const statePath = sessionStatePath(cwd, sid);
    const size = statSync(statePath).size;
    expect(size).toBeLessThanOrEqual(4096);
    const state = readState(cwd, sid); // parseable
    expect(state.version).toBe(2);
  });

  it('honors the threshold overrides end to end', async () => {
    const cwd = makeTempDir();
    const sid = 'thresholds';
    const env = { OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_NUDGE: '2', OMC_JEV_FAILURE_SERIES_FINAL: '3' };
    const outputs = [];
    for (let i = 1; i <= 3; i++) {
      if (i > 1) await sleep(2100);
      outputs.push(runHook(failingInput(cwd, sid), env));
    }
    const texts = outputs.map((o) => String(o.hookSpecificOutput?.additionalContext ?? ''));
    expect(texts[0]).not.toContain('OMC FAILURE SERIES');
    expect(texts[1]).toContain('[OMC FAILURE SERIES]');
    expect(texts[2]).toContain('[OMC FAILURE SERIES: FINAL]');
  }, 40000);
});

describe('post-tool-use-failure.mjs stuck-report line (OMC_REPORT_STUCK=1)', () => {
  it('adds the report_stuck line to the final state of a series only with the switch', () => {
    const finalText = (extraEnv, sid) => {
      const cwd = makeTempDir();
      const env = { OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_FINAL: '2', ...extraEnv };
      let last;
      for (let i = 1; i <= 2; i++) {
        const transcript = writeTranscript(cwd, `resp-${sid}-${i}.jsonl`, 1); // one model response per call
        last = runHook(failingInput(cwd, sid, { transcript_path: transcript }), env);
      }
      return String(last.hookSpecificOutput?.additionalContext ?? '');
    };
    const on = finalText({ OMC_REPORT_STUCK: '1' }, 'stuck-on');
    expect(on).toContain('[OMC FAILURE SERIES: FINAL]');
    expect(on).toContain('If you are stuck, call report_stuck with a category.');
    const off = finalText({ OMC_REPORT_STUCK: '' }, 'stuck-off');
    expect(off).toContain('[OMC FAILURE SERIES: FINAL]');
    expect(off).not.toContain('report_stuck');
  }, 40000);
});

describe('callKey (the key of a successful call)', () => {
  it('keys the tool name too: two tools with one input get two keys', () => {
    const input = { file_path: '/p/a.txt' };
    expect(callKey('Read', input)).not.toBe(callKey('Grep', input));
    expect(callKey('Read', input)).toBe(callKey('Read', { file_path: '/p/a.txt' }));
  });
});

describe('clearFailureSeriesOnSuccess (a successful call ends its series)', () => {
  it('removes the series when the successful call has the key of the failing call; a repeat starts over', async () => {
    const cwd = makeTempDir();
    const sid = 'success-clears';
    const statePath = sessionStatePath(cwd, sid);
    const fail = (command) => runHook(failingInput(cwd, sid, { tool_input: { command }, error: 'Exit code 1' }), { OMC_JEV_FAILURE_SERIES: '1' });
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = '';
    try {
      fail('npm test');
      expect(existsSync(statePath)).toBe(true);
      await clearFailureSeriesOnSuccess(cwd, sid, 'Bash', { command: 'npm run lint' });
      expect(existsSync(statePath)).toBe(true); // another command leaves the series
      await clearFailureSeriesOnSuccess(cwd, sid, 'Bash', { command: 'npm test' });
      expect(existsSync(statePath)).toBe(false);
      fail('npm test');
      expect(readState(cwd, sid).retry_count).toBe(1); // the next failure starts a new series
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('ends only the series of the successful call; the other alternating series keeps counting', async () => {
    const cwd = makeTempDir();
    const sid = 'alternating-clear';
    const fail = (command, n) => runHook(failingInput(cwd, sid, { tool_input: { command }, error: 'Exit code 2', transcript_path: writeTranscript(cwd, 'clear-alt.jsonl', n) }), { OMC_JEV_FAILURE_SERIES: '1' });
    const text = (out) => String(out.hookSpecificOutput?.additionalContext ?? '');
    const keyA = callKey('Bash', { command: 'make a' });
    const keyB = callKey('Bash', { command: 'make b' });
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = '';
    try {
      fail('make a', 1);
      fail('make b', 2);
      fail('make a', 3);
      await clearFailureSeriesOnSuccess(cwd, sid, 'Bash', { command: 'make a' });
      const state = readState(cwd, sid);
      const list = [state, ...(state.series ?? [])];
      expect(list.some((e) => e.call_key === keyA)).toBe(false);
      expect(list.find((e) => e.call_key === keyB)).toMatchObject({ retry_count: 1 });
      fail('make b', 4);
      fail('make a', 5);
      expect(text(fail('make b', 6))).toContain('[OMC FAILURE SERIES]');
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });
});

describe('the recent series list (alternating commands, corrupted state)', () => {
  it('counts each of two alternating commands to its own threshold', () => {
    const cwd = makeTempDir();
    const sid = 'alternating';
    const commands = ['make a', 'make b', 'make a', 'make b', 'make a'];
    const texts = commands.map((command, i) => String(runHook(failingInput(cwd, sid, { tool_input: { command }, error: 'Exit code 2', transcript_path: writeTranscript(cwd, 'alt.jsonl', i + 1) }), { OMC_JEV_FAILURE_SERIES: '1' }).hookSpecificOutput?.additionalContext ?? ''));
    expect(texts[3]).not.toContain('OMC FAILURE SERIES');
    expect(texts[4]).toContain('[OMC FAILURE SERIES]');
  });

  it('a corrupted series list does not stop the series from counting', () => {
    const cwd = makeTempDir();
    const sid = 'corrupt-list';
    const input = failingInput(cwd, sid);
    seedSeriesState(cwd, sid, { retry_count: 2, error_key: errorSeriesKey('Bash', input.tool_input, input.error).key, series: [null, 5, { error_key: 3 }, 'x'] });
    const out = runHook(input, { OMC_JEV_FAILURE_SERIES: '1' });
    expect(String(out.hookSpecificOutput?.additionalContext ?? '')).toContain('[OMC FAILURE SERIES]');
    expect(readState(cwd, sid)).toMatchObject({ version: 2, retry_count: 3 });
  });

  it('a 5000-character tool name is cut in the state, yet a repeat of the call still counts', () => {
    const cwd = makeTempDir();
    const sid = 'long-name';
    const tool_name = 'L'.repeat(5000);
    const first = failingInput(cwd, sid, { tool_name, tool_input: { command: 'make a' }, error: 'Exit code 2', transcript_path: writeTranscript(cwd, 'long-1.jsonl', 1) });
    const second = failingInput(cwd, sid, { tool_name, tool_input: { command: 'make a' }, error: 'Exit code 2', transcript_path: writeTranscript(cwd, 'long-2.jsonl', 2) });
    runHook(first, { OMC_JEV_FAILURE_SERIES: '1' });
    runHook(second, { OMC_JEV_FAILURE_SERIES: '1' });
    expect(readState(cwd, sid)).toMatchObject({ retry_count: 2 });
  });
});
