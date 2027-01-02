import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { tmuxExec } from '../../cli/tmux-utils.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { captureTmuxServerIdentity, injectToLeaderPane, sendToWorker, shellQuote } from '../tmux-session.js';
import type { TmuxServerIdentity } from '../types.js';

// Tmux commands go through the server guard, which runs the built runtime CLI.
const RUNTIME_CLI = fileURLToPath(new URL('../../../bridge/runtime-cli.cjs', import.meta.url));

const SKIP_REASON: string | null = process.platform === 'win32'
  ? 'native Windows has no POSIX tmux pane'
  : spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status !== 0
    ? 'tmux is not installed'
    : currentStrictProcessStartIdentity() === null
      ? 'the process start identity cannot be read'
      : !existsSync(RUNTIME_CLI)
        ? 'bridge/runtime-cli.cjs is not built (run node scripts/build-runtime-cli.mjs)'
        : null;

/**
 * Stands in for an agent's input field. It draws a Claude-style prompt between two rules, ignores the first Enter of
 * each line, and records every Enter and every submitted line in files under its directory.
 */
const PROBE_SOURCE = [
  "const fs = require('node:fs');",
  'const dir = process.argv[2];',
  "const RULE = '─'.repeat(60);",
  "let line = '';",
  'let enterPending = false;',
  'function draw() {',
  "  process.stdout.write('\\x1b[H\\x1b[2J' + RULE + '\\r\\n❯ ' + line + '\\r\\n' + RULE + '\\r\\n');",
  '}',
  "process.on('exit', () => fs.writeFileSync(dir + '/exit', ''));",
  'process.stdin.setRawMode(true);',
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => {",
  '  for (const ch of chunk) {',
  "    if (ch === '\\x03') process.exit(0);",
  "    if (ch === '\\r') {",
  "      fs.appendFileSync(dir + '/enters', 'x');",
  '      if (!enterPending) {',
  '        enterPending = true;',
  '        continue;',
  '      }',
  '      enterPending = false;',
  "      if (line !== '') fs.appendFileSync(dir + '/lines', line + '\\n');",
  "      line = '';",
  '    } else {',
  '      line += ch;',
  '    }',
  '  }',
  '  draw();',
  '});',
  'draw();',
  "fs.writeFileSync(dir + '/ready', '');",
].join('\n');

interface Probe {
  dir: string;
  paneId: string;
  session: string;
  identity: TmuxServerIdentity;
}

const ENV_KEYS = ['TMUX', 'TMUX_PANE', 'TMUX_TMPDIR', 'HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_RUNTIME_CLI_PATH'];
const savedEnv: Record<string, string | undefined> = {};

let root = '';
let socket = '';
let probePath = '';

/** Every command runs on this test's own socket, never on a default server. */
function tmux(args: string[]): string {
  return tmuxExec(['-S', socket, ...args], { stripTmux: true, stdio: 'pipe' });
}

function paneText(probe: Probe): string {
  return tmux(['capture-pane', '-p', '-t', probe.paneId]);
}

function paneCommand(probe: Probe): string {
  return tmux(['display-message', '-p', '-t', probe.paneId, '#{pane_current_command}']).trim();
}

function readLines(dir: string): string[] {
  const path = join(dir, 'lines');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((line) => line !== '') : [];
}

function countEnters(dir: string): number {
  const path = join(dir, 'enters');
  return existsSync(path) ? readFileSync(path, 'utf8').length : 0;
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Starts a pane running the probe, and returns once the probe has drawn its prompt. */
async function startProbe(session: string): Promise<Probe> {
  const dir = join(root, session);
  mkdirSync(dir);
  tmux(['new-session', '-d', '-s', session, '-x', '120', '-y', '40', 'sh']);
  const paneId = tmux(['display-message', '-p', '-t', session, '#{pane_id}']).trim();
  const identity = await captureTmuxServerIdentity(socket);
  if (!identity) throw new Error('tmux server identity is unavailable');
  const probe: Probe = { dir, paneId, session, identity };
  const command = `${shellQuote(process.execPath)} ${shellQuote(probePath)} ${shellQuote(dir)}`;
  tmux(['send-keys', '-t', paneId, '-l', '--', command]);
  tmux(['send-keys', '-t', paneId, 'Enter']);
  await waitFor(
    () => existsSync(join(dir, 'ready')) && paneText(probe).includes('❯'),
    `the probe in ${session} to draw its prompt`,
  );
  return probe;
}

describe.skipIf(SKIP_REASON !== null)(
  `tmux input on a real pane${SKIP_REASON === null ? '' : ` (skipped: ${SKIP_REASON})`}`,
  () => {
    beforeAll(() => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tmx-')));
      socket = join(root, 's');
      probePath = join(root, 'probe.cjs');
      writeFileSync(probePath, PROBE_SOURCE);
      for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
      delete process.env.TMUX;
      delete process.env.TMUX_PANE;
      process.env.TMUX_TMPDIR = root;
      process.env.HOME = root;
      process.env.USERPROFILE = root;
      process.env.OMC_HOME = join(root, 'omc');
      process.env.OMC_RUNTIME_CLI_PATH = RUNTIME_CLI;
    });

    afterAll(() => {
      if (socket) {
        try {
          tmuxExec(['-S', socket, 'kill-server'], { stripTmux: true, stdio: 'ignore' });
        } catch {
          // The server is already gone.
        }
      }
      for (const key of ENV_KEYS) {
        const value = savedEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (root) rmSync(root, { recursive: true, force: true });
    });

    it('ignores the first Enter and submits on the second: one line, two Enter presses', async () => {
      const probe = await startProbe('first-enter');

      expect(await sendToWorker('', probe.paneId, 'alpha one', probe.identity)).toBe(true);
      expect(readLines(probe.dir)).toEqual(['alpha one']);
      expect(countEnters(probe.dir)).toBe(2);
    });

    it('keeps two concurrent sends to one pane as two separate lines', async () => {
      const probe = await startProbe('two-senders');

      // Both go through the leader path: its lock waits long enough to queue behind a send that waits for Enter.
      // A send that finds the pane busy types nothing and returns false, so it can be retried without doubling its text.
      const sendUntilTaken = async (message: string): Promise<boolean> => {
        for (let attempt = 0; attempt < 4; attempt++) {
          if (await injectToLeaderPane('', probe.paneId, message, probe.identity)) return true;
        }
        return false;
      };
      const sent = await Promise.all([sendUntilTaken('alpha'), sendUntilTaken('bravo')]);

      expect(sent).toEqual([true, true]);
      expect(readLines(probe.dir).sort()).toEqual(['[OMC_TMUX_INJECT] alpha', '[OMC_TMUX_INJECT] bravo']);
      expect(countEnters(probe.dir)).toBe(4);
    }, 60_000);

    it('types nothing into the shell after the agent program exits', async () => {
      const probe = await startProbe('after-exit');

      tmux(['send-keys', '-t', probe.paneId, 'C-c']);
      await waitFor(() => existsSync(join(probe.dir, 'exit')), 'the probe to exit');
      await waitFor(() => paneCommand(probe) !== 'node', 'the shell to take the pane back');

      expect(await sendToWorker('', probe.paneId, 'never typed here', probe.identity)).toBe(false);
      expect(readLines(probe.dir)).toEqual([]);
      expect(paneText(probe)).not.toContain('never typed here');
    });
  },
);
