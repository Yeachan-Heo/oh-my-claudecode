/* global process, URL */
// Managed local model service of a provider profile (localService): start on demand, one shared start, lease-based
// idle stop, readiness timeout with a masked stderr tail, the operator commands status, stop and logs, and the
// launcher exit codes (2 configuration, 6 service not ready).
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile, fakeClaude, processAlive, waitProcessGone } from './_helpers.mjs';

const LAUNCH = fileURLToPath(new URL('../../../scripts/provider/provider-launch.cjs', import.meta.url));
const SERVICE_CLI = fileURLToPath(new URL('../../../scripts/provider/provider-local-service.cjs', import.meta.url));
const WORKER = fileURLToPath(new URL('../../../scripts/provider/provider-worker.cjs', import.meta.url));

// The leader of a server that ends its main thread with a raw exit syscall: it stays a zombie while its other thread sleeps. Linux, python3,
// and the exit syscall numbers of x86_64 or aarch64 only.
const ZOMBIE_LEADER = [
  'import ctypes, platform, threading, time',
  'threading.Thread(target=lambda: time.sleep(30)).start()',
  "ctypes.CDLL(None).syscall({'x86_64': 60, 'aarch64': 93}[platform.machine()], 0)",
].join('\n');
const canLeaveZombieLeader = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch) && spawnSync('python3', ['-c', ''], { stdio: 'ignore' }).status === 0;
const isZombie = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return false;
  }
};

// Replaces a record file whole (a temp file, then rename), as the supervisor does: a reader never sees a half-written record.
function writeRecord(file, record) {
  const tmp = `${file}.test.tmp`;
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, file);
}

// Resolves on the first fs.watch event that names `name` in dir; the watch is set up before the event can happen, so a file that exists
// only for an instant (the slot lock) is not missed the way a poll could miss it. Fails after 10 s.
function nextEvent(dir, name) {
  let watcher = null;
  let timer = null;
  const event = new Promise((done, fail) => {
    timer = setTimeout(() => fail(new Error(`no ${name} event in ${dir} within 10 s`)), 10_000);
    watcher = watch(dir, (_kind, file) => { if (file === name) done(); });
  });
  return event.finally(() => {
    clearTimeout(timer);
    watcher.close();
  });
}

// Polls until the condition holds (a wait on an event, not a delay); fails after 10 s. The deadline is monotonic, so a wall-clock
// adjustment cannot end the wait early.
async function waitUntil(condition) {
  const deadline = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('the awaited event did not happen within 10 s');
    await new Promise((done) => setTimeout(done, 20));
  }
}

// The file of this name under dir (the service record sits in the state directory of the fixture home).
function findFile(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(path, name);
      if (hit) return hit;
    } else if (entry.name === name) {
      return path;
    }
  }
  return null;
}

function freePort() {
  return new Promise((done) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

// Model server stub: answers 200 on /models after start (mode ok); mode never listens and writes a stderr line that carries a key;
// mode exit writes a stderr line and ends with code 1 at once, as a server with bad arguments does.
// Every start appends "start <pid>" to the spawn log, so the test counts the starts and finds the pid of the server.
// While a file named fail-next (or fail-forever) sits next to the spawn log, /models answers 500: fail-next is removed by the
// first answer that fails, fail-forever stays.
// A start script that runs the stub as its child and does not exec it, so the shell stays the parent of the server.
function startScript(dir, stub, port, spawnLog, mode, silent = false) {
  const file = join(dir, 'start-llm.sh');
  const redirect = silent ? ' 2>/dev/null' : '';
  writeFileSync(file, `#!/bin/sh\n'${process.execPath}' '${stub}' '${port}' '${spawnLog}' '${mode}'${redirect}\n`, { mode: 0o755 });
  return file;
}

// A stand-in for a supervisor that a start has replaced: it handles SIGTERM by writing the record of its successor (pid argv[2]), then exits.
const FAKE_SUPERVISOR = [
  "const { renameSync, writeFileSync } = require('node:fs');",
  'const [pidFile, successor, ready] = process.argv.slice(1);',
  "process.on('SIGTERM', () => {",
  '  writeFileSync(`${pidFile}.fake.tmp`, JSON.stringify({ runner: { pid: Number(successor) }, server: null, ready: false, ts: Date.now() }));',
  '  renameSync(`${pidFile}.fake.tmp`, pidFile);',
  '  process.exit(0);',
  '});',
  "writeFileSync(ready, '');",
  'setInterval(() => {}, 1000);',
].join('\n');

function stubServer(dir) {
  const file = join(dir, 'stub-llm.mjs');
  writeFileSync(file, [
    "import { appendFileSync, existsSync, unlinkSync } from 'node:fs';",
    "import { createServer } from 'node:http';",
    "import { dirname, join } from 'node:path';",
    'const [port, spawnLog, mode] = process.argv.slice(2);',
    'appendFileSync(spawnLog, `start ${process.pid}\\n`);',
    "if (mode === 'exit') {",
    "  process.stderr.write('stub: bad argument, api_key=sk-test123456\\n');",
    '  process.exit(1);',
    "} else if (mode === 'never') {",
    "  process.stderr.write('stub: refusing to start, api_key=sk-test123456\\n');",
    '  setInterval(() => {}, 1000);',
    '} else {',
    "  if (mode === 'stubborn') process.on('SIGTERM', () => {});",
    '  const failNext = join(dirname(spawnLog), \'fail-next\');',
    '  const failForever = join(dirname(spawnLog), \'fail-forever\');',
    "  createServer((req, res) => {",
    "    if (req.url === '/models' && existsSync(failForever)) { res.writeHead(500); res.end('{}'); return; }",
    "    if (req.url === '/models' && existsSync(failNext)) { unlinkSync(failNext); res.writeHead(500); res.end('{}'); return; }",
    "    res.writeHead(req.url === '/models' ? 200 : 404, { 'content-type': 'application/json' }); res.end('{}');",
    '  }).listen(Number(port), \'127.0.0.1\');',
    "  process.stderr.write('stub: listening\\n');",
    '}',
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

describe.skipIf(process.platform === 'win32')('managed local model service', () => {
  let tmp;
  let counter = 0;
  // Every fixture whose service a case may have started: each one is stopped after the case, so no supervisor or stub server outlives it.
  const services = [];
  beforeAll(() => {
    tmp = makeTmp('provider-local-service-');
  });
  afterEach(async () => {
    for (const f of services.splice(0)) {
      cli(f, 'stop');
      if (starts(f).length > 0) expect(await waitProcessGone(serverPid(f), 5000)).toBe(true);
    }
  });
  afterAll(() => tmp.cleanup());

  // A fresh fixture: profile with a localService, home, an original --settings file, the fake claude.
  // wrapper: the service command is a shell script that runs the stub without exec (see startScript).
  const fixture = async ({ mode = 'ok', idleStopMs = 1000, readyTimeoutMs = 5000, localService = {}, wrapper = false, wrapperSilent = false } = {}) => {
    const dir = join(tmp.dir, `f${++counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const port = await freePort();
    const stub = stubServer(dir);
    const spawnLog = join(dir, 'spawn.log');
    const baseUrl = `http://127.0.0.1:${port}`;
    const command = wrapper
      ? { command: '/bin/sh', args: [startScript(dir, stub, port, spawnLog, mode, wrapperSilent)] }
      : { command: process.execPath, args: [stub, String(port), spawnLog, mode] };
    const p = writeProfile(dir, {
      baseUrl,
      localService: {
        ...command,
        readyTimeoutMs,
        idleStopMs,
        ...localService,
      },
    });
    const settingsDir = join(dir, 'session-settings');
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    const original = join(settingsDir, 'lane.json');
    writeFileSync(original, `${JSON.stringify({ env: { SESSION_ROLE: 'lane' } }, null, 2)}\n`, { mode: 0o600 });
    const f = { dir, env: p.env, baseUrl, spawnLog, original, settingsDir, claude: fakeClaude(dir), home: join(dir, 'home') };
    services.push(f);
    return f;
  };

  // Starts the launcher with a --settings file; resolves with its exit status and stderr.
  const launch = (f, { args = ['--name', 'x', '--settings', f.original, 'prompt'], env = {} } = {}) => new Promise((done) => {
    const child = spawn(process.execPath, [LAUNCH, ...args], {
      env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: f.claude, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => done({ status, stderr, called: existsSync(join(f.home, 'fake.argv')) }));
  });

  // A provider worker of an omc team (OMC_TEAM_WORKER, executor role runs on the provider): the same start rule as the launcher.
  const runWorker = (f) => new Promise((done) => {
    const child = spawn(process.execPath, [WORKER, '--dangerously-skip-permissions', '--model', 'sonnet'], {
      cwd: f.dir,
      env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: f.claude, OMC_TEAM_WORKER: 'team-a/worker-1', OMC_TEAM_NAME: 'team-a', OMC_TEAM_ROLE: 'executor' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => done({ status, stderr, called: existsSync(join(f.home, 'fake.argv')) }));
  });

  const cli = (f, command) => spawnSync(process.execPath, [SERVICE_CLI, command], { env: f.env, encoding: 'utf8', timeout: 20000 });
  const starts = (f) => (existsSync(f.spawnLog) ? readFileSync(f.spawnLog, 'utf8').trim().split('\n').filter(Boolean) : []);
  const serverPid = (f) => Number(starts(f)[0].replace('start ', ''));

  it('(1) a foreground start with a service that is not running: the service starts, the child runs, the settings copy carries the endpoint, and the service stops within 4 s after the child ended (idleStopMs 1000)', async () => {
    const f = await fixture();
    // A claude stand-in that keeps a copy of the --settings file it was given: the launcher removes its copy when the child ends.
    const copier = join(f.dir, 'copy-claude');
    writeFileSync(copier, [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      "fs.writeFileSync(process.env.HOME + '/fake.argv', JSON.stringify(args));",
      "fs.copyFileSync(args[args.indexOf('--settings') + 1], process.env.HOME + '/copy.json');",
      '',
    ].join('\n'), { mode: 0o755 });
    const r = await launch(f, { env: { OMC_PROVIDER_CLAUDE_BIN: copier } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(starts(f)).toHaveLength(1);
    const copy = JSON.parse(readFileSync(join(f.home, 'copy.json'), 'utf8'));
    expect(copy.env.ANTHROPIC_BASE_URL).toBe(f.baseUrl);
    expect(await waitProcessGone(serverPid(f), 4000)).toBe(true);
  });

  it('(2) two launchers at once: the service is started once (spawn log has one line)', async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([launch(f), launch(f)]);
    expect(a.status, a.stderr).toBe(0);
    expect(b.status, b.stderr).toBe(0);
    expect(starts(f)).toHaveLength(1);
  });

  it('(3) the service does not become ready within readyTimeoutMs: exit 6, the child is not called, the last stderr line is shown with the key masked, the server is gone', async () => {
    const f = await fixture({ mode: 'never', readyTimeoutMs: 1500 });
    const r = await launch(f);
    expect(r.status).toBe(6);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain('stub: refusing to start');
    expect(r.stderr).not.toContain('sk-test123456');
    expect(await waitProcessGone(serverPid(f), 5000)).toBe(true);
  });

  it('(4) --bg with idleStopMs 0: the service lives after the child ended; status reports it healthy; the stop command ends it and the logs keep the server output', async () => {
    const f = await fixture({ idleStopMs: 0 });
    const r = await launch(f, { args: ['--bg', '--name', 'x', '--settings', f.original, 'prompt'] });
    expect(r.status, r.stderr).toBe(0);
    await new Promise((done) => setTimeout(done, 1500));
    expect(processAlive(serverPid(f))).toBe(true);
    const status = cli(f, 'status');
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).healthy).toBe(true);
    const stop = cli(f, 'stop');
    expect(stop.status, stop.stderr).toBe(0);
    expect(await waitProcessGone(serverPid(f), 5000)).toBe(true);
    expect(cli(f, 'logs').stdout).toContain('stub: listening');
  });

  // A start script that does not exec the model: the shell is the parent of the server. The service ends the model process itself, not
  // only the shell, so the model does not keep its port and its memory.
  it('(12) a start script that does not exec the server: the idle stop ends the server process, not only the script', async () => {
    const f = await fixture({ wrapper: true, idleStopMs: 1000 });
    const r = await launch(f);
    expect(r.status, r.stderr).toBe(0);
    // Wait for the supervisor's idle-stop decision instead of a fixed bound from the launch: on a slow runner its tick and health probe
    // can be delayed. The decision is recorded in the service log before the server is signalled; the server must then end, and the
    // supervisor allows TERM_WAIT_MS before it escalates to SIGKILL.
    await waitUntil(() => {
      const log = findFile(f.dir, 'service.log');
      return log !== null && readFileSync(log, 'utf8').includes('stopping the server: idle for 1000 ms without leases');
    });
    expect(await waitProcessGone(serverPid(f), 10000)).toBe(true);
    expect(JSON.parse(cli(f, 'status').stdout)).toMatchObject({ healthy: false, server: 'stopped' });
  });

  it('(13) a start script that does not exec the server: the stop command ends the server process too', async () => {
    const f = await fixture({ wrapper: true, idleStopMs: 0 });
    const r = await launch(f, { args: ['--bg', '--name', 'x', '--settings', f.original, 'prompt'] });
    expect(r.status, r.stderr).toBe(0);
    await new Promise((done) => setTimeout(done, 1500));
    expect(processAlive(serverPid(f))).toBe(true);
    const stop = cli(f, 'stop');
    expect(stop.status, stop.stderr).toBe(0);
    expect(await waitProcessGone(serverPid(f), 5000)).toBe(true);
  });

  it.skipIf(!canLeaveZombieLeader)('(15) a server whose leader is a zombie while another thread runs counts as running in status', async () => {
    const f = await fixture({ idleStopMs: 0 });
    const leader = spawn('python3', ['-c', ZOMBIE_LEADER], { detached: true, stdio: 'ignore' });
    const pid = leader.pid;
    try {
      await waitUntil(() => isZombie(pid));
      // A record that names the server by its pid alone (no start identity): status judges it by the pid and then by its group.
      const pidFile = join(f.dir, 'state', 'local-service', 'service.pid');
      mkdirSync(dirname(pidFile), { recursive: true });
      writeFileSync(pidFile, JSON.stringify({ runner: null, server: { pid }, ready: true, ts: Date.now() }));
      expect(JSON.parse(cli(f, 'status').stdout)).toMatchObject({ server: 'running' });
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* the group has already ended */ }
    }
  }, 30000);

  it('(5) a relative command: exit 2 before any start, the service is not started', async () => {
    const f = await fixture({ localService: { command: 'stub-llm' } });
    const r = await launch(f);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/absolute/);
    expect(r.called).toBe(false);
    expect(starts(f)).toHaveLength(0);
  });

  it('(6) a provider worker whose service does not become ready: exit 6, claude not called, the masked stderr tail is shown', async () => {
    const f = await fixture({ mode: 'never', readyTimeoutMs: 1500 });
    const r = await runWorker(f);
    expect(r.status, r.stderr).toBe(6);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain('stub: refusing to start');
    expect(r.stderr).not.toContain('sk-test123456');
    expect(await waitProcessGone(serverPid(f), 5000)).toBe(true);
    // The aborted start is recorded with its own result and a reason: the row is in workers.jsonl of the profile's state directory.
    const rows = readFileSync(findFile(f.dir, 'workers.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1)).toMatchObject({ result: 'aborted-local-service' });
    expect(typeof rows.at(-1).reason).toBe('string');
  });

  it('(11) a server that ends at once: the launcher exits 6 with the masked tail well before readyTimeoutMs, and only one server is started', async () => {
    const f = await fixture({ mode: 'exit', readyTimeoutMs: 60000 });
    const began = performance.now();
    const r = await launch(f);
    expect(r.status, r.stderr).toBe(6);
    expect(performance.now() - began).toBeLessThan(15000);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain('stub: bad argument');
    expect(r.stderr).not.toContain('sk-test123456');
    expect(starts(f)).toHaveLength(1);
  });

  it('(7) a health URL that is not on the loopback: exit 2 before any start', async () => {
    const f = await fixture({ localService: { healthUrl: 'https://llm.acme.example/models' } });
    const r = await launch(f);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(starts(f)).toHaveLength(0);
  });

  it('(8) --bg with idleStopMs above 0: exit 2 before any start, because the background session outlives the lease', async () => {
    const f = await fixture({ idleStopMs: 1000 });
    const r = await launch(f, { args: ['--bg', '--name', 'x', '--settings', f.original, 'prompt'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--bg.*idleStopMs/);
    expect(r.called).toBe(false);
    expect(starts(f)).toHaveLength(0);
  });

  // The supervisor saves the record as ready on its first tick (1 s after its start) and the probe that answers. The tests wait until the
  // saved record says ready before they make a ready service fail, so the failure hits a service that is ready. A fixed sleep is not enough
  // on a loaded machine: the wait polls the record and fails after 10 s.
  const waitReady = async (f) => {
    const deadline = performance.now() + 10_000;
    for (;;) {
      const pidFile = findFile(f.dir, 'service.pid');
      if (pidFile !== null) {
        try {
          if (JSON.parse(readFileSync(pidFile, 'utf8')).ready === true) return;
        } catch {
          // the record is being written: read it again
        }
      }
      if (performance.now() > deadline) throw new Error('the service record never became ready');
      await new Promise((done) => setTimeout(done, 100));
    }
  };

  it('(9) a ready service whose health probe fails once is not restarted: the second start uses the same server and succeeds', async () => {
    const f = await fixture({ idleStopMs: 0 });
    expect((await launch(f)).status).toBe(0);
    await waitReady(f);
    writeFileSync(join(f.dir, 'fail-next'), '');
    const r = await launch(f);
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(starts(f)).toHaveLength(1);
    expect(processAlive(serverPid(f))).toBe(true);
  }, 30000);

  // A healthy server whose supervisor was killed is not accepted as supervised: the next start recovers under the lock,
  // replacing the service with a new supervisor so idle shutdown and health monitoring work again.
  it('(9b) a healthy server with a dead supervisor is recovered before the next start', async () => {
    const f = await fixture({ idleStopMs: 3000, readyTimeoutMs: 5000 });
    expect((await launch(f)).status).toBe(0);
    await waitReady(f);
    const pidFile = findFile(f.dir, 'service.pid');
    expect(pidFile).not.toBeNull();
    const firstRecord = JSON.parse(readFileSync(pidFile, 'utf8'));
    const firstPid = serverPid(f);
    process.kill(firstRecord.runner.pid, 'SIGKILL');
    expect(await waitProcessGone(firstRecord.runner.pid, 3000)).toBe(true);
    expect(processAlive(firstPid)).toBe(true);

    const r = await launch(f);
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    const startsNow = starts(f);
    expect(startsNow).toHaveLength(2);
    const secondRecord = JSON.parse(readFileSync(pidFile, 'utf8'));
    expect(processAlive(secondRecord.runner.pid)).toBe(true);
    const secondPid = Number(startsNow[1].replace('start ', ''));
    expect(await waitProcessGone(secondPid, 8000)).toBe(true);
  }, 30000);

  // A supervisor that has decided to stop marks its record `stopping` before it signals the server. The server still answers while it drains,
  // so a launcher that starts now must not take that answer as ready: its claude is not started on a server that is going away.
  it('(12) a launcher that finds the service record marked stopping does not start its child on the draining server', async () => {
    const f = await fixture({ idleStopMs: 0, readyTimeoutMs: 2000 });
    expect((await launch(f)).status).toBe(0);
    await waitReady(f);
    const pidFile = findFile(f.dir, 'service.pid');
    expect(pidFile).not.toBeNull();
    const record = JSON.parse(readFileSync(pidFile, 'utf8'));
    writeFileSync(pidFile, JSON.stringify({ ...record, stopping: true }));
    // The first launch wrote the fake claude's argv file: remove it, so `called` tells about the second launch only.
    rmSync(join(f.home, 'fake.argv'), { force: true });
    const r = await launch(f);
    expect(r.status).toBe(6);
    expect(r.called).toBe(false);
  }, 30000);

  // The mark is only a hold: when the supervisor clears it while the server still answers, the waiting launcher takes that server and starts its child.
  it('(12b) a launcher that waits on the stopping mark starts its child once the mark is cleared, on the same server', async () => {
    const f = await fixture({ idleStopMs: 0, readyTimeoutMs: 2000 });
    expect((await launch(f)).status).toBe(0);
    await waitReady(f);
    const pidFile = findFile(f.dir, 'service.pid');
    expect(pidFile).not.toBeNull();
    const record = JSON.parse(readFileSync(pidFile, 'utf8'));
    writeRecord(pidFile, { ...record, stopping: true });
    rmSync(join(f.home, 'fake.argv'), { force: true });
    // The launcher takes the slot lock of this directory only after it has read the mark, and only when the server's answer is not taken as
    // ready (see acquire). The lock file lives for an instant, so the event is watched from before the launch. The mark is cleared on that
    // event, not after a delay, and the child must not start while the mark stands.
    const lockEvent = nextEvent(dirname(pidFile), '.lock');
    const pending = launch(f);
    await lockEvent;
    expect(existsSync(join(f.home, 'fake.argv'))).toBe(false);
    writeRecord(pidFile, record);
    const r = await pending;
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(starts(f)).toHaveLength(1);
  }, 30000);

  // stop() removes the record only while it still names the supervisor it ended. The fake supervisor stands for one that a start replaced:
  // when it is signalled it writes the record of its successor, so the record that stop reads after the terminate names another pid.
  it('(12c) stop keeps a record that names another supervisor than the one it ended', async () => {
    const f = await fixture({ idleStopMs: 0, readyTimeoutMs: 2000 });
    expect((await launch(f)).status).toBe(0);
    await waitReady(f);
    const pidFile = findFile(f.dir, 'service.pid');
    expect(pidFile).not.toBeNull();
    cli(f, 'stop');
    expect(await waitProcessGone(serverPid(f), 5000)).toBe(true);
    const ready = join(f.dir, 'fake-supervisor-ready');
    const successor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const fake = spawn(process.execPath, ['-e', FAKE_SUPERVISOR, pidFile, String(successor.pid), ready], { detached: true, stdio: 'ignore' });
    try {
      await waitUntil(() => existsSync(ready));
      writeRecord(pidFile, { runner: { pid: fake.pid }, server: null, ready: false, ts: Date.now() });
      cli(f, 'stop');
      expect(JSON.parse(readFileSync(pidFile, 'utf8')).runner.pid).toBe(successor.pid);
    } finally {
      successor.kill();
      fake.kill();
    }
  }, 30000);

  it('(10) a ready service that stays unreachable for readyTimeoutMs is stopped by its supervisor, and the next start replaces it', async () => {
    const f = await fixture({ idleStopMs: 0, readyTimeoutMs: 3000 });
    expect((await launch(f)).status).toBe(0);
    await waitReady(f);
    writeFileSync(join(f.dir, 'fail-forever'), '');
    // Up to readyTimeoutMs (3 s), one tick (1 s), one probe (2 s) and the wait before SIGKILL (5 s), plus room for a busy runner.
    expect(await waitProcessGone(serverPid(f), 20000)).toBe(true);
    rmSync(join(f.dir, 'fail-forever'));
    const r = await launch(f);
    expect(r.status, r.stderr).toBe(0);
    expect(starts(f)).toHaveLength(2);
  }, 30000);

  // The supervisor probes as soon as it starts: with readyTimeoutMs equal to one tick, a healthy service is marked ready before the
  // first tick enforces the timeout, so it stays up instead of being stopped as not ready.
  it('(14) a healthy service with readyTimeoutMs 1000 is marked ready before the first tick and stays running', async () => {
    const f = await fixture({ idleStopMs: 0, readyTimeoutMs: 1000 });
    const r = await launch(f);
    expect(r.status, r.stderr).toBe(0);
    await waitReady(f);
    await new Promise((done) => setTimeout(done, 1500));
    expect(processAlive(serverPid(f))).toBe(true);
    expect(cli(f, 'logs').stdout).not.toContain('not ready at');
    expect(processAlive(serverPid(f))).toBe(true);
  }, 30000);

  // A wrapper shell can close while its model child (stderr redirected, SIGTERM ignored) still runs: the supervisor must keep the record
  // and the SIGKILL escalation alive until the whole process group has ended instead of leaving the model unmanaged.
  it('(15) a wrapper that exits before its stubborn child still has its whole group killed and recorded', async () => {
    const f = await fixture({ mode: 'stubborn', wrapper: true, wrapperSilent: true, idleStopMs: 100, readyTimeoutMs: 5000 });
    const r = await launch(f);
    expect(r.status, r.stderr).toBe(0);
    const pid = serverPid(f);
    try {
      expect(await waitProcessGone(pid, 12000)).toBe(true);
    } finally {
      if (processAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
  }, 30000);
});
