import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'context-guard-stop.mjs');

function runContextGuardStop(input: Record<string, unknown>): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    timeout: 5000,
    env: { ...process.env, NODE_ENV: 'test' },
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function runContextGuardStopWithEnv(
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    timeout: 5000,
    env: { ...process.env, NODE_ENV: 'test', ...env },
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function writeTranscriptWithContext(filePath: string, contextWindow: number, inputTokens: number): void {
  const line = JSON.stringify({
    usage: { context_window: contextWindow, input_tokens: inputTokens },
    context_window: contextWindow,
    input_tokens: inputTokens,
  });
  writeFileSync(filePath, `${line}\n`, 'utf-8');
}
function writeTranscriptWithoutContext(filePath: string, inputTokens: number): void {
  const line = JSON.stringify({
    message: {
      usage: {
        input_tokens: inputTokens,
        output_tokens: 10,
      },
    },
  });
  writeFileSync(filePath, `${line}\n`, 'utf-8');
}

const CONTINUE = { continue: true, suppressOutput: true };

function noticeAt(percent: number): { continue: true; systemMessage: string } {
  return {
    continue: true,
    systemMessage: `[OMC] Context at ${percent}%. You can run /compact now; the session continues either way.`,
  };
}

describe('context-guard-stop context notice (issue #1373)', () => {
  let tempDir: string;
  let transcriptPath: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(homedir(), 'context-guard-stop-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    transcriptPath = join(tempDir, 'transcript.jsonl');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  it('shows a notice at the threshold as systemMessage, without a block', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%

    const out = runContextGuardStop({
      session_id: `session-${Date.now()}`,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: 'normal',
    });

    expect(out).toEqual(noticeAt(85));
    expect(out.decision).toBeUndefined();
    expect(String(out.systemMessage)).not.toContain('Run /compact immediately');
  });

  it('shows the notice once per session: the second Stop shows nothing', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%
    const input = {
      session_id: `session-once-${Date.now()}`,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: 'normal',
    };

    expect(runContextGuardStop(input)).toEqual(noticeAt(85));
    expect(runContextGuardStop(input)).toEqual(CONTINUE);
  });

  it('a content rule block wins over the notice, and the notice waits for the next Stop', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%
    mkdirSync(join(tempDir, '.omc', 'rules'), { recursive: true });
    writeFileSync(
      join(tempDir, '.omc', 'rules', 'verify.md'),
      "---\ncondition: 'should work'\non: final-text\n---\nShow the evidence that it works.\n",
      'utf-8',
    );
    const input = {
      session_id: `session-content-${Date.now()}`,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: 'normal',
      last_assistant_message: 'This should work now.',
    };
    const env = { CLAUDE_PLUGIN_ROOT: process.cwd(), OMC_CONTENT_RULES: '1' };

    const first = runContextGuardStopWithEnv(input, env);
    expect(first.decision).toBe('block');
    expect(String(first.reason)).toContain('Show the evidence that it works.');
    expect(first.systemMessage).toBeUndefined();

    expect(runContextGuardStopWithEnv(input, env)).toEqual(noticeAt(85));
  });

  it('removes guard files older than 30 days, keeps recent ones and the current session file', () => {
    const guardDir = join(tempDir, 'projects', '.omc-guards');
    mkdirSync(guardDir, { recursive: true });
    const oldFile = join(guardDir, 'context-guard-old.json');
    const newFile = join(guardDir, 'context-guard-new.json');
    writeFileSync(oldFile, JSON.stringify({ noticeShown: true }), 'utf-8');
    writeFileSync(newFile, JSON.stringify({ noticeShown: true }), 'utf-8');
    const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, thirtyOneDaysAgo, thirtyOneDaysAgo);
    writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%
    const sessionId = `session-prune-${Date.now()}`;

    const out = runContextGuardStopWithEnv(
      {
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: tempDir,
        stop_reason: 'normal',
      },
      { CLAUDE_CONFIG_DIR: tempDir },
    );

    expect(out).toEqual(noticeAt(85));
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(newFile)).toBe(true);
    expect(existsSync(join(guardDir, `context-guard-${sessionId}.json`))).toBe(true);
  });

  it('shows the notice from the HUD cache when transcript and hook payload omit context_window', () => {
    const sessionId = `hud-stop-${Date.now()}`;
    writeTranscriptWithoutContext(transcriptPath, 10);
    const cacheDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'hud-stdin-cache.json'),
      JSON.stringify({
        cwd: tempDir,
        context_window: {
          used_percentage: 80,
          context_window_size: 1000,
          current_usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      }),
      'utf-8',
    );

    const out = runContextGuardStopWithEnv(
      {
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: tempDir,
        stop_reason: 'normal',
      },
      {
        CLAUDE_PLUGIN_ROOT: process.cwd(),
        OMC_CONTEXT_GUARD_THRESHOLD: '75',
      },
    );

    expect(out).toEqual(noticeAt(80));
  });

  it('skips only the exact context-guard-stop token without consuming the notice (#5359)', () => {
    writeFileSync(join(tempDir, 'settings.json'), JSON.stringify({
      omcHud: {
        thresholds: { contextWarning: 100, contextCompactSuggestion: 100, contextCritical: 100 },
        contextLimitWarning: { threshold: 100, autoCompact: false },
      },
    }));
    const input = {
      hook_event_name: 'Stop',
      session_id: 'probe',
      cwd: tempDir,
      context_window: { used_percentage: 80, context_window_size: 200000 },
    };
    const env = { CLAUDE_CONFIG_DIR: tempDir, DISABLE_OMC: '', OMC_CONTEXT_GUARD_THRESHOLD: '100' };
    expect(runContextGuardStopWithEnv(input, {
      ...env, OMC_SKIP_HOOKS: 'workflow-drift-guard, context-guard-stop ',
    })).toEqual(CONTINUE);

    const active = runContextGuardStopWithEnv(input, {
      ...env, OMC_SKIP_HOOKS: 'context-guard-stop-other',
    });
    expect(active.decision).toBeUndefined();
    expect(String(active.systemMessage)).toContain('Context at 80%');
  });

  it.each(['abc', '', '0', '-5', '150', '95', '7.5'])(
    'falls back to the default threshold (75%) when OMC_CONTEXT_GUARD_THRESHOLD is %j',
    (threshold) => {
      writeTranscriptWithContext(transcriptPath, 1000, 800); // 80%

      const out = runContextGuardStopWithEnv(
        {
          session_id: `session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          transcript_path: transcriptPath,
          cwd: tempDir,
          stop_reason: 'normal',
        },
        { OMC_CONTEXT_GUARD_THRESHOLD: threshold },
      );

      expect(out).toEqual(noticeAt(80));
    },
  );

  it('honors a valid OMC_CONTEXT_GUARD_THRESHOLD override', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 650); // 65%

    const below = runContextGuardStopWithEnv(
      {
        session_id: `session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        transcript_path: transcriptPath,
        cwd: tempDir,
        stop_reason: 'normal',
      },
      { OMC_CONTEXT_GUARD_THRESHOLD: '70' },
    );
    expect(below).toEqual(CONTINUE);

    const above = runContextGuardStopWithEnv(
      {
        session_id: `session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        transcript_path: transcriptPath,
        cwd: tempDir,
        stop_reason: 'normal',
      },
      { OMC_CONTEXT_GUARD_THRESHOLD: '60' },
    );
    expect(above).toEqual(noticeAt(65));
  });

  it.each([
    ['context_limit', 'context_limit'],
    ['user abort', 'user_cancel'],
  ])('shows nothing for a %s stop at 85 percent', (_label, stopReason) => {
    writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%

    const out = runContextGuardStop({
      session_id: `session-${stopReason}-${Date.now()}`,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: stopReason,
    });

    expect(out).toEqual(CONTINUE);
  });

  it('fails open at critical context exhaustion to avoid stop-hook deadlock', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 960); // 96%

    const out = runContextGuardStop({
      session_id: `session-${Date.now()}`,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: 'end_turn',
    });

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toBeUndefined();
    expect(out.suppressOutput).toBe(true);
  });

  it('shows no notice for an invalid session_id, since the notice cannot be remembered', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%
    const invalidSessionId = '../../bad-session-id';

    const first = runContextGuardStop({
      session_id: invalidSessionId,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: 'normal',
    });

    const second = runContextGuardStop({
      session_id: invalidSessionId,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: 'normal',
    });

    expect(first).toEqual(CONTINUE);
    expect(second).toEqual(CONTINUE);
  });

  it('skips git worktree probing in non-git directories without a local .git marker', () => {
    const missingTranscriptPath = join(tempDir, 'missing-transcript.jsonl');
    const fakeBinDir = join(tempDir, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    const gitLogPath = join(tempDir, 'git-invocations.log');

    writeFileSync(
      join(fakeBinDir, 'git'),
      '#!/usr/bin/env node\n' +
      'require("fs").appendFileSync(process.env.OMC_FAKE_GIT_LOG, process.argv.slice(2).join(" ") + "\\n");\n' +
      'process.exit(1);\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakeBinDir, 'git.cmd'),
      '@echo off\r\nnode "%~dp0\\git" %*\r\n',
    );

    const out = runContextGuardStopWithEnv(
      {
        session_id: `session-${Date.now()}`,
        transcript_path: missingTranscriptPath,
        cwd: tempDir,
        stop_reason: 'normal',
      },
      {
        PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ''}`,
        OMC_FAKE_GIT_LOG: gitLogPath,
      },
    );

    expect(out).toEqual(CONTINUE);
    expect(() => readFileSync(gitLogPath, 'utf-8')).toThrow();
  });
});
