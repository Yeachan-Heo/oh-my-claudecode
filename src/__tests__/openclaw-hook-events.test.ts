/**
 * OpenClaw wake from the script hooks. With OMC_OPENCLAW=1 each of the six events the TypeScript bridge sends
 * (session-start, keyword-detector, stop, ask-user-question, pre-tool-use, post-tool-use) reaches the gateway
 * through the shared wake function; with OpenClaw off nothing is sent and nothing extra is loaded.
 * The gateway is a fake command in PATH that appends a line to a log file.
 */
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'PATH', 'OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'OMC_S5959N2_LOG'] as const;

const HOOK_CASES = [
  { event: 'session-start', script: 'session-start.mjs', payload: { session_id: 'oc-session-start', source: 'startup' } },
  { event: 'keyword-detector', script: 'keyword-detector.mjs', payload: { session_id: 'oc-keyword', prompt: 'ralph fix the build' } },
  { event: 'stop', script: 'persistent-mode.mjs', payload: { session_id: 'oc-stop' } },
  {
    event: 'ask-user-question',
    script: 'pre-tool-enforcer.mjs',
    payload: { session_id: 'oc-ask', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which branch?' }] } },
  },
  { event: 'pre-tool-use', script: 'pre-tool-enforcer.mjs', payload: { session_id: 'oc-pre', tool_name: 'Read', tool_input: { file_path: 'a.txt' } } },
  { event: 'post-tool-use', script: 'post-tool-verifier.mjs', payload: { session_id: 'oc-post', tool_name: 'Read', tool_input: { file_path: 'a.txt' }, tool_response: 'text' } },
] as const;

describe('OpenClaw wake from the script hooks', () => {
  let tempRoot = '';
  let logPath = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tempRoot = mkdtempSync(join(tmpdir(), 'openclaw-hook-events-'));
    const home = join(tempRoot, 'home');
    const bin = join(tempRoot, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    logPath = join(tempRoot, 'gateway.log');
    // Fake gateway: records each wake. A real claude, codex, tmux or docker must not be reached.
    writeFileSync(join(bin, 'omc-brama-test'), '#!/bin/sh\necho wake >> "$OMC_OPENCLAW_TEST_LOG"\nexit 0\n');
    chmodSync(join(bin, 'omc-brama-test'), 0o755);
    for (const name of ['claude', 'codex', 'tmux', 'docker']) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, name), 0o755);
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    delete process.env.CLAUDECODE;
    process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
    process.env.OMC_OPENCLAW_TEST_LOG = logPath;
    process.env.OMC_OPENCLAW = '1';
    enableEvents();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    delete process.env.OMC_OPENCLAW_TEST_LOG;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function enableEvents(): void {
    const configPath = join(tempRoot, 'omc_config.openclaw.json');
    const hooks = Object.fromEntries(
      HOOK_CASES.map(({ event }) => [event, { gateway: 'brama', instruction: 'wake', enabled: true }]),
    );
    writeFileSync(configPath, JSON.stringify({
      enabled: true,
      gateways: { brama: { type: 'command', command: 'omc-brama-test', timeout: 5000 } },
      hooks,
    }));
    process.env.OMC_OPENCLAW_CONFIG = configPath;
  }

  function runHook(script: string, payload: Record<string, unknown>): string {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', script)], {
      input: JSON.stringify({ cwd: tempRoot, ...payload }),
      cwd: tempRoot,
      env: process.env,
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(result.error).toBeUndefined();
    return result.stdout;
  }

  function wakeLines(): string[] {
    return existsSync(logPath) ? readFileSync(logPath, 'utf-8').split('\n').filter((line) => line === 'wake') : [];
  }

  for (const { event, script, payload } of HOOK_CASES) {
    it(`the ${event} hook wakes the OpenClaw gateway once`, () => {
      runHook(script, payload);

      expect(wakeLines()).toHaveLength(1);
    });
  }

  it('sends nothing and loads nothing extra when OpenClaw is off', () => {
    delete process.env.OMC_OPENCLAW;

    for (const { script, payload } of HOOK_CASES) {
      runHook(script, payload);
    }

    expect(wakeLines()).toHaveLength(0);
  });
});
