/**
 * `omc capture-terminal` - save a terminal pane, or saved ANSI text, as UI and TUI review evidence.
 *
 * `--pane` captures a tmux pane twice: plain text (`capture-pane -p`) and ANSI text (`capture-pane -e -p`). A cmux or
 * herdr pane goes through the team pane capture, which returns plain text, so its ANSI file equals the plain file and
 * metadata records `ansi: false`. `--from-file` reads ANSI text that was saved earlier. Every run writes `terminal.txt`,
 * `terminal-ansi.txt`, `terminal.html` and `metadata.json` into the output directory. Secrets in the captured text are masked unless `--no-mask` is given.
 *
 * `--run <command>` starts the command in a private tmux server, sends the `--input` steps, captures the pane, and also
 * writes `terminal-raw.ansi` (the pane stream) and `terminal.png` (Chrome screenshot of `terminal.html`, skipped by
 * `--no-browser`). The command is left out of metadata.json. `--redact` and `--redact-regex` replace matches in every file.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { captureTeamPane, isCmuxSurfaceTarget, isHerdrPaneId } from '../../team/tmux-session.js';
import { stripAnsi } from '../../utils/string-width.js';
import { quoteShellArg, tmuxExec } from '../tmux-utils.js';

const DEFAULT_FIXTURE_COLS = 80;
const DEFAULT_FIXTURE_ROWS = 24;
const DEFAULT_DWELL_MS = 500;
const DEFAULT_WAIT_FOR_TIMEOUT_MS = 10_000;
const RUN_SESSION = 'capture';
const RUN_TARGET = `${RUN_SESSION}:0.0`;
const RUN_COLS = 120;
const RUN_ROWS = 40;
const RAW_FILE = 'terminal-raw.ansi';
const WAIT_FOR = /^\{WaitFor:(.+)\}$/s;
const WAIT_POLL_MS = 50;
const CHROME_BINARIES = ['chrome', 'chromium', 'google-chrome'];
const CHROME_TIMEOUT_MS = 60_000;
const REDACTED = '***';

export interface CaptureTerminalOptions {
  pane?: string;
  fromFile?: string;
  /** Shell command to run in a private tmux pane; its output is captured. */
  run?: string;
  /** `--run` steps: `{Enter}`, `{WaitFor:text}`, or literal text sent as typed keys. */
  input?: string[];
  /** Pause before the `--run` capture, in milliseconds. Default: 500. */
  dwellMs?: number;
  /** Longest wait for one `{WaitFor:text}` step, in milliseconds. Default: 10000. */
  waitForTimeoutMs?: number;
  /** Written to metadata.json as `source_label` with `--run`. */
  sourceLabel?: string;
  /** Literal texts replaced with `***` in every evidence file before masking. */
  redact?: string[];
  /** Regular expressions whose matches are replaced with `***` in every evidence file before masking. */
  redactRegex?: string[];
  /** `false` when the caller passes `--no-browser`: no terminal.png is rendered. Default: rendered with `--run`. */
  browser?: boolean;
  out: string;
  cols?: number;
  rows?: number;
  /** Mask secrets in the captured text; `false` when the caller passes `--no-mask`. Default: masked. */
  mask?: boolean;
}

interface TerminalCapture {
  plain: string;
  ansi: string;
  /** True when `ansi` keeps the escape sequences of its source (tmux `-e`, or a saved ANSI file). */
  ansiPreserved: boolean;
  cols: number | null;
  rows: number | null;
  /** Absent for `--run`, so metadata.json does not carry the command. */
  command?: string;
  source: 'live' | 'fixture';
}

/** Runs tmux with the given arguments and returns its stdout. */
type TmuxRun = (args: string[]) => string;

/** xterm palette for SGR 30-37 and 90-97. */
const ANSI_COLORS = ['#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5'];
const ANSI_BRIGHT_COLORS = ['#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff'];
const SGR = /\x1b\[([0-9;]*)m/g;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render SGR colour and bold sequences as `span` elements. A reset closes the open span; every other escape
 * sequence is dropped. Text is HTML-escaped.
 */
export function sgrToHtml(text: string): string {
  let html = '';
  let color: string | null = null;
  let bold = false;
  let spanOpen = false;
  let last = 0;
  for (const match of text.matchAll(SGR)) {
    html += escapeHtml(stripAnsi(text.slice(last, match.index)));
    last = match.index + match[0].length;
    if (spanOpen) {
      html += '</span>';
      spanOpen = false;
    }
    for (const param of match[1] === '' ? ['0'] : match[1].split(';')) {
      const code = Number(param);
      if (code === 0) {
        color = null;
        bold = false;
      } else if (code === 1) bold = true;
      else if (code === 22) bold = false;
      else if (code === 39) color = null;
      else if (code >= 30 && code <= 37) color = ANSI_COLORS[code - 30] ?? null;
      else if (code >= 90 && code <= 97) color = ANSI_BRIGHT_COLORS[code - 90] ?? null;
    }
    if (color !== null || bold) {
      const style = [color !== null ? `color:${color}` : '', bold ? 'font-weight:bold' : ''].filter(Boolean).join(';');
      html += `<span style="${style}">`;
      spanOpen = true;
    }
  }
  html += escapeHtml(stripAnsi(text.slice(last)));
  if (spanOpen) html += '</span>';
  return html;
}

function htmlDocument(body: string): string {
  return `<!doctype html>\n<meta charset="utf-8">\n<pre style="font-family:monospace">${body}</pre>\n`;
}

function paneSize(pane: string, tmux: TmuxRun): { cols: number; rows: number } {
  const [cols, rows] = tmux(['display-message', '-p', '-t', pane, '#{pane_width} #{pane_height}'])
    .trim()
    .split(' ')
    .map(Number);
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) {
    throw new Error(`tmux did not report the size of pane ${pane}`);
  }
  return { cols: cols as number, rows: rows as number };
}

async function capturePane(pane: string): Promise<TerminalCapture> {
  if (isHerdrPaneId(pane) || isCmuxSurfaceTarget(pane)) {
    const plain = await captureTeamPane(pane);
    if (plain.length === 0) throw new Error(`pane ${pane} returned no text`);
    return {
      plain,
      ansi: plain,
      ansiPreserved: false,
      cols: null,
      rows: null,
      command: 'cmux or herdr pane capture',
      source: 'live',
    };
  }
  return { ...captureTmuxPane(pane, tmuxExec), command: 'tmux capture-pane', source: 'live' };
}

function captureTmuxPane(pane: string, tmux: TmuxRun): Omit<TerminalCapture, 'command' | 'source'> {
  const { cols, rows } = paneSize(pane, tmux);
  return {
    plain: tmux(['capture-pane', '-p', '-t', pane]),
    ansi: tmux(['capture-pane', '-e', '-p', '-t', pane]),
    ansiPreserved: true,
    cols,
    rows,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Builds the redaction run before masking: literal texts first, then regex matches, each replaced with `***`. */
function redactor(literals: string[], patterns: string[]): (text: string) => string {
  if (literals.some((literal) => literal === '')) throw new Error('--redact needs a non-empty text');
  const regexes = patterns.map((pattern) => new RegExp(pattern, 'g'));
  return (text) => {
    let result = text;
    for (const literal of literals) result = result.split(literal).join(REDACTED);
    for (const regex of regexes) result = result.replace(regex, REDACTED);
    return result;
  };
}

interface RunSettings {
  command: string;
  inputs: string[];
  dwellMs: number;
  waitForTimeoutMs: number;
}

/** One `--input` step: `{Enter}`, `{WaitFor:text}`, or literal text typed into the pane. */
async function sendInput(tmux: TmuxRun, input: string, waitForTimeoutMs: number): Promise<void> {
  if (input === '{Enter}') {
    tmux(['send-keys', '-t', RUN_TARGET, 'Enter']);
    return;
  }
  const wait = WAIT_FOR.exec(input);
  if (wait) {
    await waitForText(tmux, wait[1] ?? '', waitForTimeoutMs);
    return;
  }
  tmux(['send-keys', '-t', RUN_TARGET, '-l', '--', input]);
}

async function waitForText(tmux: TmuxRun, text: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!tmux(['capture-pane', '-p', '-t', RUN_TARGET]).includes(text)) {
    if (Date.now() >= deadline) throw new Error(`text "${text}" did not appear in the pane within ${timeoutMs} ms`);
    await sleep(WAIT_POLL_MS);
  }
}

/**
 * Run the command in a private tmux server (its own socket, so the user's tmux is untouched), feed it the inputs,
 * capture the pane and write the pane stream to `terminal-raw.ansi`. The server is killed in every case, also on a signal.
 */
async function runInPrivatePane(
  out: string,
  settings: RunSettings,
  sanitize: (text: string) => string,
): Promise<{ capture: TerminalCapture; serverKilled: boolean }> {
  mkdirSync(out, { recursive: true });
  const streamFile = join(out, RAW_FILE);
  writeFileSync(streamFile, '');
  const socket = `omc-capture-${process.pid}-${randomBytes(4).toString('hex')}`;
  const tmux: TmuxRun = (args) => tmuxExec(['-L', socket, '-f', '/dev/null', ...args]);
  let serverKilled = false;
  const killServer = (): void => {
    try {
      tmux(['kill-server']);
      serverKilled = true;
    } catch (error) {
      console.error(`capture-terminal: kill-server failed: ${errorMessage(error)}`);
    }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    killServer();
    process.exit(128 + (osConstants.signals[signal] ?? 0));
  };
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, onSignal);

  let capture: TerminalCapture;
  try {
    // A placeholder keeps the pane alive until the pipe is set, so the command's first output is not lost.
    tmux(['new-session', '-d', '-s', RUN_SESSION, '-x', String(RUN_COLS), '-y', String(RUN_ROWS), 'sleep 86400']);
    tmux(['set-option', '-g', 'remain-on-exit', 'on']);
    tmux(['pipe-pane', '-o', '-t', RUN_TARGET, `cat >> ${quoteShellArg(streamFile)}`]);
    tmux(['respawn-pane', '-k', '-t', RUN_TARGET, settings.command]);
    for (const input of settings.inputs) await sendInput(tmux, input, settings.waitForTimeoutMs);
    await sleep(settings.dwellMs);
    capture = { ...captureTmuxPane(RUN_TARGET, tmux), source: 'live' };
  } finally {
    killServer();
    for (const signal of signals) process.off(signal, onSignal);
  }
  writeFileSync(streamFile, sanitize(readFileSync(streamFile, 'utf8')));
  return { capture, serverKilled };
}

/** Render terminal.html with headless Chrome; the first binary found on PATH is used. */
function renderPng(out: string): void {
  const png = join(out, 'terminal.png');
  const page = pathToFileURL(join(out, 'terminal.html')).href;
  for (const binary of CHROME_BINARIES) {
    const result = spawnSync(binary, ['--headless', '--disable-gpu', `--screenshot=${png}`, '--window-size=1200,800', page], {
      encoding: 'utf8',
      timeout: CHROME_TIMEOUT_MS,
      windowsHide: true,
    });
    if (result.error) {
      if ((result.error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw result.error;
    }
    if (result.status !== 0) throw new Error(`${binary} exited with status ${result.status}: ${result.stderr.trim()}`);
    return;
  }
  throw new Error(`no Chrome binary found (tried ${CHROME_BINARIES.join(', ')}); pass --no-browser to skip terminal.png`);
}

function readFixture(file: string, cols: number, rows: number): TerminalCapture {
  const ansi = readFileSync(resolve(file), 'utf8');
  return {
    plain: stripAnsi(ansi),
    ansi,
    ansiPreserved: true,
    cols,
    rows,
    command: 'from-file',
    source: 'fixture',
  };
}

function writeTextEvidence(out: string, capture: TerminalCapture): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'terminal.txt'), capture.plain);
  writeFileSync(join(out, 'terminal-ansi.txt'), capture.ansi);
  writeFileSync(join(out, 'terminal.html'), htmlDocument(sgrToHtml(capture.ansi)));
}

function writeMetadata(out: string, capture: TerminalCapture, extra: Record<string, unknown>): void {
  const metadata = {
    cols: capture.cols,
    rows: capture.rows,
    capturedAt: new Date().toISOString(),
    ...(capture.command === undefined ? {} : { command: capture.command }),
    source: capture.source,
    ansi: capture.ansiPreserved,
    ...extra,
  };
  writeFileSync(join(out, 'metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`);
}

function usageError(message: string): number {
  console.error(`capture-terminal: ${message}`);
  return 2;
}

/**
 * Run `omc capture-terminal`. Returns the exit code: 0 when the evidence is written, 2 for a usage error, 1 when the
 * capture or the write fails.
 */
export async function captureTerminalCommand(options: CaptureTerminalOptions): Promise<number> {
  const { pane, fromFile, out, run } = options;
  const runOnly =
    (options.input?.length ?? 0) > 0 ||
    options.dwellMs !== undefined ||
    options.waitForTimeoutMs !== undefined ||
    options.sourceLabel !== undefined ||
    options.browser === false;
  if (run === undefined && runOnly) {
    return usageError('--input, --dwell-ms, --wait-for-timeout-ms, --source-label and --no-browser need --run');
  }
  let redact: (text: string) => string;
  try {
    redact = redactor(options.redact ?? [], options.redactRegex ?? []);
  } catch (error) {
    return usageError(`invalid --redact or --redact-regex: ${errorMessage(error)}`);
  }
  const sanitize = (text: string): string => (options.mask === false ? redact(text) : maskSecrets(redact(text)));
  try {
    let capture: TerminalCapture;
    const extra: Record<string, unknown> = {};
    if (run !== undefined) {
      if (pane !== undefined || fromFile !== undefined) {
        return usageError('--run cannot be combined with --pane or --from-file');
      }
      if (run.trim() === '') return usageError('--run needs a command');
      if (options.cols !== undefined || options.rows !== undefined) {
        return usageError(`--cols and --rows do not apply to --run; its pane is ${RUN_COLS}x${RUN_ROWS}`);
      }
      const result = await runInPrivatePane(
        out,
        {
          command: run,
          inputs: options.input ?? [],
          dwellMs: options.dwellMs ?? DEFAULT_DWELL_MS,
          waitForTimeoutMs: options.waitForTimeoutMs ?? DEFAULT_WAIT_FOR_TIMEOUT_MS,
        },
        sanitize,
      );
      capture = result.capture;
      extra.server_killed = result.serverKilled;
      if (options.sourceLabel !== undefined) extra.source_label = options.sourceLabel;
    } else if (fromFile !== undefined) {
      if (pane !== undefined) return usageError('--pane and --from-file cannot be used together');
      capture = readFixture(fromFile, options.cols ?? DEFAULT_FIXTURE_COLS, options.rows ?? DEFAULT_FIXTURE_ROWS);
    } else if (pane !== undefined) {
      if (options.cols !== undefined || options.rows !== undefined) {
        return usageError('--cols and --rows apply only to --from-file; a live pane reports its own size');
      }
      capture = await capturePane(pane);
    } else {
      return usageError('give --pane or --from-file');
    }
    const evidence = { ...capture, plain: sanitize(capture.plain), ansi: sanitize(capture.ansi) };
    writeTextEvidence(out, evidence);
    if (run !== undefined) {
      const png = options.browser !== false;
      if (png) renderPng(out);
      extra.png = png;
    }
    writeMetadata(out, evidence, extra);
  } catch (error) {
    console.error(`capture-terminal: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log(`terminal evidence written to ${out}`);
  return 0;
}
