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
  /** The `ls -l` of the pipe's target file, taken when the pipe-pane command runs. */
  modeLog: string;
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
  const modeLog = join(dir, 'mode.log');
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
      `printf '%s\\n' "$*" >> '${log}'`,
      'case "$*" in',
      '  *display-message*) echo "120 40" ;;',
      '  *"head -c"*)',
      '    for last; do :; done',
      // tmux expands ## and %% in a pipe-pane command to # and %, as it does before the shell reads the command
      `    last=$(printf '%s' "$last" | sed -e 's/##/#/g' -e 's/%%/%/g')`,
      `    ls -l "$(printf '%s' "$last" | sed -n "s/.*>> '\\([^']*\\)'.*/\\1/p")" >> '${modeLog}'`,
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
  return { out, log, chromeLog, modeLog };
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

  it('writes the pane stream to a private file outside the evidence directory, and removes that file', async () => {
    const { out, log, modeLog } = installTools('ready\n', 'hi\n');

    expect(await captureTerminalCommand({ run: 'echo hi', dwellMs: 0, browser: false, out })).toBe(0);

    const pipe = tmuxCalls(log).find((call) => subcommandOf(call) === 'pipe-pane' && call.includes(' -o '));
    const target = /head -c \d+ >> '([^']+)'/.exec(pipe ?? '')?.[1];
    expect(target).toBeDefined();
    expect(target?.startsWith(out)).toBe(false);
    expect(readFileSync(modeLog, 'utf8')).toMatch(/^-rw-------/);
    expect(existsSync(target ?? '')).toBe(false);
    expect(readFileSync(join(out, RAW_FILE), 'utf8')).toBe('hi\n');
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({ raw_truncated: false });
  });

  it('escapes # and % in the pipe-pane path, so tmux expands them back to the private file', async () => {
    const { out, log } = installTools('ready\n', 'hi\n');
    const base = join(tempDir(), 'tmp#1%x');
    mkdirSync(base);
    const savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = base;
    try {
      expect(await captureTerminalCommand({ run: 'echo hi', dwellMs: 0, browser: false, out })).toBe(0);
    } finally {
      if (savedTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmpdir;
    }

    const pipe = tmuxCalls(log).find((call) => subcommandOf(call) === 'pipe-pane' && call.includes(' -o '));
    expect(pipe).toContain('tmp##1%%x');
    expect(readFileSync(join(out, RAW_FILE), 'utf8')).toBe('hi\n');
  });

  it('passes a trailing semicolon in --input and --run to tmux so that it reaches the command unchanged', async () => {
    const { out, log } = installTools('READY> \n', '');

    expect(
      await captureTerminalCommand({
        run: 'find . -exec wc -l {} \\;',
        input: ['SELECT 1;'],
        dwellMs: 0,
        browser: false,
        out,
      }),
    ).toBe(0);

    const calls = tmuxCalls(log);
    const sendKeys = calls.filter((call) => subcommandOf(call) === 'send-keys');
    expect(sendKeys[sendKeys.length - 1]).toMatch(/ -l -- SELECT 1\\;$/);
    const respawn = calls.find((call) => subcommandOf(call) === 'respawn-pane');
    expect(respawn).toMatch(/ capture:0\.0 find \. -exec wc -l \{\} \\\\;$/);
  });

  it('removes the terminal.png and metadata.json of an earlier run before it starts, and nothing else', async () => {
    const { out } = installTools('idle\n', '');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'terminal.png'), 'earlier screenshot');
    writeFileSync(join(out, 'metadata.json'), '{}');
    writeFileSync(join(out, 'keep.txt'), 'kept');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const code = await captureTerminalCommand({
      run: 'sh',
      input: ['{WaitFor:READY}'],
      dwellMs: 0,
      waitForTimeoutMs: 100,
      browser: false,
      out,
    });

    expect(code).toBe(1);
    expect(existsSync(join(out, 'terminal.png'))).toBe(false);
    expect(existsSync(join(out, 'metadata.json'))).toBe(false);
    expect(readFileSync(join(out, 'keep.txt'), 'utf8')).toBe('kept');
  });

  it('masks and redacts the source label as it does the other run files', async () => {
    const { out } = installTools('ready\n', 'hi\n');

    expect(
      await captureTerminalCommand({
        run: 'echo hi',
        dwellMs: 0,
        browser: false,
        redact: ['acme'],
        sourceLabel: 'acme-deploy',
        out,
      }),
    ).toBe(0);

    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({ source_label: '***-deploy' });
  });

  it('reads the whole scrollback for {WaitFor:text}, not only the visible screen', async () => {
    const { out, log } = installTools('READY> \n', '');

    expect(await captureTerminalCommand({ run: 'sh', input: ['{WaitFor:READY}'], dwellMs: 0, browser: false, out })).toBe(0);

    expect(tmuxCalls(log).some((call) => subcommandOf(call) === 'capture-pane' && call.includes(' -J -S - '))).toBe(true);
  });

  it('keeps the rest of the pane stream in terminal-raw.ansi and masks only the redacted text', async () => {
    const { out } = installTools('ready\n', 'ready\ntoken=abc123secret99\nthe end\n');

    expect(
      await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, redact: ['abc123secret99'], out }),
    ).toBe(0);

    const raw = readFileSync(join(out, RAW_FILE), 'utf8');
    expect(raw).toContain('ready');
    expect(raw).toContain('the end');
    expect(raw).toContain('***');
    expect(raw).not.toContain('abc123secret99');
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

  it('masks a secret that a control character or a charset escape splits, in every run file', async () => {
    const { out } = installTools('ready\n', 'token\x0f=\x1b(Babc123secret99\n');

    expect(await captureTerminalCommand({ run: 'echo', dwellMs: 0, browser: false, out })).toBe(0);

    for (const file of RUN_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('abc123secret99');
    }
    const raw = readFileSync(join(out, RAW_FILE), 'utf8');
    expect(raw).not.toContain('\x0f');
    expect(raw).not.toContain('\x1b(B');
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
    // process.getuid does not exist on Windows; the spy is only needed where it does. afterEach restores it.
    if (typeof process.getuid === 'function') vi.spyOn(process, 'getuid').mockReturnValue(0);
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
