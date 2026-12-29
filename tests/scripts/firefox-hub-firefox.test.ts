import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isAlive } from '../../scripts/lib/browser-session.mjs';
import { FIREFOX_PROFILE_DIR } from '../../scripts/lib/firefox-hub-protocol.mjs';
import { adoptFirefox, launchFirefox } from '../../scripts/firefox-hub/firefox.mjs';

// A stand-in for Firefox: a Marionette server on a random port that writes MarionetteActivePort, a lock link like the real one, and a
// BiDi WebSocket per session. Modes: normal, ignoreQuit (Marionette:Quit does nothing), wrongProfile (the session names another
// profile), silent (no Marionette at all). It keeps a journal in the profile folder. The script gets ws through FAKE_FIREFOX_WS.
const FAKE_FIREFOX = `'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { WebSocketServer } = require(process.env.FAKE_FIREFOX_WS);

const args = process.argv.slice(2);
const profile = args[args.indexOf('--profile') + 1];
const headless = args.includes('--headless');
const mode = process.env.FAKE_FIREFOX_MODE || 'normal';
const journal = path.join(profile, 'fake-events.log');
const portFile = path.join(profile, 'MarionetteActivePort');
const lockFile = path.join(profile, 'lock');
const marionetteSockets = new Set();
let session = null;

function note(line) {
  fs.appendFileSync(journal, line + '\\n');
}
function frame(value) {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) + ':' + text;
}
function reply(socket, value) {
  if (!socket.destroyed) socket.write(frame(value));
}
function shutdown() {
  for (const file of [portFile, lockFile]) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      // already gone
    }
  }
  process.exit(0);
}
function endSession() {
  if (!session) return;
  const current = session;
  session = null;
  for (const client of current.clients) client.terminate();
  current.web.close();
}
function newSession(socket, id) {
  if (session) {
    reply(socket, [1, id, { error: 'session not created', message: 'Maximum number of active sessions', stacktrace: '' }, null]);
    return;
  }
  const hex = crypto.randomBytes(16).toString('hex');
  const route = '/session/' + hex;
  const web = http.createServer();
  const current = { web, owner: socket, clients: new Set(), sessionId: crypto.randomUUID() };
  session = current;
  const wss = new WebSocketServer({ server: web, path: route });
  wss.on('connection', (client) => {
    current.clients.add(client);
    client.on('error', () => {});
    client.on('close', () => current.clients.delete(client));
    client.on('message', (data) => onBidi(client, JSON.parse(data.toString())));
  });
  web.listen(0, '127.0.0.1', () => {
    const capabilities = {
      acceptInsecureCerts: false,
      browserName: 'firefox',
      browserVersion: '162.0.2',
      'moz:headless': headless,
      'moz:processID': process.pid,
      'moz:profile': mode === 'wrongProfile' ? profile + '-other' : profile,
      unhandledPromptBehavior: 'ignore',
      webSocketUrl: 'ws://127.0.0.1:' + web.address().port + route,
    };
    reply(socket, [1, id, null, { sessionId: current.sessionId, capabilities }]);
  });
}
function onCommand(socket, request) {
  const id = request[1];
  const name = request[2];
  if (name === 'WebDriver:NewSession') {
    note('NewSession ' + JSON.stringify(request[3]));
    newSession(socket, id);
  } else if (name === 'WebDriver:DeleteSession') {
    note('DeleteSession');
    endSession();
    reply(socket, [1, id, null, { value: null }]);
  } else if (name === 'Marionette:Quit') {
    note('quit');
    if (mode === 'ignoreQuit') return;
    reply(socket, [1, id, null, {}]);
    setTimeout(shutdown, 100);
  } else {
    reply(socket, [1, id, { error: 'unknown command', message: name + ' is not supported', stacktrace: '' }, null]);
  }
}
function onBidi(client, message) {
  const send = (value) => {
    if (client.readyState === 1) client.send(JSON.stringify(value));
  };
  if (message.method === 'test.hang') return;
  if (message.method === 'test.drop') {
    for (const socket of marionetteSockets) socket.destroy();
    return;
  }
  if (message.method === 'test.echo') {
    send({ type: 'success', id: message.id, result: message.params });
    return;
  }
  if (message.method === 'test.event') {
    send({ type: 'event', method: 'browsingContext.contextCreated', params: { context: 'ctx-1' } });
    send({ type: 'success', id: message.id, result: {} });
    return;
  }
  send({ type: 'error', id: message.id, error: 'unknown command', message: message.method + ' is not supported' });
}

note('start ' + JSON.stringify({
  args,
  env: { MOZ_DISABLE_UPDATE_PROCESSING: process.env.MOZ_DISABLE_UPDATE_PROCESSING, MOZ_MARIONETTE_PREF_STATE_ACROSS_RESTARTS: process.env.MOZ_MARIONETTE_PREF_STATE_ACROSS_RESTARTS },
}));

if (mode === 'silent') {
  note('silent ' + process.pid);
  setInterval(() => {}, 1000);
} else {
  fs.symlinkSync('host:+' + process.pid, lockFile);
  const server = net.createServer((socket) => {
    marionetteSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      marionetteSockets.delete(socket);
      if (session && session.owner === socket) endSession();
    });
    reply(socket, { applicationType: 'gecko', marionetteProtocol: 3 });
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const colon = buffer.indexOf(58);
        if (colon < 0) return;
        const length = Number(buffer.subarray(0, colon).toString());
        if (buffer.length < colon + 1 + length) return;
        const text = buffer.subarray(colon + 1, colon + 1 + length).toString('utf8');
        buffer = buffer.subarray(colon + 1 + length);
        onCommand(socket, JSON.parse(text));
      }
    });
  });
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(portFile, String(server.address().port));
  });
}
`;

const LOST = 'omc-browser: the connection to Firefox was lost';
const USER_JS = [
  'user_pref("browser.startup.page", 0);',
  'user_pref("dom.confirm_repost.testing.always_accept", true);',
  'user_pref("browser.sessionstore.resume_from_crash", false);',
  'user_pref("browser.warnOnQuit", false);',
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
  '',
].join('\n');

let root: string;
let fake: string;
let pids: number[];
let servers: net.Server[];
let savedHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-firefox-hub-firefox-'));
  mkdirSync(join(root, 'home'));
  savedHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  process.env.FAKE_FIREFOX_WS = createRequire(import.meta.url).resolve('ws');
  fake = join(root, 'firefox');
  writeFileSync(fake, `#!${process.execPath}\n${FAKE_FIREFOX}`, { mode: 0o755 });
  pids = [];
  servers = [];
});

afterEach(async () => {
  for (const server of servers) server.close();
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  for (const pid of pids) await waitGone(pid);
  delete process.env.FAKE_FIREFOX_MODE;
  delete process.env.FAKE_FIREFOX_WS;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

async function waitGone(pid: number): Promise<void> {
  for (let i = 0; i < 50 && isAlive(pid); i++) await sleep(100);
  if (isAlive(pid)) throw new Error(`process ${pid} is still running`);
}

function dataDirOf(name: string): string {
  return join(root, name);
}

function profileOf(dataDir: string): string {
  return join(dataDir, FIREFOX_PROFILE_DIR);
}

function journal(profile: string): string[] {
  try {
    return readFileSync(join(profile, 'fake-events.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

async function failureOf(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('expected a rejection');
}

/** Starts the stand-in as another program would, and returns its pid. */
function startFake(profile: string, mode: string): number {
  mkdirSync(profile, { recursive: true });
  const child = spawn(fake, ['--no-remote', '--profile', profile, '--marionette', '--remote-debugging-port=0', 'about:blank'], {
    stdio: 'ignore',
    env: { ...process.env, FAKE_FIREFOX_MODE: mode },
  });
  const pid = child.pid as number;
  pids.push(pid);
  return pid;
}

async function untilPort(profile: string): Promise<void> {
  for (let i = 0; i < 100 && !existsSync(join(profile, 'MarionetteActivePort')); i++) await sleep(50);
  if (!existsSync(join(profile, 'MarionetteActivePort'))) throw new Error('the stand-in did not write its port');
}

/** A port that nothing listens on now. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A server on a random port, kept for cleanup. */
async function serve(onConnection: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer(onConnection);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

function pointPortFile(profile: string, port: number): void {
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'MarionetteActivePort'), String(port));
}

describe('launchFirefox', () => {
  it('starts Firefox with the arguments, prefs and environment of the hub, and quits it', async () => {
    const dataDir = dataDirOf('work');
    const firefox = await launchFirefox({ dataDir, firefoxPath: fake, headless: true });
    pids.push(firefox.pid);
    const profile = profileOf(dataDir);
    const start = journal(profile).find((line) => line.startsWith('start ')) ?? '';
    const { args, env } = JSON.parse(start.slice('start '.length));
    expect(args).toEqual(['--no-remote', '--profile', profile, '--marionette', '--remote-debugging-port=0', '--headless', 'about:blank']);
    expect(env).toEqual({ MOZ_DISABLE_UPDATE_PROCESSING: '1', MOZ_MARIONETTE_PREF_STATE_ACROSS_RESTARTS: '{"marionette.port":0}' });
    expect(readFileSync(join(profile, 'user.js'), 'utf8')).toBe(USER_JS);
    expect(statSync(profile).mode & 0o777).toBe(0o700);
    expect(firefox.launched).toBe(true);
    expect(firefox.headless).toBe(true);
    expect(isAlive(firefox.pid)).toBe(true);
    expect(await firefox.quit()).toBe(true);
    expect(isAlive(firefox.pid)).toBe(false);
  }, 20000);

  it('leaves --headless out when the window is shown', async () => {
    const dataDir = dataDirOf('window');
    const firefox = await launchFirefox({ dataDir, firefoxPath: fake, headless: false });
    pids.push(firefox.pid);
    const profile = profileOf(dataDir);
    const start = journal(profile).find((line) => line.startsWith('start ')) ?? '';
    expect(JSON.parse(start.slice('start '.length)).args).toEqual([
      '--no-remote',
      '--profile',
      profile,
      '--marionette',
      '--remote-debugging-port=0',
      'about:blank',
    ]);
    expect(firefox.headless).toBe(false);
    expect(await firefox.quit()).toBe(true);
  }, 20000);

  it('gives up with the start limit when no session comes up in time', async () => {
    process.env.FAKE_FIREFOX_MODE = 'silent';
    const dataDir = dataDirOf('silent');
    const error = await failureOf(launchFirefox({ dataDir, firefoxPath: fake, headless: true, timeoutMs: 1000 }));
    expect(error.message).toBe('omc-browser: Firefox did not start within 1 s');
    const silent = journal(profileOf(dataDir)).find((line) => line.startsWith('silent ')) ?? '';
    pids.push(Number(silent.slice('silent '.length)));
  }, 20000);

  it('says so when the profile has no Firefox executable', async () => {
    const error = await failureOf(launchFirefox({ dataDir: dataDirOf('none'), firefoxPath: null, headless: true }));
    expect(error.message).toBe('omc-browser: no Firefox executable found; install Firefox or set the executablePath of the profile');
  });

  it('does not start over a Firefox that runs on the profile', async () => {
    const dataDir = dataDirOf('busy');
    const profile = profileOf(dataDir);
    mkdirSync(profile, { recursive: true });
    symlinkSync(`host:+${process.pid}`, join(profile, 'lock'));
    const error = await failureOf(launchFirefox({ dataDir, firefoxPath: fake, headless: true }));
    expect(error.message).toBe(`omc-browser: ${dataDir} is used by another Firefox; close it and retry`);
    expect(journal(profile)).toEqual([]);
  }, 20000);

  it('returns false from quit when Firefox does not exit in time', async () => {
    process.env.FAKE_FIREFOX_MODE = 'ignoreQuit';
    const firefox = await launchFirefox({ dataDir: dataDirOf('stubborn'), firefoxPath: fake, headless: true });
    pids.push(firefox.pid);
    expect(await firefox.quit({ timeoutMs: 500 })).toBe(false);
    expect(isAlive(firefox.pid)).toBe(true);
  }, 20000);

  it('rejects a failed command with its code and message', async () => {
    const firefox = await launchFirefox({ dataDir: dataDirOf('errors'), firefoxPath: fake, headless: true });
    pids.push(firefox.pid);
    const error = await failureOf(firefox.send('test.unknown'));
    expect(error.code).toBe('unknown command');
    expect(error.message).toBe('test.unknown is not supported');
    expect(await firefox.send('test.echo', { a: 1 })).toEqual({ a: 1 });
    expect(await firefox.quit()).toBe(true);
  }, 20000);

  it('passes the events of the session to onEvent', async () => {
    const firefox = await launchFirefox({ dataDir: dataDirOf('events'), firefoxPath: fake, headless: true });
    pids.push(firefox.pid);
    const events: unknown[] = [];
    firefox.onEvent((message: unknown) => events.push(message));
    await firefox.send('test.event');
    expect(events).toEqual([{ type: 'event', method: 'browsingContext.contextCreated', params: { context: 'ctx-1' } }]);
    expect(await firefox.quit()).toBe(true);
  }, 20000);

  it('rejects the waiting sends and calls onClose once when the connection breaks, and leaves Firefox running', async () => {
    const firefox = await launchFirefox({ dataDir: dataDirOf('broken'), firefoxPath: fake, headless: true });
    pids.push(firefox.pid);
    let closes = 0;
    firefox.onClose(() => {
      closes += 1;
    });
    const hanging = failureOf(firefox.send('test.hang'));
    const dropped = failureOf(firefox.send('test.drop'));
    const first = await hanging;
    expect(first.code).toBe('unknown error');
    expect(first.message).toBe(LOST);
    const second = await dropped;
    expect(second.message).toBe(LOST);
    expect((await failureOf(firefox.send('test.echo'))).message).toBe(LOST);
    await sleep(100);
    expect(closes).toBe(1);
    expect(isAlive(firefox.pid)).toBe(true);
  }, 20000);
});

describe('adoptFirefox', () => {
  it('takes over the Firefox that runs on the profile, keeping its pid, and quits it', async () => {
    const dataDir = dataDirOf('shared');
    const pid = startFake(profileOf(dataDir), 'normal');
    await untilPort(profileOf(dataDir));
    const firefox = await adoptFirefox({ dataDir });
    if (!firefox) throw new Error('the running Firefox was not taken over');
    expect(firefox.pid).toBe(pid);
    expect(firefox.launched).toBe(false);
    expect(firefox.headless).toBe(false);
    expect(await firefox.send('test.echo', { a: 1 })).toEqual({ a: 1 });
    expect(await firefox.quit()).toBe(true);
    expect(isAlive(pid)).toBe(false);
  }, 20000);

  it('takes over again after the connection broke, with the same pid', async () => {
    const dataDir = dataDirOf('again');
    const firefox = await launchFirefox({ dataDir, firefoxPath: fake, headless: true });
    pids.push(firefox.pid);
    const dropped = failureOf(firefox.send('test.drop'));
    expect((await dropped).message).toBe(LOST);
    await sleep(100);
    const again = await adoptFirefox({ dataDir });
    if (!again) throw new Error('the running Firefox was not taken over');
    expect(again.pid).toBe(firefox.pid);
    expect(again.launched).toBe(false);
    expect(await again.quit()).toBe(true);
  }, 20000);

  it('returns null when no Firefox runs on the profile', async () => {
    expect(await adoptFirefox({ dataDir: dataDirOf('empty') })).toBe(null);
  });

  it('returns null when the port file names a port that nothing listens on', async () => {
    const dataDir = dataDirOf('closed');
    pointPortFile(profileOf(dataDir), await closedPort());
    expect(await adoptFirefox({ dataDir })).toBe(null);
  });

  it('returns null when a program that is not Marionette answers on the port', async () => {
    const dataDir = dataDirOf('foreign');
    const port = await serve((socket) => socket.end('HTTP/1.1 200 OK\r\n\r\n'));
    pointPortFile(profileOf(dataDir), port);
    expect(await adoptFirefox({ dataDir })).toBe(null);
  });

  it('returns null when the port answers with no greeting in time', async () => {
    const dataDir = dataDirOf('silent-port');
    const port = await serve(() => {});
    pointPortFile(profileOf(dataDir), port);
    expect(await adoptFirefox({ dataDir })).toBe(null);
  }, 20000);

  it('waits while another client keeps the port, then says so', async () => {
    const dataDir = dataDirOf('held');
    const port = await serve((socket) => socket.destroy());
    pointPortFile(profileOf(dataDir), port);
    const error = await failureOf(adoptFirefox({ dataDir }));
    expect(error.message).toBe(`omc-browser: ${dataDir} is controlled by another program; close that Firefox and retry`);
  }, 15000);

  it('fails at once with the error of a session that Firefox refuses', async () => {
    const dataDir = dataDirOf('refused-session');
    const port = await serve((socket) => {
      const body = (value: unknown) => {
        const text = JSON.stringify(value);
        return `${Buffer.byteLength(text)}:${text}`;
      };
      socket.write(body({ applicationType: 'gecko', marionetteProtocol: 3 }));
      socket.once('data', () => {
        socket.write(body([1, 1, { error: 'session not created', message: 'Maximum number of active sessions', stacktrace: '' }, null]));
      });
    });
    pointPortFile(profileOf(dataDir), port);
    const started = Date.now();
    const error = await failureOf(adoptFirefox({ dataDir }));
    expect(error.message).toBe('Maximum number of active sessions');
    expect(Date.now() - started < 4000).toBe(true);
  }, 15000);

  it('returns null for a Firefox of another profile and ends its session', async () => {
    const dataDir = dataDirOf('other');
    const profile = profileOf(dataDir);
    startFake(profile, 'wrongProfile');
    await untilPort(profile);
    expect(await adoptFirefox({ dataDir })).toBe(null);
    expect(journal(profile)).toContain('DeleteSession');
  }, 20000);
});
