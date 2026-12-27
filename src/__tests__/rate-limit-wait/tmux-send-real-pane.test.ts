/**
 * sendToPaneOutcome against a real tmux pane: text that starts with a hyphen is typed as text and not read as a tmux
 * option, and an apostrophe reaches the pane as written. Skipped where tmux is not installed. The server is private to
 * the test (its own socket in a temporary directory).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sendToPaneOutcome } from '../../features/rate-limit-wait/tmux-detector.js';

const { TMUX: _tmux, ...ENV } = process.env;
const tmux = (socket: string, ...args: string[]) =>
  spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', env: ENV });
const tmuxInstalled = process.platform !== 'win32' && spawnSync('tmux', ['-V'], { encoding: 'utf8', env: ENV }).status === 0;

describe.runIf(tmuxInstalled)('sendToPaneOutcome against a real tmux pane', () => {
  const dirs: string[] = [];
  const sockets: string[] = [];

  afterEach(() => {
    for (const socket of sockets.splice(0)) tmux(socket, 'kill-server');
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function startPane(): { socket: string; paneId: string } {
    const dir = mkdtempSync(join('/tmp', 'send-'));
    dirs.push(dir);
    const socket = join(dir, 's.sock');
    sockets.push(socket);
    expect(tmux(socket, 'new-session', '-d', '-s', 'omc-send', 'cat').status).toBe(0);
    return { socket, paneId: tmux(socket, 'list-panes', '-F', '#{pane_id}').stdout.trim() };
  }

  // tmux applies the keys asynchronously: poll the capture for up to 2 s before comparing.
  function screenShows(socket: string, paneId: string, text: string): string {
    let screen = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      screen = tmux(socket, 'capture-pane', '-p', '-t', paneId).stdout;
      if (screen.includes(text)) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    return screen;
  }

  it('types text that starts with a hyphen instead of reading it as a tmux option', () => {
    const { socket, paneId } = startPane();

    expect(sendToPaneOutcome(paneId, '-R', false, socket)).toBe('delivered');
    expect(screenShows(socket, paneId, '-R')).toContain('-R');
  });

  it('types an apostrophe as written, without shell quoting', () => {
    const { socket, paneId } = startPane();

    expect(sendToPaneOutcome(paneId, "don't stop", false, socket)).toBe('delivered');
    expect(screenShows(socket, paneId, "don't stop")).toContain("don't stop");
  });
});
