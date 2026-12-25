/**
 * OpenClaw wake from the script hooks. With OMC_OPENCLAW=1 each of the six events the TypeScript bridge sends
 * (session-start, keyword-detector, stop, ask-user-question, pre-tool-use, post-tool-use) reaches the gateway through
 * the shared wake function, sent by a detached process, and the hook answers without waiting for the gateway.
 * With OpenClaw off nothing is sent and no sender process is started.
 * The gateway is a fake command in PATH that appends a line to a log file.
 */
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'PATH', 'NODE_OPTIONS',
  'OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'OMC_OPENCLAW_TEST_LOG', 'OMC_OPENCLAW_TEST_PROCS',
] as const;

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

const isSender = (script: string): boolean => script.endsWith('openclaw-wake-send.mjs');

describe('OpenClaw wake from the script hooks', () => {
  let tempRoot = '';
  let logPath = '';
  let procsPath = '';
  let probeUrl = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tempRoot = mkdtempSync(join(tmpdir(), 'openclaw-hook-events-'));
    const home = join(tempRoot, 'home');
    const bin = join(tempRoot, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    logPath = join(tempRoot, 'gateway.log');
    procsPath = join(tempRoot, 'started.log');
    // Fake gateway: records each wake. A real claude, codex, tmux or docker must not be reached.
    writeFileSync(join(bin, 'omc-brama-test'), '#!/bin/sh\necho wake >> "$OMC_OPENCLAW_TEST_LOG"\nexit 0\n');
    chmodSync(join(bin, 'omc-brama-test'), 0o755);
    for (const name of ['claude', 'codex', 'tmux', 'docker']) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, name), 0o755);
    }
    // Probe loaded into every node process the hooks start: it records the script each process runs.
    const probe = join(tempRoot, 'probe.mjs');
    writeFileSync(probe, [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.OMC_OPENCLAW_TEST_PROCS, (process.argv[1] ?? '') + '\\n');",
    ].join('\n'));
    probeUrl = pathToFileURL(probe).href;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    delete process.env.CLAUDECODE;
    process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
    process.env.OMC_OPENCLAW_TEST_LOG = logPath;
    process.env.OMC_OPENCLAW_TEST_PROCS = procsPath;
    process.env.OMC_OPENCLAW = '1';
    enableEvents();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function enableEvents(command = 'omc-brama-test'): void {
    const configPath = join(tempRoot, 'omc_config.openclaw.json');
    const hooks = Object.fromEntries(
      HOOK_CASES.map(({ event }) => [event, { gateway: 'brama', instruction: 'wake', enabled: true }]),
    );
    writeFileSync(configPath, JSON.stringify({
      enabled: true,
      gateways: { brama: { type: 'command', command, timeout: 5000 } },
      hooks,
    }));
    process.env.OMC_OPENCLAW_CONFIG = configPath;
  }

  function runHook(script: string, payload: Record<string, unknown>): { stdout: string; ms: number } {
    const started = Date.now();
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', script)], {
      input: JSON.stringify({ cwd: tempRoot, ...payload }),
      cwd: tempRoot,
      env: { ...process.env, NODE_OPTIONS: `--import=${probeUrl}` },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    const ms = Date.now() - started;
    expect(result.error).toBeUndefined();
    return { stdout: result.stdout, ms };
  }

  function wakeLines(): string[] {
    return existsSync(logPath) ? readFileSync(logPath, 'utf-8').split('\n').filter((line) => line === 'wake') : [];
  }

  function startedScripts(): string[] {
    return existsSync(procsPath) ? readFileSync(procsPath, 'utf-8').split('\n').filter(Boolean) : [];
  }

  async function waitForWake(count: number, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (wakeLines().length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  for (const { event, script, payload } of HOOK_CASES) {
    it(`the ${event} hook wakes the OpenClaw gateway once`, async () => {
      runHook(script, payload);
      await waitForWake(1);
      // A second wake would arrive after the first; give the detached sender time to show one.
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(startedScripts().filter(isSender)).toHaveLength(1);
      expect(wakeLines()).toHaveLength(1);
    }, 30_000);
  }

  it('a gateway that sleeps 5 s does not hold the hook', () => {
    enableEvents('sleep 5');

    const { ms } = runHook('keyword-detector.mjs', HOOK_CASES[1].payload);

    expect(ms).toBeLessThan(3000);
  });

  it('sends nothing and starts no sender process when OpenClaw is off', async () => {
    delete process.env.OMC_OPENCLAW;

    for (const { script, payload } of HOOK_CASES) {
      runHook(script, payload);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(startedScripts().filter(isSender)).toHaveLength(0);
    expect(wakeLines()).toHaveLength(0);
  });
});
