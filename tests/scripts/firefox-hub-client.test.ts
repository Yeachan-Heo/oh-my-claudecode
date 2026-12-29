// The launcher side of the Firefox hub over real processes and sockets. The hub is the bundle built before the tests. Every launcher is a
// Node process of its own, as every Claude Code session is. No test starts Firefox: the profile names a Firefox that does not exist,
// and the one test that needs a running Firefox fakes it with a lock link. Every process of the run is ended and checked in afterEach.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

function startLauncher(dir: string): Promise<Launcher> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(work, 'tools', 'launcher.mjs'), CLIENT_URL, PROTOCOL_URL], {
      env: envOf(dir),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    launchers.push(child);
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
