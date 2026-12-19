/* global process, setTimeout, URL */
// Managed local model service of a provider profile (localService): start on demand, one shared start, lease-based
// idle stop, readiness timeout with a masked stderr tail, the operator commands status, stop and logs, and the
// launcher exit codes (2 configuration, 6 service not ready).
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile, fakeClaude, processAlive, waitProcessGone } from './_helpers.mjs';

const LAUNCH = fileURLToPath(new URL('../../../scripts/provider/provider-launch.cjs', import.meta.url));
const SERVICE_CLI = fileURLToPath(new URL('../../../scripts/provider/provider-local-service.cjs', import.meta.url));
const WORKER = fileURLToPath(new URL('../../../scripts/provider/provider-worker.cjs', import.meta.url));

function freePort() {
  return new Promise((done) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

// Model server stub: answers 200 on /models after start (mode ok); mode never listens and writes a stderr line that carries a key.
// Every start appends "start <pid>" to the spawn log, so the test counts the starts and finds the pid of the server.
function stubServer(dir) {
  const file = join(dir, 'stub-llm.mjs');
  writeFileSync(file, [
    "import { appendFileSync } from 'node:fs';",
    "import { createServer } from 'node:http';",
    'const [port, spawnLog, mode] = process.argv.slice(2);',
    'appendFileSync(spawnLog, `start ${process.pid}\\n`);',
    "if (mode === 'never') {",
    "  process.stderr.write('stub: refusing to start, api_key=sk-test123456\\n');",
    '  setInterval(() => {}, 1000);',
    '} else {',
    "  createServer((req, res) => { res.writeHead(req.url === '/models' ? 200 : 404, { 'content-type': 'application/json' }); res.end('{}'); }).listen(Number(port), '127.0.0.1');",
    "  process.stderr.write('stub: listening\\n');",
    '}',
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

describe.skipIf(process.platform === 'win32')('managed local model service', () => {
  let tmp;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('provider-local-service-');
  });
  afterAll(() => tmp.cleanup());

  // A fresh fixture: profile with a localService, home, an original --settings file, the fake claude.
  const fixture = async ({ mode = 'ok', idleStopMs = 1000, readyTimeoutMs = 5000, localService = {} } = {}) => {
    const dir = join(tmp.dir, `f${++counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const port = await freePort();
    const stub = stubServer(dir);
    const spawnLog = join(dir, 'spawn.log');
    const baseUrl = `http://127.0.0.1:${port}`;
    const p = writeProfile(dir, {
      baseUrl,
      localService: {
        command: process.execPath,
        args: [stub, String(port), spawnLog, mode],
        readyTimeoutMs,
        idleStopMs,
        ...localService,
      },
    });
    const settingsDir = join(dir, 'session-settings');
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    const original = join(settingsDir, 'lane.json');
    writeFileSync(original, `${JSON.stringify({ env: { SESSION_ROLE: 'lane' } }, null, 2)}\n`, { mode: 0o600 });
    return { dir, env: p.env, baseUrl, spawnLog, original, settingsDir, claude: fakeClaude(dir), home: join(dir, 'home') };
  };

  // Starts the launcher with a --settings file; resolves with its exit status and stderr.
  const launch = (f, { args = ['--bg', '--name', 'x', '--settings', f.original, 'prompt'], env = {} } = {}) => new Promise((done) => {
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

  it('(1) a start with a service that is not running: the service starts, the child runs, the settings copy carries the endpoint, and the service stops within 4 s after the child ended (idleStopMs 1000)', async () => {
    const f = await fixture();
    const r = await launch(f);
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(starts(f)).toHaveLength(1);
    const copy = JSON.parse(readFileSync(join(f.settingsDir, 'lane-provider.json'), 'utf8'));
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

  it('(4) idleStopMs 0: the service lives after the child ended; status reports it healthy; the stop command ends it and the logs keep the server output', async () => {
    const f = await fixture({ idleStopMs: 0 });
    const r = await launch(f);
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
  });

  it('(7) a health URL that is not on the loopback: exit 2 before any start', async () => {
    const f = await fixture({ localService: { healthUrl: 'https://llm.acme.example/models' } });
    const r = await launch(f);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(starts(f)).toHaveLength(0);
  });
});
