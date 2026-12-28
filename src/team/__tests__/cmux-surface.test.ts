import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cmuxCaptureSurface, cmuxSendSurface, cmuxSendSurfaceKey, normalizeCmuxKey } from '../cmux.js';

// A fake cmux binary: it logs every successful call as its argv. FAKE_CMUX_DIALECT=legacy rejects the dedicated
// `send-key-surface` and `send-surface` commands the way an older cmux does, so the legacy form is used.
const FAKE_CMUX = `#!/bin/sh
case "$1" in
  send-key-surface|send-surface)
    if [ "$FAKE_CMUX_DIALECT" = legacy ]; then
      echo "error: unrecognized subcommand '$1'" >&2
      exit 2
    fi
    ;;
  read-screen|capture-pane)
    if [ "$FAKE_CMUX_DIALECT" = legacy ] && [ "$1" = read-screen ]; then
      echo "error: unrecognized subcommand '$1'" >&2
      exit 2
    fi
    printf '%s' "$FAKE_CMUX_SCREEN"
    echo "$*" >> "$FAKE_CMUX_LOG"
    exit 0
    ;;
esac
echo "$*" >> "$FAKE_CMUX_LOG"
exit 0
`;

let root: string;
let logPath: string;
let savedPath: string | undefined;
let savedEnv: Record<string, string | undefined>;

function calls(): string[] {
  return existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean) : [];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-cmux-surface-'));
  const bin = join(root, 'bin');
  logPath = join(root, 'cmux.log');
  mkdirSync(bin);
  writeFileSync(join(bin, 'cmux'), FAKE_CMUX);
  chmodSync(join(bin, 'cmux'), 0o755);
  savedPath = process.env.PATH;
  savedEnv = { FAKE_CMUX_LOG: process.env.FAKE_CMUX_LOG, FAKE_CMUX_DIALECT: process.env.FAKE_CMUX_DIALECT, FAKE_CMUX_SCREEN: process.env.FAKE_CMUX_SCREEN };
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  process.env.FAKE_CMUX_LOG = logPath;
  process.env.FAKE_CMUX_DIALECT = 'current';
  process.env.FAKE_CMUX_SCREEN = '';
});

afterEach(() => {
  process.env.PATH = savedPath;
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('cmux surface transport', () => {
  it('passes --workspace after the surface when a workspace is given', async () => {
    await cmuxSendSurfaceKey('surf-1', 'enter', 'ws-1');
    expect(calls()).toEqual(['send-key-surface --surface surf-1 --workspace ws-1 enter']);
  });

  it('keeps the team pane argv when no workspace is given', async () => {
    await cmuxSendSurfaceKey('surf-1', 'enter');
    expect(calls()).toEqual(['send-key-surface --surface surf-1 enter']);
  });

  it('places --workspace before the text of a send', async () => {
    await cmuxSendSurface('surf-1', 'hello', 'ws-1');
    expect(calls()).toEqual(['send-surface --surface surf-1 --workspace ws-1 hello']);
  });

  it('sends shift+tab as one key event in the current dialect', async () => {
    await cmuxSendSurfaceKey('surf-1', 'Shift+Tab', 'ws-1');
    expect(calls()).toEqual(['send-key-surface --surface surf-1 --workspace ws-1 shift+tab']);
  });

  it('sends shift+tab as one key event in the legacy dialect after the dedicated command is rejected', async () => {
    process.env.FAKE_CMUX_DIALECT = 'legacy';
    await cmuxSendSurfaceKey('surf-1', 'shift+tab', 'ws-1');
    expect(calls()).toEqual(['send-key --surface surf-1 --workspace ws-1 shift+tab']);
  });

  it('reads the screen with the workspace argument', async () => {
    process.env.FAKE_CMUX_SCREEN = 'Welcome\n❯ ';
    expect(await cmuxCaptureSurface('surf-1', 'ws-1')).toBe('Welcome\n❯ ');
    expect(calls()).toEqual(['read-screen --surface surf-1 --workspace ws-1']);
  });

  it('reads the screen with capture-pane and the workspace argument in the legacy dialect', async () => {
    process.env.FAKE_CMUX_DIALECT = 'legacy';
    process.env.FAKE_CMUX_SCREEN = 'Legacy screen';
    expect(await cmuxCaptureSurface('surf-1', 'ws-1')).toBe('Legacy screen');
    expect(calls()).toEqual(['capture-pane --surface surf-1 --workspace ws-1 --scrollback']);
  });

  it('normalizes shift+tab to the one key name and keeps the other key names', () => {
    expect(normalizeCmuxKey('Shift+Tab')).toBe('shift+tab');
    expect(normalizeCmuxKey('esc')).toBe('escape');
    expect(normalizeCmuxKey('C-c')).toBe('ctrl+c');
  });
});
