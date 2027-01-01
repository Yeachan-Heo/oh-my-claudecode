/**
 * Tests of the panel program of a remote worker. A fake ssh script first on PATH plays the host: it answers the short calls, stores each
 * file the leader sends in its sync, starts the agent, and runs the screen at once. The fake logs every call in order, so a test checks
 * what was started before what. Each test runs with HOME, USERPROFILE and OMC_HOME in a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { userSshHostsPath } from '../../lib/ssh-hosts.js';
import { runRemoteAttach } from '../remote-attach.js';
import { readRemoteLink } from '../remote-link.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';

const SKIP_ON_WINDOWS = process.platform === 'win32';
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'PATH',
  'OMC_WORKER_LAUNCH_ATTEMPT_ID',
  'FAKE_ATTACH_LOG',
  'FAKE_ATTACH_PROBE',
  'FAKE_ATTACH_DRAIN',
  'FAKE_ATTACH_ALIVE',
  'FAKE_ATTACH_ATTEMPT',
  'FAKE_ATTACH_DRAIN_ON_SCREEN',
  'FAKE_ATTACH_SCREEN_END',
  'FAKE_ATTACH_DROP',
] as const;
const TEAM = 'attach-team';
const WORKER = 'worker-2';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, 'instance-attach');
const HOST_ID = '6f1c2b3a-0000-4000-8000-000000000002';
const ATTEMPT = 'attempt-2';
const EXPECTED = 'attempt-old';
const TEST_MS = 20_000;

let base = '';
const saved = new Map<string, string | undefined>();

/**
 * The fake ssh. A call with -tt is the screen: it logs `screen` and ends. Any other call reads its request line, then logs the operation.
 * worker_sync sends its first state with no run, stores each file line on its last part, and sends a drained state once the drain file
 * exists; it logs `input_ended` when the leader closes its input.
 */
const FAKE_SSH = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  'const env = process.env;',
  'function log(text) {',
  "  fs.appendFileSync(env.FAKE_ATTACH_LOG, text + '\\n');",
  '}',
  "if (process.argv.includes('-tt')) {",
  "  log('screen');",
  "  if (env.FAKE_ATTACH_DRAIN_ON_SCREEN === '1') fs.writeFileSync(env.FAKE_ATTACH_DRAIN, '');",
  "  if (env.FAKE_ATTACH_SCREEN_END === undefined) setTimeout(() => process.exit(0), 50);",
  '  else {',
  '    const timer = setInterval(() => {',
  '      if (!fs.existsSync(env.FAKE_ATTACH_SCREEN_END)) return;',
  '      clearInterval(timer);',
  '      process.exit(0);',
  '    }, 20);',
  '  }',
  '} else {',
  '  let head;',
  "  let pending = '';",
  "  const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
  "  const reply = (value) => process.stdout.write(JSON.stringify(value) + '\\n', () => process.exit(0));",
  '  const state = (fields) => ({',
  "    event: 'state',",
  "    launch_attempt_id: fields.run > 0 ? env.FAKE_ATTACH_ATTEMPT : '',",
  "    head: '',",
  '    dirty: false,',
  '    now: new Date().toISOString(),',
  '    ...fields,',
  '  });',
  '  const onLine = (line) => {',
  "    if (line.event === 'file' && line.part === line.parts - 1) {",
  "      log('file ' + line.path);",
  "      send({ event: 'stored', path: line.path, sha256: line.sha256 });",
  '    }',
  '  };',
  '  const start = () => {',
  '    log(head.op);',
  "    if (head.op === 'worker_probe') return reply(JSON.parse(env.FAKE_ATTACH_PROBE));",
  "    if (head.op === 'worker_prepare') return reply({ event: 'prepared', worker_id: head.worker_id });",
  "    if (head.op === 'worker_start') {",
  "      if (head.expect_attempt_id !== undefined && env.FAKE_ATTACH_ALIVE === '0') return reply(state({ run: 0, alive: false, drained: false }));",
  '      return reply(state({ run: 1, alive: true, drained: false }));',
  '    }',
  "    if (head.op === 'worker_sync') {",
  '      send(state({ run: 0, alive: false, drained: false }));',
  '      const timer = setInterval(() => {',
  "        if (env.FAKE_ATTACH_DROP !== undefined && fs.existsSync(env.FAKE_ATTACH_DROP)) {",
  '          fs.rmSync(env.FAKE_ATTACH_DROP);',
  '          process.exit(1);',
  '        }',
  '        if (!fs.existsSync(env.FAKE_ATTACH_DRAIN)) return;',
  '        clearInterval(timer);',
  "        send(state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }));",
  '      }, 20);',
  '      return;',
  '    }',
  "    reply({ event: 'error', code: 'unsupported_op', message: 'the fake host does not know the operation' });",
  '  };',
  "  process.stdin.on('data', (chunk) => {",
  "    pending += chunk.toString('utf8');",
  "    for (let end = pending.indexOf('\\n'); end !== -1; end = pending.indexOf('\\n')) {",
  '      const text = pending.slice(0, end);',
  '      pending = pending.slice(end + 1);',
  '      if (head === undefined) {',
  '        head = JSON.parse(text);',
  '        start();',
  '      } else {',
  '        onLine(JSON.parse(text));',
  '      }',
  '    }',
  '  });',
  "  process.stdin.on('end', () => {",
  "    if (head !== undefined && head.op === 'worker_sync') log('input_ended');",
  '    process.exit(0);',
  '  });',
  '}',
  '',
].join('\n');

/** The calls the fake host logged, in order: an operation name, `file <path>`, `screen` or `input_ended`. */
function logLines(): string[] {
  const path = join(base, 'ssh.log');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '');
}

/** Waits until the fake host has logged `text`. */
async function untilLogHas(text: string): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if (logLines().includes(text)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the fake host did not log ${text}`);
}

/** Writes the leader's state of the team: one remote worker with its launch attempt, and the files the leader sends from it. */
function writeTeam(remote: boolean): void {
  const root = teamStateRoot(base, TEAM);
  for (const dir of ['tasks', 'mailbox', 'events', `workers/${WORKER}`]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(absPath(base, TeamPaths.config(TEAM)), JSON.stringify({
    instance_id: 'instance-attach',
    name: TEAM,
    task: 'attach',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    tmux_session: 'attach-session',
    workers: [{
      name: WORKER,
      index: 1,
      role: 'executor',
      worker_cli: 'claude',
      assigned_tasks: [],
      launch_attempt_id: ATTEMPT,
      worktree_path: join(base, 'worktree'),
      ...(remote ? { remote: { host: 'build', workspace: '/home/build/repo', worker_id: WORKER_ID } } : {}),
    }],
    created_at: new Date().toISOString(),
    next_task_id: 1,
  }, null, 2));
  writeFileSync(join(root, 'config.json'), `{"name":"${TEAM}"}\n`);
}

function writeSpec(overrides: Record<string, unknown> = {}): string {
  const path = join(base, 'remote.json');
  writeFileSync(path, JSON.stringify({
    host: 'build',
    host_id: HOST_ID,
    repo: base,
    team: TEAM,
    worker: WORKER,
    worker_id: WORKER_ID,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: 'a'.repeat(40),
    ...overrides,
  }));
  return path;
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-attach-')));
  const binDir = join(base, 'bin');
  mkdirSync(binDir);
  const fake = join(binDir, 'ssh');
  writeFileSync(fake, FAKE_SSH);
  chmodSync(fake, 0o755);
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OMC_HOME = base;
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
  delete process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID;
  delete process.env.FAKE_ATTACH_ALIVE;
  delete process.env.FAKE_ATTACH_DRAIN_ON_SCREEN;
  delete process.env.FAKE_ATTACH_SCREEN_END;
  delete process.env.FAKE_ATTACH_DROP;
  process.env.FAKE_ATTACH_LOG = join(base, 'ssh.log');
  process.env.FAKE_ATTACH_DRAIN = join(base, 'drain');
  process.env.FAKE_ATTACH_ATTEMPT = ATTEMPT;
  process.env.FAKE_ATTACH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 1, omc_version: 'test', host_id: HOST_ID, base: null, warnings: [] });
  mkdirSync(dirname(userSshHostsPath()), { recursive: true });
  writeFileSync(userSshHostsPath(), JSON.stringify([{ name: 'build', host: 'build.example.invalid' }]));
  writeTeam(true);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(SKIP_ON_WINDOWS)('runRemoteAttach', () => {
  it('starts the agent only after the first sync has stored the files, shows the screen, and ends with the run', async () => {
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(0);
    const lines = logLines();
    const lastFile = lines.reduce((last, line, index) => (line.startsWith('file ') ? index : last), -1);
    expect(lastFile).toBeGreaterThan(-1);
    expect(lines.indexOf('worker_probe')).toBeLessThan(lines.indexOf('worker_prepare'));
    expect(lines.indexOf('worker_prepare')).toBeLessThan(lines.indexOf('worker_sync'));
    expect(lastFile).toBeLessThan(lines.indexOf('worker_start'));
    expect(lines.indexOf('worker_start')).toBeLessThan(lines.indexOf('screen'));
    expect(lines).toContain('input_ended');
  }, TEST_MS);

  it('starts nothing when the host answers with another host id', async () => {
    process.env.FAKE_ATTACH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 1, omc_version: 'test', host_id: 'another-host', base: null, warnings: [] });

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(1);
    expect(logLines()).toEqual(['worker_probe']);
  }, TEST_MS);

  it('contacts no host when the worker of the team is not this remote worker', async () => {
    writeTeam(false);

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(1);
    expect(logLines()).toEqual([]);
  }, TEST_MS);

  it('ends the link and shows no screen when the expected agent is not running', async () => {
    process.env.FAKE_ATTACH_ALIVE = '0';

    const code = await runRemoteAttach(writeSpec({ expect_attempt_id: EXPECTED }), base);

    expect(code).toBe(0);
    expect(logLines()).toContain('worker_start');
    expect(logLines()).not.toContain('screen');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ host: 'build', state: 'ended', launch_attempt_id: ATTEMPT });

    // The sync of the bridge is still connected. Its run ends once the host has drained it.
    writeFileSync(join(base, 'drain'), '');
    await untilLogHas('input_ended');
  }, TEST_MS);

  it('shows a lost link at once, while the screen is still up', async () => {
    process.env.FAKE_ATTACH_SCREEN_END = join(base, 'screen-end');
    process.env.FAKE_ATTACH_DROP = join(base, 'drop');
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    let ended = false;
    try {
      const run = runRemoteAttach(writeSpec(), base).then((code) => {
        ended = true;
        return code;
      });
      await untilLogHas('screen');
      writeFileSync(join(base, 'drop'), '');
      await until(() => written.some((text) => text.includes('[omc] connection to build lost, retrying')));
      expect(ended).toBe(false);

      writeFileSync(join(base, 'drain'), '');
      writeFileSync(join(base, 'screen-end'), '');
      expect(await run).toBe(0);
    } finally {
      spy.mockRestore();
    }
  }, TEST_MS);
});

/** Waits until `ready` holds. The fake host runs as a real process, so the wait polls with a pause under a generous limit. */
async function until(ready: () => boolean): Promise<void> {
  for (let tries = 0; tries < 1500; tries += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the panel did not reach the expected state');
}
