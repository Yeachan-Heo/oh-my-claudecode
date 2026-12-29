// The launcher side of the Firefox hub over real processes and sockets. The hub is the bundle built before the tests. Every launcher is a
// Node process of its own, as every Claude Code session is. No test starts Firefox: the profile names a Firefox that does not exist,
// and the one test that needs a running Firefox fakes it with a lock link. Every process of the run is ended and checked in afterEach.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { browserDataDir } from '../../scripts/lib/browser-profiles.mjs';
import { isAlive, startTimeOf } from '../../scripts/lib/browser-session.mjs';
import { openFirefoxHubSession } from '../../scripts/lib/firefox-hub-client.mjs';
import { FIREFOX_PROFILE_DIR, HUB_PROTOCOL, hubPaths, readHubState } from '../../scripts/lib/firefox-hub-protocol.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const BUILD = join(REPO, 'scripts', 'build-firefox-hub.mjs');
const CLIENT_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'firefox-hub-client.mjs')).href;
const PROTOCOL_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'firefox-hub-protocol.mjs')).href;
const SESSION_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'browser-session.mjs')).href;
const PROFILE = 'shared';
const MISSING_FIREFOX = '/nonexistent/firefox';
const OLD_HUB_BUSY = 'omc-browser: an older Firefox hub still serves other sessions; close those Claude Code sessions and start again';
const STOPPED = 'the Firefox hub stopped and could not be started again';

// A launcher, as a Node process that opens a session and prints its Marionette port and the pid of its hub.
const LAUNCHER = `const [clientUrl, protocolUrl] = process.argv.slice(2);
const { readFileSync } = await import('node:fs');
const { openFirefoxHubSession } = await import(clientUrl);
const { hubPaths } = await import(protocolUrl);
const reply = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let session;
try {
  session = await openFirefoxHubSession({ profile: { name: '${PROFILE}', headless: true }, env: process.env, firefoxPath: '${MISSING_FIREFOX}' });
} catch (error) {
  reply({ error: error.message });
  process.exit(1);
}
const state = JSON.parse(readFileSync(hubPaths('${PROFILE}').state, 'utf8'));
reply({ port: session.marionettePort, hub: state.pid });
setInterval(() => {}, 60000);
`;

// A hub of an older protocol: it answers shutdown with ok and leaves, or with busy while it still serves sessions.
const OLD_HUB = `const [statePath, mode, sessionUrl] = process.argv.slice(2);
const { startTimeOf } = await import(sessionUrl);
const { createServer } = await import('node:net');
const { writeFileSync } = await import('node:fs');
const server = createServer((socket) => {
  let text = '';
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk) => {
    text += chunk.toString('utf8');
    const end = text.indexOf('\\n');
    if (end < 0) return;
    const line = JSON.parse(text.slice(0, end));
    if (line.op === 'shutdown' && mode === 'ok') {
      socket.end(JSON.stringify({ ok: true }) + '\\n', () => process.exit(0));
    } else {
      socket.end(JSON.stringify({ ok: false, error: 'busy' }) + '\\n');
    }
  });
});
server.listen(0, '127.0.0.1', () => {
  const state = { protocol: 0, pid: process.pid, start: startTimeOf(process.pid) ?? '', port: server.address().port, token: 'old-token' };
  writeFileSync(statePath, JSON.stringify(state));
});
`;

const NEWER_HUB = 'omc-browser: the Firefox hub of this profile is newer than this session; start this session again';

// A hub that starts late: after 1.5 s it runs the bundle as its own main, so it writes its state and serves like a real hub.
const SLOW_HUB = (bundlePath: string) => `setTimeout(() => require(${JSON.stringify(bundlePath)}), 1500);\n`;

// A hub that never finishes its start.
const HANG_HUB = 'setInterval(() => {}, 1000000);\n';

// A hub with a state file that answers each registration, then drops that connection after 200 ms. Every registration is logged.
const FLAP_HUB = (statePath: string, logPath: string, protocol: number) => `const fs = require('node:fs');
const net = require('node:net');
const server = net.createServer((socket) => {
  socket.on('error', () => socket.destroy());
  let text = '';
  socket.on('data', (chunk) => {
    text += chunk.toString('utf8');
    const end = text.indexOf('\\n');
    if (end < 0) return;
    const line = JSON.parse(text.slice(0, end));
    if (line.op !== 'register') {
      socket.destroy();
      return;
    }
    fs.appendFileSync(${JSON.stringify(logPath)}, 'register\\n');
    socket.write(JSON.stringify({ ok: true, agent: 'a1' }) + '\\n');
    setTimeout(() => socket.destroy(), 200);
  });
});
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify({ protocol: ${protocol}, pid: process.pid, start: '', port: server.address().port, token: 'flap' }));
});
`;

// A hub with a state file that answers each registration and, for every other command, sends a reply line and then `bytes` bytes, and ends.
const BYTES_HUB = (statePath: string, bytes: number) => `const fs = require('node:fs');
const net = require('node:net');
const payload = Buffer.alloc(${bytes}, 0x61);
const server = net.createServer((socket) => {
  socket.on('error', () => socket.destroy());
  let text = '';
  socket.on('data', (chunk) => {
    text += chunk.toString('utf8');
    const end = text.indexOf('\\n');
    if (end < 0) return;
    const line = JSON.parse(text.slice(0, end));
    if (line.op === 'register') {
      socket.write(JSON.stringify({ ok: true, agent: 'a1' }) + '\\n');
      return;
    }
    socket.write(JSON.stringify({ ok: true }) + '\\n');
    socket.end(payload);
  });
});
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify({ protocol: ${HUB_PROTOCOL}, pid: process.pid, start: '', port: server.address().port, token: 'bytes' }));
});
`;

type Launcher = { child: ChildProcess; port: number; hub: number };

let work: string;
let bundle: string;
let home: string;
let originalHome: string | undefined;
let launchers: ChildProcess[] = [];
let oldHubs: ChildProcess[] = [];
const leftovers: number[][] = [];

// Pids of the processes whose command line contains `text`. Linux only: elsewhere the list is empty.
function pidsWhoseCommandIncludes(text: string): number[] {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  const found: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let command: string;
    try {
      command = readFileSync(`/proc/${entry}/cmdline`, 'utf8');
    } catch {
      continue;
    }
    if (command.includes(text) && Number(entry) !== process.pid) found.push(Number(entry));
  }
  return found;
}

async function eventually(check: () => Promise<boolean> | boolean, ms = 10000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}

function exitOf(child: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const stateFile = (dir: string) => join(dir, '.omc', 'browser', '.state', `${PROFILE}.firefox.json`);
const logFile = (dir: string) => join(dir, '.omc', 'browser', '.state', `${PROFILE}.firefox-hub.log`);
const envOf = (dir: string) => ({
  ...process.env,
  HOME: dir,
  OMC_FIREFOX_HUB_SCRIPT: bundle,
  OMC_FIREFOX_HUB_IDLE_MS: '1500',
});

// A launcher process that has not yet opened its session. The caller decides when it is killed.
function spawnLauncher(env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, [join(work, 'tools', 'launcher.mjs'), CLIENT_URL, PROTOCOL_URL], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  launchers.push(child);
  return child;
}

function writeStub(name: string, text: string): string {
  const path = join(work, 'tools', name);
  writeFileSync(path, text);
  return path;
}

const startingFile = (dir: string) => join(dir, '.omc', 'browser', '.state', `${PROFILE}.firefox.starting`);

function startLauncher(dir: string, env: NodeJS.ProcessEnv = envOf(dir)): Promise<Launcher> {
  return new Promise((resolve, reject) => {
    const child = spawnLauncher(env);
    const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
    lines.once('line', (line) => {
      const value = JSON.parse(line);
      if (value.error) reject(new Error(value.error));
      else resolve({ child, port: value.port, hub: value.hub });
    });
    child.once('exit', () => reject(new Error('launcher exited before it opened the session')));
  });
}

// Whether a Marionette greeting comes from this port.
function greets(port: number, ms = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, ms);
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8');
      if (!text.includes('"applicationType":"gecko"')) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

// Whether nothing listens on the port any more.
function refuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED'));
  });
}

// Sends one Marionette command on a new connection and returns the reply frame, [1, id, error, result].
function marionetteCall(port: number, name: string, params: unknown): Promise<unknown[]> {
  const frame = (value: unknown) => {
    const text = JSON.stringify(value);
    return `${Buffer.byteLength(text)}:${text}`;
  };
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let buffer = '';
    let sent = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer to ${name} within 30 s`));
    }, 30000);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const colon = buffer.indexOf(':');
        if (colon < 0) return;
        const length = Number(buffer.slice(0, colon));
        if (buffer.length < colon + 1 + length) return;
        const value = JSON.parse(buffer.slice(colon + 1, colon + 1 + length));
        buffer = buffer.slice(colon + 1 + length);
        if (!sent) {
          sent = true;
          socket.write(frame([0, 1, name, params]));
          continue;
        }
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
        return;
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('close', () => {
      clearTimeout(timer);
      reject(new Error(`${name} closed without an answer`));
    });
  });
}

function writeOwner(dir: string, owner: unknown) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'omc-owner.json'), JSON.stringify(owner));
}

// Starts the older-protocol hub and waits until its state file is written.
async function startOldHub(mode: 'ok' | 'busy'): Promise<ChildProcess> {
  mkdirSync(join(home, '.omc', 'browser', '.state'), { recursive: true });
  const scriptPath = join(work, 'tools', `old-hub-${oldHubs.length}.mjs`);
  writeFileSync(scriptPath, OLD_HUB);
  const child = spawn(process.execPath, [scriptPath, stateFile(home), mode, SESSION_URL], { env: envOf(home), stdio: 'ignore' });
  oldHubs.push(child);
  const written = await eventually(() => existsSync(stateFile(home)), 10000);
  if (!written) throw new Error('the older hub did not write its state');
  return child;
}

async function endRunProcesses(): Promise<void> {
  for (let round = 0; round < 50; round++) {
    const pids = pidsWhoseCommandIncludes(work);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await sleep(100);
  }
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'firefox-hub-client-'));
  bundle = join(work, 'out', 'firefox-hub.cjs');
  mkdirSync(join(work, 'tools'), { recursive: true });
  writeFileSync(join(work, 'tools', 'launcher.mjs'), LAUNCHER);
  const built = spawnSync(process.execPath, [BUILD, bundle], { cwd: REPO, encoding: 'utf8' });
  if (built.status !== 0) throw new Error(`build failed: ${built.stderr}`);
  originalHome = process.env.HOME;
});

beforeEach(() => {
  home = mkdtempSync(join(work, 'home-'));
  process.env.HOME = home;
  launchers = [];
  oldHubs = [];
});

afterEach(async () => {
  for (const child of [...launchers, ...oldHubs]) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await endRunProcesses();
  const left = pidsWhoseCommandIncludes(work);
  if (left.length > 0) leftovers.push(left);
  process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
  if (leftovers.length > 0) throw new Error(`processes left after a test: ${JSON.stringify(leftovers)}`);
});

describe('launchers sharing one hub', () => {
  it('ten launchers started at once share one hub', async () => {
    const started = await Promise.all(Array.from({ length: 10 }, () => startLauncher(home)));
    expect(new Set(started.map((launcher) => launcher.hub)).size).toBe(1);
    expect(new Set(started.map((launcher) => launcher.port)).size).toBe(10);
    expect(readHubState(stateFile(home))?.pid).toBe(started[0].hub);
    if (existsSync('/proc')) expect(pidsWhoseCommandIncludes(bundle).length).toBe(1);
    const answers = await Promise.all(started.map((launcher) => greets(launcher.port)));
    expect(answers.every((answer) => answer)).toBe(true);
  }, 60000);

  it('a launcher that is killed does not disconnect the other one', async () => {
    const first = await startLauncher(home);
    const second = await startLauncher(home);
    expect(first.hub).toBe(second.hub);
    first.child.kill('SIGKILL');
    await exitOf(first.child, 5000);
    expect(await eventually(() => refuses(first.port), 5000)).toBe(true);
    expect(await greets(second.port)).toBe(true);
    expect(isAlive(second.hub)).toBe(true);
  }, 30000);

  it('after the hub is killed, both launchers answer on their own ports again through a new hub', async () => {
    const first = await startLauncher(home);
    const second = await startLauncher(home);
    const oldHub = first.hub;
    process.kill(oldHub, 'SIGKILL');
    expect(await eventually(() => !isAlive(oldHub), 5000)).toBe(true);
    expect(await eventually(() => greets(first.port), 20000)).toBe(true);
    expect(await eventually(() => greets(second.port), 20000)).toBe(true);
    const newHub = readHubState(stateFile(home))?.pid;
    expect(newHub !== oldHub).toBe(true);
    expect(isAlive(newHub as number)).toBe(true);

    // Both launchers are registered with the new hub: when one leaves, the hub stays; when the second leaves, it goes.
    first.child.kill('SIGKILL');
    await exitOf(first.child, 5000);
    await sleep(2500);
    expect(isAlive(newHub as number)).toBe(true);
    expect(await greets(second.port)).toBe(true);
    second.child.kill('SIGKILL');
    await exitOf(second.child, 5000);
    expect(await eventually(() => !isAlive(newHub as number), 10000)).toBe(true);
    expect(existsSync(stateFile(home))).toBe(false);
  }, 60000);
});

describe('an older hub and the profile copies', () => {
  it('asks an older hub with no sessions to stop, then starts the current one', async () => {
    const old = await startOldHub('ok');
    const oldPid = old.pid as number;
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    const state = readHubState(stateFile(home));
    expect(state?.protocol).toBe(HUB_PROTOCOL);
    expect(state?.pid !== oldPid).toBe(true);
    expect(await greets(session.marionettePort)).toBe(true);
    expect(isAlive(oldPid)).toBe(false);
    await session.close();
  }, 40000);

  it('reports the older hub that still serves sessions, and leaves it running', async () => {
    const old = await startOldHub('busy');
    let message = '';
    try {
      await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(OLD_HUB_BUSY);
    expect(isAlive(old.pid as number)).toBe(true);
  }, 40000);

  it('removes the profile copies that no live process owns and keeps the one that is live', async () => {
    const sessions = `${browserDataDir(PROFILE)}.sessions`;
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number;
    writeOwner(join(sessions, 'dead'), { pid: dead, start: null });
    writeOwner(join(sessions, 'live'), { pid: process.pid, start: startTimeOf(process.pid) ?? '' });
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    expect(existsSync(join(sessions, 'dead'))).toBe(false);
    expect(existsSync(join(sessions, 'live'))).toBe(true);
    await session.close();
  }, 40000);

  it('removes the sessions folder when no copy is left in it', async () => {
    const sessions = `${browserDataDir(PROFILE)}.sessions`;
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number;
    writeOwner(join(sessions, 'dead'), { pid: dead, start: null });
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    expect(existsSync(sessions)).toBe(false);
    await session.close();
  }, 40000);
});

describe('the hub going away', () => {
  it('reports once that the hub is gone for good, and again for each connection that is refused', async () => {
    const messages: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      messages.push(args.map(String).join(' '));
    };
    const count = () => messages.filter((message) => message.includes(STOPPED)).length;
    try {
      const env = envOf(home);
      const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env, firefoxPath: MISSING_FIREFOX });
      const hub = readHubState(stateFile(home))?.pid as number;
      env.OMC_FIREFOX_HUB_SCRIPT = join(work, 'missing-hub.cjs');
      process.kill(hub, 'SIGKILL');
      expect(await eventually(() => count() >= 1, 10000)).toBe(true);
      await sleep(500);
      expect(count()).toBe(1);
      expect(messages.find((message) => message.includes(STOPPED))?.endsWith(`see ${logFile(home)}`)).toBe(true);
      expect(await greets(session.marionettePort)).toBe(false);
      expect(count()).toBe(2);
      await session.close();
    } finally {
      console.error = original;
    }
  }, 40000);

  it('closes its ports and lets the hub leave once the hub has no agent', async () => {
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    const hub = readHubState(stateFile(home))?.pid as number;
    expect(await greets(session.marionettePort)).toBe(true);
    await session.close();
    expect(await eventually(() => refuses(session.marionettePort), 5000)).toBe(true);
    expect(await eventually(() => !isAlive(hub), 10000)).toBe(true);
    expect(existsSync(stateFile(home))).toBe(false);
  }, 40000);

  it('does not start a second Firefox over the one that runs on the profile, and leaves no hub behind', async () => {
    const dataDir = browserDataDir(PROFILE);
    const profileDir = join(dataDir, FIREFOX_PROFILE_DIR);
    const env = envOf(home);
    const first = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env, firefoxPath: MISSING_FIREFOX });
    mkdirSync(profileDir, { recursive: true });
    symlinkSync(`host:+${process.pid}`, join(profileDir, 'lock'));
    rmSync(stateFile(home), { force: true });
    const second = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env, firefoxPath: MISSING_FIREFOX });

    const reply = await marionetteCall(second.marionettePort, 'WebDriver:NewSession', { webSocketUrl: true, unhandledPromptBehavior: 'ignore' });
    const error = reply[2] as { error: string; message: string };
    expect(error.error).toBe('session not created');
    expect(error.message).toBe(`omc-browser: ${dataDir} is used by another Firefox; close it and retry`);
    expect(existsSync(join(profileDir, 'MarionetteActivePort'))).toBe(false);

    await second.close();
    await first.close();
    if (existsSync('/proc')) {
      expect(await eventually(() => pidsWhoseCommandIncludes(bundle).length === 0, 10000)).toBe(true);
    }
  }, 60000);
});

describe('a hub that starts late or never', () => {
  it('a launcher killed while its hub starts leaves that hub to the next launcher, which does not start a second one', async () => {
    const slow = writeStub('slow-hub.cjs', SLOW_HUB(bundle));
    const first = spawnLauncher({ ...envOf(home), OMC_FIREFOX_HUB_SCRIPT: slow });
    expect(await eventually(() => pidsWhoseCommandIncludes(slow).length === 1, 10000)).toBe(true);
    await sleep(200);
    first.kill('SIGKILL');
    await exitOf(first, 5000);
    const [hub] = pidsWhoseCommandIncludes(slow);

    const second = await startLauncher(home);
    expect(second.hub).toBe(hub);
    expect(await greets(second.port)).toBe(true);
    expect(pidsWhoseCommandIncludes(bundle).length).toBe(0);
    expect(existsSync(startingFile(home))).toBe(false);
  }, 60000);

  it('a hub that is not up at the start limit is ended, and the start fails with that', async () => {
    const hang = writeStub('hang-hub.cjs', HANG_HUB);
    let message = '';
    try {
      await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: { ...envOf(home), OMC_FIREFOX_HUB_SCRIPT: hang }, firefoxPath: MISSING_FIREFOX });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`omc-browser: the Firefox hub did not start; see ${logFile(home)}`);
    expect(await eventually(() => pidsWhoseCommandIncludes(hang).length === 0, 10000)).toBe(true);
  }, 60000);

  it('close while the launcher reconnects starts nothing more and leaves no registration behind', async () => {
    const slow = writeStub('slow-hub.cjs', SLOW_HUB(bundle));
    const env = envOf(home);
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env, firefoxPath: MISSING_FIREFOX });
    const hub = readHubState(stateFile(home))?.pid as number;
    env.OMC_FIREFOX_HUB_SCRIPT = slow;
    process.kill(hub, 'SIGKILL');
    expect(await eventually(() => pidsWhoseCommandIncludes(slow).length === 1, 10000)).toBe(true);
    const [starting] = pidsWhoseCommandIncludes(slow);
    await session.close();
    // The hub comes up after close, takes no agent and leaves on its idle timer.
    expect(await eventually(() => !isAlive(starting), 15000)).toBe(true);
  }, 60000);
});

describe('the profile copies and a hub of a newer protocol', () => {
  it('a profile copy whose owner is gone stays while a Firefox still runs on it', async () => {
    const sessions = `${browserDataDir(PROFILE)}.sessions`;
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number;
    const running = join(sessions, 'running');
    writeOwner(running, { pid: dead, start: null });
    mkdirSync(join(running, FIREFOX_PROFILE_DIR), { recursive: true });
    symlinkSync(`host:+${process.pid}`, join(running, FIREFOX_PROFILE_DIR, 'lock'));
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    expect(existsSync(running)).toBe(true);
    await session.close();
  }, 40000);

  it('a hub of a newer protocol is not stopped; the error asks to start this session again', async () => {
    mkdirSync(join(home, '.omc', 'browser', '.state'), { recursive: true });
    writeFileSync(stateFile(home), JSON.stringify({ protocol: HUB_PROTOCOL + 1, pid: process.pid, start: startTimeOf(process.pid) ?? '', port: 1, token: 'newer' }));
    let message = '';
    try {
      await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(NEWER_HUB);
    expect(existsSync(stateFile(home))).toBe(true);
  }, 40000);
});

describe('the hub log, the hub environment and the bytes', () => {
  it('a hub that crashes at start fails with its reason and the log, not with the Node.js version line', async () => {
    let message = '';
    try {
      await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: { ...envOf(home), OMC_FIREFOX_HUB_SCRIPT: join(work, 'missing-hub.cjs') }, firefoxPath: MISSING_FIREFOX });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Cannot find module');
    expect(message.endsWith(`; see ${logFile(home)}`)).toBe(true);
    expect(message).not.toContain('Node.js v');
  }, 40000);

  it('the hub gets only the variables it needs, not the other variables of the session', async () => {
    if (!existsSync('/proc')) return;
    const env = { ...envOf(home), R3_SESSION_SECRET: 'not-for-the-hub', DISPLAY: ':77' };
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env, firefoxPath: MISSING_FIREFOX });
    const hub = readHubState(stateFile(home))?.pid as number;
    const vars = readFileSync(`/proc/${hub}/environ`, 'utf8').split('\0');
    expect(vars.some((entry) => entry.startsWith('R3_SESSION_SECRET='))).toBe(false);
    expect(vars).toContain('DISPLAY=:77');
    expect(vars).toContain(`HOME=${home}`);
    expect(vars).toContain('OMC_FIREFOX_HUB_IDLE_MS=1500');
    await session.close();
  }, 40000);

  it('a reply that the hub ends reaches an agent connection that reads late, in full', async () => {
    const bytes = 32 * 1024 * 1024;
    const stub = writeStub('bytes-hub.cjs', BYTES_HUB(stateFile(home), bytes));
    const launcher = await startLauncher(home, { ...envOf(home), OMC_FIREFOX_HUB_SCRIPT: stub });
    const client = net.connect(launcher.port, '127.0.0.1');
    client.pause();
    await sleep(300);
    let received = 0;
    client.on('data', (chunk: Buffer) => {
      received += chunk.length;
    });
    await new Promise<void>((resolve, reject) => {
      client.once('close', () => resolve());
      client.once('error', reject);
      client.resume();
    });
    expect(received).toBe(bytes);
  }, 60000);

  it('a hub that drops each registration soon after it is made is registered again a few times, then the launcher waits', async () => {
    const regLog = writeStub('registrations.log', '');
    rmSync(regLog, { force: true });
    const flap = writeStub('flap-hub.cjs', FLAP_HUB(stateFile(home), regLog, HUB_PROTOCOL));
    const session = await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: { ...envOf(home), OMC_FIREFOX_HUB_SCRIPT: flap }, firefoxPath: MISSING_FIREFOX });
    await sleep(4000);
    const registrations = existsSync(regLog) ? readFileSync(regLog, 'utf8').split('\n').filter((line) => line !== '').length : 0;
    expect(registrations).toBe(3);
    await session.close();
  }, 40000);
});

// A ps for a macOS host, as the launchers call it: it prints the start of FAKE_PS_EPOCH in the zone and locale of its caller. Every pid
// but the caller's own waits FAKE_PS_SLEEP seconds first, the way a slow ps does on a busy host.
const FAKE_PS = `#!/bin/sh
pid=""
while [ $# -gt 0 ]; do [ "$1" = "-p" ] && pid="$2"; shift; done
if [ "$pid" != "$PPID" ]; then sleep "\${FAKE_PS_SLEEP:-0}"; fi
LC_ALL=C exec date -d "@$FAKE_PS_EPOCH" '+%a %b %e %H:%M:%S %Y'
`;

// Runs the launcher as if on macOS: the platform reads as darwin, so the start identity is read with ps.
const MACOS_PRELOAD = "Object.defineProperty(process, 'platform', { value: 'darwin' });\n";

// A process that stands for another launcher's hub or for a launcher of another user; the test ends it.
function bystander(): number {
  const child = spawn('sleep', ['600'], { stdio: 'ignore' });
  launchers.push(child);
  return child.pid as number;
}

function abortableOpen(signal: AbortSignal): Promise<Error | null> {
  return openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX, signal }).then(
    () => null,
    (error: Error) => error,
  );
}

describe('the start marker, the signal and the abort', () => {
  it('on macOS, a launcher killed while ps reads the start of its hub leaves a start marker, and the next launcher waits for that hub', async () => {
    const hang = writeStub('hang-hub.cjs', HANG_HUB);
    const preload = writeStub('darwin.mjs', MACOS_PRELOAD);
    const psDir = join(work, 'fake-ps');
    mkdirSync(psDir, { recursive: true });
    writeFileSync(join(psDir, 'ps'), FAKE_PS);
    chmodSync(join(psDir, 'ps'), 0o755);
    const env = {
      ...envOf(home),
      OMC_FIREFOX_HUB_SCRIPT: hang,
      PATH: `${psDir}:${process.env.PATH ?? ''}`,
      FAKE_PS_EPOCH: String(Math.floor(Date.now() / 1000)),
      FAKE_PS_SLEEP: '3',
    };
    const first = spawn(process.execPath, ['--import', pathToFileURL(preload).href, join(work, 'tools', 'launcher.mjs'), CLIENT_URL, PROTOCOL_URL], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    launchers.push(first);
    expect(await eventually(() => existsSync(startingFile(home)), 2000)).toBe(true);
    first.kill('SIGKILL');
    await exitOf(first, 5000);
    const [hub] = pidsWhoseCommandIncludes(hang);
    expect(JSON.parse(readFileSync(startingFile(home), 'utf8')).pid).toBe(hub);

    spawnLauncher(envOf(home));
    expect(await eventually(() => pidsWhoseCommandIncludes(bundle).length > 0 || pidsWhoseCommandIncludes(hang).length > 1, 3000)).toBe(false);
  }, 60000);

  it('an aborted signal ends the wait for the profile lock within a turn, and the lock stays with its owner', async () => {
    const lock = hubPaths(PROFILE).lock;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner'), `${process.pid} ${startTimeOf(process.pid) ?? ''}`);
    const controller = new AbortController();
    const started = Date.now();
    const opening = abortableOpen(controller.signal);
    await sleep(300);
    controller.abort();
    const error = await opening;
    expect(error?.name).toBe('AbortError');
    expect(Date.now() - started < 5000).toBe(true);
    expect(existsSync(join(lock, 'owner'))).toBe(true);
    rmSync(lock, { recursive: true, force: true });
  }, 40000);

  it('on macOS, where reading the lock owner starts ps, an aborted signal still ends the wait for the profile lock', async () => {
    const psDir = join(work, 'fake-ps-lock');
    mkdirSync(psDir, { recursive: true });
    writeFileSync(join(psDir, 'ps'), FAKE_PS);
    chmodSync(join(psDir, 'ps'), 0o755);
    const saved = { platform: process.platform, path: process.env.PATH, epoch: process.env.FAKE_PS_EPOCH };
    const lock = hubPaths(PROFILE).lock;
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      process.env.PATH = `${psDir}:${saved.path ?? ''}`;
      process.env.FAKE_PS_EPOCH = String(Math.floor(Date.now() / 1000));
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'owner'), `${process.pid} ${startTimeOf(process.pid) ?? ''}`);
      const controller = new AbortController();
      const started = Date.now();
      const opening = abortableOpen(controller.signal);
      setTimeout(() => controller.abort(), 300);
      const error = await opening;
      expect(error?.name).toBe('AbortError');
      expect(Date.now() - started < 5000).toBe(true);
      expect(existsSync(join(lock, 'owner'))).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: saved.platform });
      process.env.PATH = saved.path;
      if (saved.epoch === undefined) delete process.env.FAKE_PS_EPOCH;
      else process.env.FAKE_PS_EPOCH = saved.epoch;
      rmSync(lock, { recursive: true, force: true });
    }
  }, 40000);

  it('an aborted signal ends the wait for another launcher start within a turn, and that start is left alone', async () => {
    const other = bystander();
    mkdirSync(join(home, '.omc', 'browser', '.state'), { recursive: true });
    writeFileSync(startingFile(home), JSON.stringify({ pid: other, start: startTimeOf(other) ?? '' }));
    const controller = new AbortController();
    const started = Date.now();
    const opening = abortableOpen(controller.signal);
    await sleep(300);
    controller.abort();
    const error = await opening;
    expect(error?.name).toBe('AbortError');
    expect(Date.now() - started < 5000).toBe(true);
    expect(isAlive(other)).toBe(true);
  }, 40000);

  it('an aborted signal ends the wait for the hub answer within a turn', async () => {
    const connections: net.Socket[] = [];
    const silent = net.createServer((socket) => {
      connections.push(socket);
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
    try {
      const other = bystander();
      mkdirSync(join(home, '.omc', 'browser', '.state'), { recursive: true });
      writeFileSync(
        stateFile(home),
        JSON.stringify({ protocol: HUB_PROTOCOL, pid: other, start: startTimeOf(other) ?? '', port: (silent.address() as net.AddressInfo).port, token: 'silent' }),
      );
      const controller = new AbortController();
      const started = Date.now();
      const opening = abortableOpen(controller.signal);
      await sleep(300);
      controller.abort();
      const error = await opening;
      expect(error?.name).toBe('AbortError');
      expect(Date.now() - started < 3000).toBe(true);
    } finally {
      for (const socket of connections) socket.destroy();
      silent.close();
    }
  }, 40000);

  it('a start marker with no start identity is not signalled at the start limit, since its pid may be any process', async () => {
    const other = bystander();
    mkdirSync(join(home, '.omc', 'browser', '.state'), { recursive: true });
    writeFileSync(startingFile(home), JSON.stringify({ pid: other, start: '' }));
    let message = '';
    try {
      await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`omc-browser: the Firefox hub did not start; see ${logFile(home)}`);
    expect(isAlive(other)).toBe(true);
  }, 60000);

  it('a start marker whose start identity is proven is ended at the start limit', async () => {
    const other = bystander();
    mkdirSync(join(home, '.omc', 'browser', '.state'), { recursive: true });
    writeFileSync(startingFile(home), JSON.stringify({ pid: other, start: startTimeOf(other) ?? '' }));
    let message = '';
    try {
      await openFirefoxHubSession({ profile: { name: PROFILE, headless: true }, env: envOf(home), firefoxPath: MISSING_FIREFOX });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`omc-browser: the Firefox hub did not start; see ${logFile(home)}`);
    expect(await eventually(() => !isAlive(other), 5000)).toBe(true);
  }, 60000);
});
