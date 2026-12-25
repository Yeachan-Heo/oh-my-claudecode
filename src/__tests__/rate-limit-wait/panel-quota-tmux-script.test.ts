/**
 * The provider check of the panel quota adapter against a real tmux server, for an agent started by a shell script or
 * `sh -c` without exec. The shell and the agent then share one process group, so the terminal's group cannot tell them
 * apart; only the shell's child can. Skipped where tmux is not installed. The server is private to the test.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { panelQuotaTmux } from '../../features/rate-limit-wait/tmux-detector.js';
import type { TmuxPane } from '../../features/rate-limit-wait/types.js';

const { TMUX: _tmux, ...ENV } = process.env;
const tmux = (socket: string, ...args: string[]) =>
  spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', env: ENV });
const tmuxInstalled = process.platform !== 'win32' && spawnSync('tmux', ['-V'], { encoding: 'utf8', env: ENV }).status === 0;

describe.runIf(tmuxInstalled)('panel quota adapter: an agent run by a shell without exec', () => {
  const dirs: string[] = [];
  const sockets: string[] = [];

  afterEach(() => {
    for (const socket of sockets.splice(0)) tmux(socket, 'kill-server');
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // The pane's first command takes a moment to fork its child, so the check is repeated for a short while.
  function providerRunningAfterStart(command: string, expected: boolean): boolean | null {
    const dir = mkdtempSync(join('/tmp', 'pqs-'));
    dirs.push(dir);
    const socket = join(dir, 's.sock');
    sockets.push(socket);
    const started = tmux(socket, 'new-session', '-d', '-s', 'omc-team-script', command);
    expect(started.status, started.stderr).toBe(0);
    const [server, id] = tmux(socket, 'list-panes', '-a', '-F', '#{pid}:#{start_time} #{pane_id}').stdout.trim().split(' ');
    const pane = { id, server, socket, session: 'omc-team-script', windowIndex: 0, paneIndex: 0, windowName: 'w' } as TmuxPane;
    let running = panelQuotaTmux.providerRunning(pane);
    for (let i = 0; i < 50 && running !== expected; i++) {
      spawnSync('sleep', ['0.1']);
      running = panelQuotaTmux.providerRunning(pane);
    }
    return running;
  }

  it('keeps the pane running while a shell started with -c runs its command in the foreground', () => {
    expect(providerRunningAfterStart("sh -c 'sleep 30; echo done'", true)).toBe(true);
  });

  it('keeps the pane running while a shell started with a script runs its command in the foreground', () => {
    const dir = mkdtempSync(join('/tmp', 'pqs-script-'));
    dirs.push(dir);
    const script = join(dir, 'run.sh');
    spawnSync('sh', ['-c', `printf 'sleep 30\\necho done\\n' > '${script}'`], { env: ENV });
    expect(providerRunningAfterStart(`sh ${script}`, true)).toBe(true);
  });

  it('reports a plain interactive shell with no child as not running the provider', () => {
    expect(providerRunningAfterStart('sh', false)).toBe(false);
  });
});
