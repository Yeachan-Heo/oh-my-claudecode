import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTerminalCommand } from '../commands/capture-terminal.js';

const RUN_FILES = ['metadata.json', 'terminal-ansi.txt', 'terminal-raw.ansi', 'terminal.html', 'terminal.txt'];
const TMUX_SUBCOMMANDS = [
  'new-session',
  'set-option',
  'pipe-pane',
  'respawn-pane',
  'send-keys',
  'display-message',
  'capture-pane',
  'capture-pane',
  'kill-server',
];

let tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-capture-terminal-run-'));
  tempDirs.push(dir);
  return dir;
}

interface FakeTools {
  out: string;
  log: string;
  chromeLog: string;
}

/**
 * Put a fake `tmux` (and `chrome`) first on PATH. The fake logs every call, prints `screen` for capture-pane, and
 * copies `stream` into the pipe-pane target, as tmux would when the pane prints it.
 */
function installTools(screen: string, stream: string): FakeTools {
  const dir = tempDir();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const out = join(dir, 'out');
  const log = join(dir, 'tmux.log');
  const chromeLog = join(dir, 'chrome.log');
  const screenFile = join(dir, 'screen.txt');
  const streamFile = join(dir, 'stream.ansi');
  writeFileSync(screenFile, screen);
  writeFileSync(streamFile, stream);
  writeFileSync(
    join(bin, 'tmux'),
    [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      'case "$*" in',
      '  *display-message*) echo "120 40" ;;',
      `  *pipe-pane*) cat '${streamFile}' >> '${join(out, 'terminal-raw.ansi')}' ;;`,
      `  *capture-pane*) cat '${screenFile}' ;;`,
      'esac',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(bin, 'chrome'),
    [
      '#!/bin/sh',
      `echo "$*" >> '${chromeLog}'`,
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    --screenshot=*) : > "${arg#--screenshot=}" ;;',
      '  esac',
      'done',
      '',
    ].join('\n'),
  );
  chmodSync(join(bin, 'tmux'), 0o755);
  chmodSync(join(bin, 'chrome'), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  return { out, log, chromeLog };
}

function tmuxCalls(log: string): string[] {
  return readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

/** The tmux subcommand of one logged call: the word after `-f /dev/null`. */
function subcommandOf(call: string): string {
  const args = call.split(' ');
  return args[args.indexOf('/dev/null') + 1] ?? '';
}

describe.skipIf(process.platform === 'win32')('captureTerminalCommand --run', () => {
  let savedPath: string | undefined;

  beforeEach(() => {
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    vi.restoreAllMocks();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  it('runs the command in a private tmux server and captures the pane', async () => {
    const { out, log } = installTools('ready\n', 'hi\n');

    const code = await captureTerminalCommand({ run: 'echo hi', input: ['{Enter}'], dwellMs: 0, browser: false, out });

    expect(code).toBe(0);
    expect(tmuxCalls(log).map(subcommandOf)).toEqual(TMUX_SUBCOMMANDS);
    expect(readdirSync(out).sort()).toEqual(RUN_FILES);
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toBe('ready\n');
  });

  it('keeps the command out of metadata.json and writes the source label', async () => {
    const { out } = installTools('ready\n', 'hi\n');

    const code = await captureTerminalCommand({
      run: 'echo hi',
      dwellMs: 0,
      browser: false,
      sourceLabel: 'smoke check',
      out,
    });

    expect(code).toBe(0);
    const metadataText = readFileSync(join(out, 'metadata.json'), 'utf8');
    expect(metadataText).not.toContain('echo hi');
    expect(JSON.parse(metadataText)).toMatchObject({ source_label: 'smoke check', server_killed: true, png: false });
    expect(JSON.parse(metadataText)).not.toHaveProperty('command');
  });

  it('masks secrets in every run file by default', async () => {
    const { out } = installTools('token=abc123secret99\n', 'token=abc123secret99\n');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, out })).toBe(0);

    for (const file of RUN_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('abc123secret99');
    }
  });

  it('applies --redact literals and --redact-regex patterns before masking', async () => {
    const { out } = installTools('build id abc123secret99 and job 77ZZ-42\n', 'build id abc123secret99 and job 77ZZ-42\n');

    const code = await captureTerminalCommand({
      run: 'echo',
      dwellMs: 0,
      browser: false,
      redact: ['abc123secret99'],
      redactRegex: ['job [0-9A-Z-]+'],
      out,
    });

    expect(code).toBe(0);
    for (const file of RUN_FILES) {
      const text = readFileSync(join(out, file), 'utf8');
      expect(text, file).not.toContain('abc123secret99');
      expect(text, file).not.toContain('77ZZ-42');
    }
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toBe('build id *** and ***\n');
  });

  it('keeps a value that no redaction names', async () => {
    const { out } = installTools('build id abc123secret99\n', 'build id abc123secret99\n');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, out })).toBe(0);

    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toContain('abc123secret99');
  });

  it('sends a literal input and waits for {WaitFor:text} before it', async () => {
    const { out, log } = installTools('READY> \n', '');

    const code = await captureTerminalCommand({
      run: 'sh',
      input: ['{WaitFor:READY}', 'ls'],
      dwellMs: 0,
      browser: false,
      out,
    });

    expect(code).toBe(0);
    const calls = tmuxCalls(log);
    const sendKeys = calls.filter((call) => subcommandOf(call) === 'send-keys');
    expect(sendKeys[sendKeys.length - 1]).toMatch(/ -l -- ls$/);
  });

  it('stops with exit 1 and kills the server when a {WaitFor} text never appears', async () => {
    const { out, log } = installTools('idle\n', '');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const code = await captureTerminalCommand({
      run: 'sh',
      input: ['{WaitFor:READY}'],
      dwellMs: 0,
      waitForTimeoutMs: 200,
      browser: false,
      out,
    });

    expect(code).toBe(1);
    const message = errors.mock.calls.flat().join(' ');
    expect(message).toContain('READY');
    expect(message).toContain('200');
    const subcommands = tmuxCalls(log).map(subcommandOf);
    expect(subcommands[subcommands.length - 1]).toBe('kill-server');
  });

  it('renders terminal.png with chrome in headless mode', async () => {
    const { out, chromeLog } = installTools('ready\n', 'ready\n');

    const code = await captureTerminalCommand({ run: 'echo', dwellMs: 0, out });

    expect(code).toBe(0);
    const chromeArgs = readFileSync(chromeLog, 'utf8');
    expect(chromeArgs).toContain('--headless');
    expect(chromeArgs).toContain('--screenshot=');
    expect(existsSync(join(out, 'terminal.png'))).toBe(true);
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({ png: true });
  });

  it('skips chrome and records png: false with --no-browser', async () => {
    const { out, chromeLog } = installTools('ready\n', 'ready\n');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, out })).toBe(0);

    expect(existsSync(chromeLog)).toBe(false);
    expect(existsSync(join(out, 'terminal.png'))).toBe(false);
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({ png: false });
  });

  it('names one private socket with -L on every tmux call', async () => {
    const { out, log } = installTools('ready\n', '');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, out })).toBe(0);

    const calls = tmuxCalls(log);
    expect(calls.length).toBeGreaterThan(0);
    const socket = /-L (\S+)/.exec(calls[0] ?? '')?.[1];
    expect(socket).toMatch(/^omc-capture-/);
    for (const call of calls) expect(call).toContain(`-L ${socket} -f /dev/null`);
  });

  it('fails with a usage error when run options are combined with another source or used without --run', async () => {
    const dir = tempDir();
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ pane: '%1', run: 'echo', out })).toBe(2);
    expect(await captureTerminalCommand({ fromFile: join(dir, 'in.ans'), run: 'echo', out })).toBe(2);
    expect(await captureTerminalCommand({ pane: '%1', input: ['{Enter}'], out })).toBe(2);
    expect(await captureTerminalCommand({ pane: '%1', sourceLabel: 'x', out })).toBe(2);
    expect(await captureTerminalCommand({ pane: '%1', redactRegex: ['('], out })).toBe(2);
    expect(await captureTerminalCommand({ pane: '%1', redact: [''], out })).toBe(2);
  });
});
