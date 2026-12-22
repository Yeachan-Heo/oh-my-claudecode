import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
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

describe('context-guard-stop safe recovery messaging (issue #1373)', () => {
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

  it('blocks high-context stops with explicit compact-first recovery advice', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%

    const out = runContextGuardStop({
      session_id: `session-${Date.now()}`,
      transcript_path: transcriptPath,
      cwd: tempDir,
      stop_reason: 'normal',
    });

    expect(out.decision).toBe('block');
    expect(String(out.reason)).toContain('Run /compact immediately');
    expect(String(out.reason)).toContain('.omc/state');
    expect(out.continue).toBeUndefined();
  });

  it('blocks using HUD cache when transcript and hook payload omit context_window', () => {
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

    expect(out.decision).toBe('block');
    expect(String(out.reason)).toContain('Run /compact immediately');
    expect(out.continue).toBeUndefined();
  });

  it('skips only the exact context-guard-stop token without consuming a block (#5359)', () => {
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
    })).toEqual({ continue: true, suppressOutput: true });

    const active = runContextGuardStopWithEnv(input, {
      ...env, OMC_SKIP_HOOKS: 'context-guard-stop-other',
    });
    expect(active.decision).toBe('block');
    expect(active.reason).toContain('threshold: 75%');
    expect(active.reason).toContain('Block 1/2');
  });

  it.each(['abc', '', '0', '-5', '150', '95', '7.5'])(
    'falls back to the default threshold when OMC_CONTEXT_GUARD_THRESHOLD is %j',
    (threshold) => {
      writeTranscriptWithContext(transcriptPath, 1000, 850); // 85%

      const out = runContextGuardStopWithEnv(
        {
          session_id: `session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          transcript_path: transcriptPath,
          cwd: tempDir,
          stop_reason: 'normal',
        },
        { OMC_CONTEXT_GUARD_THRESHOLD: threshold },
      );

      expect(out.decision).toBe('block');
      expect(String(out.reason)).toContain('threshold: 75%');
      expect(out.continue).toBeUndefined();
    },
  );

  it('honors a valid OMC_CONTEXT_GUARD_THRESHOLD override', () => {
    writeTranscriptWithContext(transcriptPath, 1000, 650); // 65%

    const out = runContextGuardStopWithEnv(
      {
        session_id: `session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        transcript_path: transcriptPath,
        cwd: tempDir,
        stop_reason: 'normal',
      },
      { OMC_CONTEXT_GUARD_THRESHOLD: '60' },
    );

    expect(out.decision).toBe('block');
    expect(String(out.reason)).toContain('threshold: 60%');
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
    expect(out.suppressOutput).toBe(true);
  });

  it('ignores invalid session_id values when tracking block retries', () => {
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

    expect(first.decision).toBe('block');
    expect(second.decision).toBe('block');
    expect(String(first.reason)).toContain('(Block 1/2)');
    expect(String(second.reason)).toContain('(Block 1/2)');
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

    expect(out).toEqual({ continue: true, suppressOutput: true });
    expect(() => readFileSync(gitLogPath, 'utf-8')).toThrow();
  });
});
