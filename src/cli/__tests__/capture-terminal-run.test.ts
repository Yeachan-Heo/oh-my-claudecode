import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripAnsi } from '../../utils/string-width.js';
import { captureTerminalCommand } from '../commands/capture-terminal.js';

const RAW_FILE = 'terminal-raw.ansi';
const RUN_FILES = ['metadata.json', 'terminal-ansi.txt', RAW_FILE, 'terminal.html', 'terminal.txt'];
const TMUX_SUBCOMMANDS = [
  'new-session',
  'set-option',
  'pipe-pane',
  'respawn-pane',
  'send-keys',
  'display-message',
  'capture-pane',
  'capture-pane',
  'pipe-pane',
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

interface FakeToolOptions {
  /** Seconds before the pipe's copy of the pane stream lands, as tmux writes it when the pane prints. Unset: before the call returns. */
  streamDelay?: string;
  /** `false`: the fake chrome exits 0 and writes no file. */
  chromeWritesPng?: boolean;
}

/**
 * Put a fake `tmux` (and `chrome`) first on PATH. The fake logs every call and prints `screen` for capture-pane. For
 * pipe-pane it runs the pipe command with `stream` on stdin, as tmux does when the pane prints, so `cat` appends the
 * stream to terminal-raw.ansi.
 */
function installTools(screen: string, stream: string, options: FakeToolOptions = {}): FakeTools {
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
  const copy =
    options.streamDelay === undefined
      ? `sh -c "$last" < '${streamFile}'`
      : `(sleep ${options.streamDelay}; sh -c "$last" < '${streamFile}') >/dev/null 2>&1 &`;
  writeFileSync(
    join(bin, 'tmux'),
    [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      'case "$*" in',
      '  *display-message*) echo "120 40" ;;',
      '  *"cat >>"*)',
      '    for last; do :; done',
      `    ${copy}`,
      '    ;;',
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
      ...(options.chromeWritesPng === false
        ? []
        : ['for arg in "$@"; do', '  case "$arg" in', '    --screenshot=*) : > "${arg#--screenshot=}" ;;', '  esac', 'done']),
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

/** The text a reader sees in an evidence file: escape sequences and HTML tags removed. */
function visibleText(file: string, text: string): string {
  return file.endsWith('.html') ? text.replace(/<[^>]+>/g, '') : stripAnsi(text);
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

  it('sanitizes the pane stream when the run fails', async () => {
    const { out } = installTools('idle\n', 'token=abc123secret99\n', { streamDelay: '0.3' });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const code = await captureTerminalCommand({
      run: 'sh',
      input: ['{WaitFor:READY}'],
      dwellMs: 0,
      waitForTimeoutMs: 100,
      browser: false,
      redact: ['abc123secret99'],
      out,
    });
    await sleep(500);

    expect(code).toBe(1);
    expect(readFileSync(join(out, RAW_FILE), 'utf8')).not.toContain('abc123secret99');
  });

  it('sanitizes the pane stream before a signal ends the process', async () => {
    const { out } = installTools('idle\n', 'token=abc123secret99\n', { streamDelay: '0.2' });
    const on = vi.spyOn(process, 'on');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
    const pending = captureTerminalCommand({ run: 'sh', dwellMs: 1500, browser: false, redact: ['abc123secret99'], out });
    await sleep(500);
    const onSignal = on.mock.calls.find(([event]) => event === 'SIGINT')?.[1] as (signal: NodeJS.Signals) => void;

    expect(() => onSignal('SIGINT')).toThrow('exit');
    expect(exit).toHaveBeenCalledWith(130);
    expect(readFileSync(join(out, RAW_FILE), 'utf8')).not.toContain('abc123secret99');
    await pending;
  });

  it('waits for the pane stream to finish before the final rewrite', async () => {
    const { out } = installTools('ready\n', 'ready\nabc123secret99\n', { streamDelay: '0.3' });

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, redact: ['abc123secret99'], out })).toBe(0);
    await sleep(500);

    expect(readFileSync(join(out, RAW_FILE), 'utf8')).not.toContain('abc123secret99');
  });

  it('redacts a secret that an escape sequence splits in the pane stream', async () => {
    const { out } = installTools('hunter2\n', '\x1b[1mhun\x1b[0mter2\n');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, redact: ['hunter2'], out })).toBe(0);

    for (const file of RUN_FILES) {
      expect(visibleText(file, readFileSync(join(out, file), 'utf8')), file).not.toContain('hunter2');
    }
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

  it('fails and records png: false with the reason when chrome writes no terminal.png', async () => {
    const { out } = installTools('ready\n', 'ready\n', { chromeWritesPng: false });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, out })).toBe(1);

    expect(existsSync(join(out, 'terminal.png'))).toBe(false);
    const metadata = JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8')) as { png: boolean; png_error?: string };
    expect(metadata.png).toBe(false);
    expect(metadata.png_error).toContain('terminal.png');
  });

  it('runs chrome with a throwaway profile', async () => {
    const { out, chromeLog } = installTools('ready\n', 'ready\n');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, out })).toBe(0);

    expect(readFileSync(chromeLog, 'utf8')).toMatch(/--user-data-dir=\S+/);
  });

  it('adds --no-sandbox to chrome when run as root', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    const { out, chromeLog } = installTools('ready\n', 'ready\n');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, out })).toBe(0);

    expect(readFileSync(chromeLog, 'utf8')).toContain('--no-sandbox');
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

  it('masks a secret that only the text between escape sequences shows, in terminal-raw.ansi as well', async () => {
    const secret = 'sk-123456789012';
    const dir = tempDir();
    const stream = join(dir, 'stream.ans');
    const pipeCommand = join(dir, 'pipe-command');
    writeFileSync(stream, `\x1b[1;1HKey\x1b[1;10H${secret}\n`);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // A fake tmux: when the command is respawned, the pane's output is the stream, written through the pipe-pane command.
    writeFileSync(
      join(bin, 'tmux'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *display-message*) echo "80 24" ;;',
        `  *"pipe-pane -o"*) for a do last="$a"; done; printf '%s' "$last" > '${pipeCommand}' ;;`,
        `  *respawn-pane*) cat '${stream}' | sh -c "$(cat '${pipeCommand}')" ;;`,
        `  *capture-pane*) echo "Key         ${secret}" ;;`,
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'tmux'), 0o755);
    process.env.PATH = `${bin}:${savedPath ?? ''}`;
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ run: 'unused', out, browser: false, dwellMs: 0 })).toBe(0);

    for (const file of RUN_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain(secret);
    }
  });
});

describe('captureTerminalCommand --from-file redaction', () => {
  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  it('redacts matches in an ANSI file without splitting or corrupting its escape sequences', async () => {
    const dir = tempDir();
    const input = join(dir, 'in.ans');
    writeFileSync(input, '\x1b[31mhun\x1b[0mter2\x1b[32m 42\x1b[0m\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: input, redact: ['hunter2'], redactRegex: ['[0-9]+'], out })).toBe(0);

    const ansi = readFileSync(join(out, 'terminal-ansi.txt'), 'utf8');
    expect(stripAnsi(ansi)).not.toContain('hunter2');
    expect(stripAnsi(ansi)).not.toContain('42');
    expect(ansi).not.toContain('[***');
  });
});
