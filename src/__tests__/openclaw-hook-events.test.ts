/**
 * OpenClaw wake from the script hooks. With OMC_OPENCLAW=1 each of the six events the TypeScript bridge sends
 * (session-start, keyword-detector, stop, ask-user-question, pre-tool-use, post-tool-use) reaches the gateway through
 * the shared wake function, sent by a detached process, and the hook answers without waiting for the gateway.
 * With OpenClaw off nothing is sent and no sender process is started.
 * The gateway is a fake command in PATH that appends a line to a log file.
 */
import { execFileSync, spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  recordIdleNotificationSent,
  recordRepoStateSent,
  shouldSendIdleNotification,
  shouldWakeOpenClawOnStop,
} from '../hooks/persistent-mode/index.js';

const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'PATH', 'NODE_OPTIONS',
  'OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'OMC_OPENCLAW_DEBUG', 'OMC_OPENCLAW_TEST_LOG', 'OMC_OPENCLAW_TEST_PROCS',
  'OMC_ENABLE_TOOLS', 'OMC_HOME', 'OMC_STATE_DIR',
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
    execFileSync('git', ['init', '-q'], { cwd: tempRoot });
    const home = join(tempRoot, 'home');
    const bin = join(tempRoot, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    logPath = join(tempRoot, 'gateway.log');
    procsPath = join(tempRoot, 'started.log');
    // Fake gateway: records each wake. A real claude, codex, tmux or docker must not be reached.
    writeFileSync(join(bin, 'omc-brama-test'), '#!/bin/sh\necho "wake $*" >> "$OMC_OPENCLAW_TEST_LOG"\nexit 0\n');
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
    return existsSync(logPath) ? readFileSync(logPath, 'utf-8').split('\n').filter((line) => line.startsWith('wake')) : [];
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

  it('DISABLE_OMC and OMC_SKIP_HOOKS answer continue with exit 0 from the pre-tool-use hook', () => {
    for (const off of [{ DISABLE_OMC: '1' }, { OMC_SKIP_HOOKS: 'pre-tool-use' }]) {
      const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs')], {
        input: JSON.stringify({ cwd: tempRoot, session_id: 'oc-skip', tool_name: 'Read', tool_input: { file_path: 'a.txt' } }),
        cwd: tempRoot,
        env: { ...process.env, PLUGIN_ROOT: '', ...off },
        encoding: 'utf-8',
        timeout: 60_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('{"continue":true}');
    }
  });

  it('two stops with the same repo state and an empty backlog wake OpenClaw once', async () => {
    writeFileSync(join(tempRoot, 'bin', 'gh'), '#!/bin/sh\necho "[]"\nexit 0\n');
    chmodSync(join(tempRoot, 'bin', 'gh'), 0o755);
    execFileSync('git', ['init', '-q'], { cwd: tempRoot });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/repo.git'], { cwd: tempRoot });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: tempRoot });

    runHook('persistent-mode.mjs', { session_id: 'oc-stop-dedupe' });
    await waitForWake(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    runHook('persistent-mode.mjs', { session_id: 'oc-stop-dedupe' });
    await new Promise((resolve) => setTimeout(resolve, 1000));

    expect(wakeLines()).toHaveLength(1);
  }, 30_000);

  it('with OMC_OPENCLAW_DEBUG=1 the sender appends its debug lines to the OMC state log', async () => {
    const stateDir = join(tempRoot, 'omc-state');
    process.env.OMC_STATE_DIR = stateDir;
    process.env.OMC_OPENCLAW_DEBUG = '1';
    const readLog = (): string => {
      const found = existsSync(stateDir)
        ? readdirSync(stateDir, { recursive: true }).find((entry) => String(entry).endsWith('openclaw-wake.log'))
        : undefined;
      return found === undefined ? '' : readFileSync(join(stateDir, String(found)), 'utf-8');
    };

    runHook('keyword-detector.mjs', HOOK_CASES[1].payload);
    const deadline = Date.now() + 15_000;
    while (!readLog().includes('[openclaw] wake keyword-detector') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(readLog()).toContain('[openclaw] wake keyword-detector');
  }, 30_000);

  it('an unreadable secret store keeps the prompt out of the gateway call', async () => {
    const omcHome = join(tempRoot, 'omc-home');
    mkdirSync(join(omcHome, 'secrets'), { recursive: true });
    writeFileSync(join(omcHome, 'secrets', 'store.json'), '{"entries": [');
    process.env.OMC_HOME = omcHome;
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    enableEvents('omc-brama-test {{prompt}}');

    runHook('keyword-detector.mjs', HOOK_CASES[1].payload);
    await waitForWake(1);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(wakeLines()).toHaveLength(1);
    expect(readFileSync(logPath, 'utf-8')).not.toContain('ralph fix the build');
  }, 30_000);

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

describe('idle notification cooldown with the OpenClaw stop wake', () => {
  type RepoState = NonNullable<Parameters<typeof shouldSendIdleNotification>[2]>;
  const open = { signature: 'sig-open', backlogZero: false } as RepoState;
  const zero = { signature: 'sig-zero', backlogZero: true } as RepoState;
  const sessionId = 'oc-idle-cooldown';
  let tempRoot = '';
  let stateDir = '';
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'openclaw-idle-cooldown-'));
    stateDir = join(tempRoot, 'state');
    mkdirSync(stateDir, { recursive: true });
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function storedRecord(): Record<string, unknown> {
    return JSON.parse(readFileSync(join(stateDir, 'sessions', sessionId, 'idle-notif-cooldown.json'), 'utf-8'));
  }

  it('a stop wake does not hold the regular idle notification', () => {
    recordRepoStateSent(stateDir, sessionId, open);

    expect(storedRecord()).toEqual({ repoSignature: 'sig-open', backlogZero: false });
    expect(shouldSendIdleNotification(stateDir, sessionId, open)).toBe(true);
  });

  it('after a regular notification the next stop with the same repo state does not send', () => {
    recordIdleNotificationSent(stateDir, sessionId, open);
    expect(shouldSendIdleNotification(stateDir, sessionId, open)).toBe(false);

    recordRepoStateSent(stateDir, sessionId, open);

    expect(storedRecord()).toMatchObject({ repoSignature: 'sig-open', backlogZero: false, lastSentAt: expect.any(String) });
    expect(shouldSendIdleNotification(stateDir, sessionId, open)).toBe(false);
  });

  it('a regular notification keeps the repo state, and the next stop with a zero backlog stays silent', () => {
    recordIdleNotificationSent(stateDir, sessionId, zero);

    expect(storedRecord()).toMatchObject({ repoSignature: 'sig-zero', backlogZero: true });
    expect(shouldWakeOpenClawOnStop(stateDir, sessionId, zero)).toBe(false);
    expect(shouldSendIdleNotification(stateDir, sessionId, zero)).toBe(false);
  });
});
