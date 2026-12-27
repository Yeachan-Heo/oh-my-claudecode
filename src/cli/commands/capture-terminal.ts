/**
 * `omc capture-terminal` - save a terminal pane, or saved ANSI text, as UI and TUI review evidence.
 *
 * `--pane` captures a tmux pane twice: plain text (`capture-pane -p -J`) and ANSI text (`capture-pane -e -p -J`). `-J` joins a
 * line that tmux wrapped, so masking sees a secret as one run. Text that the application wrapped itself (a line break and
 * indentation written by the program, as a TUI does) is not joined: masking runs per line, so a secret that the program
 * breaks across lines can leave its tail unmasked in all four files. A cmux or
 * herdr pane goes through the team pane capture, which returns plain text, so its ANSI file equals the plain file and
 * metadata records `ansi: false`. `--from-file` reads ANSI text that was saved earlier. Every run writes `terminal.txt`,
 * `terminal-ansi.txt`, `terminal.html` and `metadata.json` into the output directory.
 *
 * Masking is on by default (`--no-mask` turns it off). The masking pass has two costs for the reader of the evidence:
 * - When redaction or masking changes the plain text, the ANSI file and the HTML are written from the sanitized plain text with
 *   no colour, and `metadata.json` records `ansi: false`. An escape sequence inside a secret would split it for the patterns.
 *   Escape sequences other than SGR colour codes are dropped from the sanitized ANSI files.
 * - It also masks any run of 32 or more letters, digits, `+`, `_` and `-` that holds both a letter and a digit (a UUID,
 *   a 32-character hash, a long mixed identifier) as `***`. Such an id is gone from the evidence unless `--no-mask` is given.
 *
 * `--run <command>` starts the command in a private tmux server, sends the `--input` steps, captures the pane, and also
 * writes `terminal-raw.ansi` (the pane stream) and `terminal.png` (Chrome screenshot of `terminal.html`, skipped by
 * `--no-browser`). The command is left out of metadata.json. `--redact` and `--redact-regex` replace matches in every file
 * before masking. A run that cannot render terminal.png exits 1; metadata.json is still written, with `png: false` and
 * `png_error`. Chrome gets a throwaway profile, and `--no-sandbox` only when run as root.
 *
 * Redaction and masking act on the text between escape sequences, never inside one. The sanitized pane stream is written
 * after its pipe has closed, on every exit path (also a failed run and a signal); the raw stream lives in a private file until then.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { redactTokens } from '../../notifications/redact.js';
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
/** Most of the pane stream that `--run` keeps; the stream is cut at this size and metadata.json records the cut. */
const RAW_LIMIT_BYTES = 32 * 1024 * 1024;
const WAIT_FOR = /^\{WaitFor:(.+)\}$/s;
const WAIT_POLL_MS = 50;
const CHROME_BINARIES = ['chrome', 'chromium', 'google-chrome'];
const CHROME_TIMEOUT_MS = 60_000;
const PIPE_DRAIN_TIMEOUT_MS = 5_000;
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
/** Colours a reversed span takes when no colour is set: the page background and the page text. */
const PAGE_BACKGROUND = '#ffffff';
const PAGE_TEXT = '#000000';
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];
const SGR = /\x1b\[([0-9;]*)m/g;

interface SgrState {
  color: string | null;
  background: string | null;
  bold: boolean;
  reverse: boolean;
}

const isChannel = (value: number | undefined): value is number => value !== undefined && Number.isInteger(value) && value >= 0 && value <= 255;

const rgb = (red: number, green: number, blue: number): string => `rgb(${red},${green},${blue})`;

/** Colour of an index of the xterm 256-colour palette (`38;5;N` and `48;5;N`). */
function paletteColor(index: number | undefined): string | null {
  if (!isChannel(index)) return null;
  if (index < 8) return ANSI_COLORS[index] ?? null;
  if (index < 16) return ANSI_BRIGHT_COLORS[index - 8] ?? null;
  if (index < 232) {
    const cube = index - 16;
    return rgb(CUBE_LEVELS[Math.floor(cube / 36)]!, CUBE_LEVELS[Math.floor(cube / 6) % 6]!, CUBE_LEVELS[cube % 6]!);
  }
  const grey = 8 + (index - 232) * 10;
  return rgb(grey, grey, grey);
}

/**
 * The colour of an extended SGR group that follows `38`, `48` or `58`: `5;N` (palette) or `2;R;G;B` (truecolour).
 * `used` counts the parameters the group takes, so the caller skips them.
 */
function extendedColor(params: number[], start: number): { color: string | null; used: number } {
  if (params[start] === 5) return { color: paletteColor(params[start + 1]), used: 2 };
  if (params[start] === 2) {
    const red = params[start + 1];
    const green = params[start + 2];
    const blue = params[start + 3];
    if (isChannel(red) && isChannel(green) && isChannel(blue)) return { color: rgb(red, green, blue), used: 4 };
    return { color: null, used: 4 };
  }
  return { color: null, used: 0 };
}

/** Apply the parameters of one SGR sequence to the state, in order. */
function applySgr(state: SgrState, params: number[]): void {
  for (let i = 0; i < params.length; i++) {
    const code = params[i]!;
    if (code === 0) {
      state.color = null;
      state.background = null;
      state.bold = false;
      state.reverse = false;
    } else if (code === 1) state.bold = true;
    else if (code === 22) state.bold = false;
    else if (code === 7) state.reverse = true;
    else if (code === 27) state.reverse = false;
    else if (code >= 30 && code <= 37) state.color = ANSI_COLORS[code - 30] ?? null;
    else if (code === 39) state.color = null;
    else if (code >= 40 && code <= 47) state.background = ANSI_COLORS[code - 40] ?? null;
    else if (code === 49) state.background = null;
    else if (code >= 90 && code <= 97) state.color = ANSI_BRIGHT_COLORS[code - 90] ?? null;
    else if (code >= 100 && code <= 107) state.background = ANSI_BRIGHT_COLORS[code - 100] ?? null;
    else if (code === 38 || code === 48 || code === 58) {
      const extended = extendedColor(params, i + 1);
      i += extended.used;
      // 58 sets the underline colour, which is not rendered.
      if (code === 38 && extended.color !== null) state.color = extended.color;
      if (code === 48 && extended.color !== null) state.background = extended.color;
    }
  }
}

/** The inline style of the state; a reversed state swaps its colours. Empty when nothing is set. */
function sgrStyle(state: SgrState): string {
  let color = state.color;
  let background = state.background;
  if (state.reverse) {
    [color, background] = [background ?? PAGE_BACKGROUND, color ?? PAGE_TEXT];
  }
  return [
    color !== null ? `color:${color}` : '',
    background !== null ? `background-color:${background}` : '',
    state.bold ? 'font-weight:bold' : '',
  ]
    .filter(Boolean)
    .join(';');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render SGR sequences as `span` elements: foreground and background colours (16 colours, the 256-colour palette and
 * truecolour), bold and reverse video. A sequence closes the open span and opens one with the new state, if it sets
 * anything. Every other escape sequence is dropped. Text is HTML-escaped.
 */
export function sgrToHtml(text: string): string {
  let html = '';
  const state: SgrState = { color: null, background: null, bold: false, reverse: false };
  let spanOpen = false;
  let last = 0;
  for (const match of text.matchAll(SGR)) {
    html += escapeHtml(stripAnsi(text.slice(last, match.index)));
    last = match.index + match[0].length;
    if (spanOpen) {
      html += '</span>';
      spanOpen = false;
    }
    applySgr(state, match[1] === '' ? [0] : match[1].split(';').map(Number));
    const style = sgrStyle(state);
    if (style !== '') {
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
    plain: tmux(['capture-pane', '-p', '-J', '-t', pane]),
    ansi: tmux(['capture-pane', '-e', '-p', '-J', '-t', pane]),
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

/** Sleeps on the calling thread, for the drain that runs in the signal handler, where nothing can be awaited. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  while (!tmux(['capture-pane', '-p', '-J', '-S', '-', '-t', RUN_TARGET]).includes(text)) {
    if (Date.now() >= deadline) throw new Error(`text "${text}" did not appear in the pane within ${timeoutMs} ms`);
    await sleep(WAIT_POLL_MS);
  }
}

/** tmux ends an argument at a `;` that is its last character; a backslash before that `;` keeps it as text. */
function tmuxArg(arg: string): string {
  return arg.endsWith(';') ? `${arg.slice(0, -1)}\\;` : arg;
}

/** tmux expands `#` and `%` in a pipe-pane command (formats and strftime), so each is doubled to reach the shell as written. */
function tmuxFormat(text: string): string {
  return text.replace(/#/g, '##').replace(/%/g, '%%');
}

/**
 * Writes the pane stream to `terminal-raw.ansi`: sanitized, or as captured when masking is off. Returns true when the stream
 * reached RAW_LIMIT_BYTES, so the evidence is known to be cut short.
 */
function writeRawEvidence(out: string, streamFile: string, sanitize: TextSanitizer | undefined): boolean {
  const raw = readFileSync(streamFile);
  atomicWriteFileSync(join(out, RAW_FILE), sanitize ? sanitizeAnsi(raw.toString('utf8'), sanitize).ansi : raw);
  return raw.length >= RAW_LIMIT_BYTES;
}

/**
 * Run the command in a private tmux server (its own socket, so the user's tmux is untouched), feed it the inputs,
 * capture the pane and write the sanitized pane stream to `terminal-raw.ansi`. The raw stream is kept in a private directory
 * outside `out` and removed on every path. The server is killed in every case, also on a signal.
 */
async function runInPrivatePane(
  out: string,
  settings: RunSettings,
  sanitize: TextSanitizer | undefined,
): Promise<{ capture: TerminalCapture; serverKilled: boolean; rawTruncated: boolean }> {
  mkdirSync(out, { recursive: true });
  const workDir = mkdtempSync(join(tmpdir(), 'omc-capture-run-'));
  const streamFile = join(workDir, RAW_FILE);
  const doneFile = join(workDir, 'done');
  writeFileSync(streamFile, '', { mode: 0o600 });
  const socket = `omc-capture-${process.pid}-${randomBytes(4).toString('hex')}`;
  const tmux: TmuxRun = (args) => tmuxExec(['-L', socket, '-f', '/dev/null', ...args.map(tmuxArg)]);
  let piping = false;
  let serverKilled = false;
  let rawTruncated = false;
  let finished = false;
  /** Closes the pipe and waits until its `cat` has written the last output. False when that did not happen in time. */
  const drainStream = (): boolean => {
    if (!piping) return true;
    try {
      tmux(['pipe-pane', '-t', RUN_TARGET]);
    } catch {
      return false;
    }
    const deadline = Date.now() + PIPE_DRAIN_TIMEOUT_MS;
    while (!existsSync(doneFile)) {
      if (Date.now() >= deadline) return false;
      sleepSync(WAIT_POLL_MS);
    }
    return true;
  };
  /**
   * Ends the run, once: the stream is complete before it is written, the server is killed, and the private directory is removed
   * on every path. `terminal-raw.ansi` is not written when the stream cannot be completed, so no partial output is left in the
   * evidence.
   */
  const finish = (): void => {
    if (finished) return;
    finished = true;
    try {
      const drained = drainStream();
      try {
        tmux(['kill-server']);
        serverKilled = true;
      } catch (error) {
        console.error(`capture-terminal: kill-server failed: ${errorMessage(error)}`);
      }
      if (drained) rawTruncated = writeRawEvidence(out, streamFile, sanitize);
      else rmSync(join(out, RAW_FILE), { force: true });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    try {
      finish();
    } finally {
      process.exit(128 + (osConstants.signals[signal] ?? 0));
    }
  };
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, onSignal);

  let capture: TerminalCapture;
  try {
    // A placeholder keeps the pane alive until the pipe is set, so the command's first output is not lost.
    tmux(['new-session', '-d', '-s', RUN_SESSION, '-x', String(RUN_COLS), '-y', String(RUN_ROWS), 'sleep 86400']);
    tmux(['set-option', '-g', 'remain-on-exit', 'on']);
    // The pipe's head appends the stream up to its size limit; the shell then writes the done file, which tells that head has
    // written its last output.
    tmux([
      'pipe-pane',
      '-o',
      '-t',
      RUN_TARGET,
      `head -c ${RAW_LIMIT_BYTES} >> ${tmuxFormat(quoteShellArg(streamFile))}; : > ${tmuxFormat(quoteShellArg(doneFile))}`,
    ]);
    piping = true;
    tmux(['respawn-pane', '-k', '-t', RUN_TARGET, settings.command]);
    for (const input of settings.inputs) await sendInput(tmux, input, settings.waitForTimeoutMs);
    await sleep(settings.dwellMs);
    capture = { ...captureTmuxPane(RUN_TARGET, tmux), source: 'live' };
  } finally {
    finish();
    for (const signal of signals) process.off(signal, onSignal);
  }
  return { capture, serverKilled, rawTruncated };
}

/**
 * Render terminal.html with headless Chrome; the first binary found on PATH is used. Chrome gets a throwaway profile, so a
 * running Chrome does not take the request, and `--no-sandbox` only when run as root (Chrome refuses its sandbox as root).
 * A run that ends without terminal.png is a failure.
 */
function renderPng(out: string): void {
  const png = join(out, 'terminal.png');
  const page = pathToFileURL(join(out, 'terminal.html')).href;
  const profile = mkdtempSync(join(tmpdir(), 'omc-capture-chrome-'));
  const sandbox = process.getuid?.() === 0 ? ['--no-sandbox'] : [];
  try {
    for (const binary of CHROME_BINARIES) {
      const result = spawnSync(
        binary,
        ['--headless', '--disable-gpu', ...sandbox, `--user-data-dir=${profile}`, `--screenshot=${png}`, '--window-size=1200,800', page],
        { encoding: 'utf8', timeout: CHROME_TIMEOUT_MS, windowsHide: true },
      );
      if (result.error) {
        if ((result.error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw result.error;
      }
      if (result.status !== 0) throw new Error(`${binary} exited with status ${result.status}: ${result.stderr.trim()}`);
      if (!existsSync(png)) throw new Error(`${binary} exited without writing terminal.png`);
      return;
    }
    throw new Error(`no Chrome binary found (tried ${CHROME_BINARIES.join(', ')}); pass --no-browser to skip terminal.png`);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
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
  atomicWriteFileSync(join(out, 'terminal.txt'), capture.plain);
  atomicWriteFileSync(join(out, 'terminal-ansi.txt'), capture.ansi);
  atomicWriteFileSync(join(out, 'terminal.html'), htmlDocument(sgrToHtml(capture.ansi)));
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
  atomicWriteFileSync(join(out, 'metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`);
}

/**
 * An escape sequence or a C0 control character other than tab, newline and carriage return, as one split pattern. SGR colour
 * and style codes come first, so a split keeps them; every other match is removed before masking.
 */
const ESCAPE_OR_CONTROL =
  /(\x1b\[[0-9;]*m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[ -/]*[0-~]|[\x00-\x08\x0b\x0c\x0e-\x1f])/;

/** The only escape sequences the sanitized ANSI evidence keeps: SGR colour and style codes. */
const SGR_SEQUENCE = /^\x1b\[[0-9;]*m$/;

type TextSanitizer = (text: string) => string;

// The prose pass masks the value of an Authorization header that names Bot or Bearer, of any length. The token-shaped pass
// masks a bare Bot or Bearer token that has no header word before it.
function maskTerminalText(text: string): string {
  return maskSecrets(redactTokens(redactTokens(text, { prose: true }), { tokenShapedAuthorization: true }));
}

/**
 * A mask the sanitizers insert: a run of `*`, a second run after a space (`*** ***`), and the quote a mask may end with. Inside JSON that
 * quote is escaped (`***\"`), so the backslashes before it are part of the mask too.
 */
const MASK_IN_OUTPUT = /\*+(?:[ \t]\*+)?(?:\\*["'])?/g;

/**
 * The characters of `source` that `masked` keeps. `masked` is `source` with some parts replaced by masks, so without the masks it is a
 * subsequence of `source`. The leftmost and the rightmost placement of that subsequence fix the index of each of its characters in every
 * placement; a character whose two indexes agree is kept, and every other character counts as masked, so the result errs towards masking.
 */
function keptChars(source: string, masked: string): Uint8Array {
  const kept = new Uint8Array(source.length);
  if (masked === source) return kept.fill(1);
  const rest = masked.replace(MASK_IN_OUTPUT, '');
  const first = new Int32Array(rest.length);
  let at = 0;
  for (let k = 0; k < rest.length; k++) {
    const p = source.indexOf(rest.charAt(k), at);
    if (p === -1) return kept;
    first[k] = p;
    at = p + 1;
  }
  at = source.length - 1;
  for (let k = rest.length - 1; k >= 0; k--) {
    const p = source.lastIndexOf(rest.charAt(k), at);
    if (p === first[k]) kept[p] = 1;
    at = p - 1;
  }
  return kept;
}

/**
 * The sanitized text for `chunkings`. Each chunking splits the same plain text into consecutive chunks, and each chunk is sanitized on
 * its own, so a sanitizer sees a chunk's start and end as text boundaries; no sanitizer runs on text another one already changed. When
 * the chunkings that change the text agree on the result, that result is returned. When they disagree, a character is kept only if every
 * chunking keeps it, and each run of masked characters becomes one REDACTED mask.
 */
function sanitizeUnion(chunkings: readonly (readonly string[])[], sanitize: TextSanitizer): string {
  const plain = chunkings[0].join('');
  const sanitized = chunkings.map((chunks) => chunks.map((chunk) => sanitize(chunk)));
  const outputs = new Set(sanitized.map((outs) => outs.join('')).filter((out) => out !== plain));
  if (outputs.size === 0) return plain;
  if (outputs.size === 1) return [...outputs][0];
  const keep = new Uint8Array(plain.length).fill(1);
  chunkings.forEach((chunks, c) => {
    let offset = 0;
    chunks.forEach((chunk, j) => {
      const kept = keptChars(chunk, sanitized[c][j]);
      for (let i = 0; i < chunk.length; i++) keep[offset + i] &= kept[i];
      offset += chunk.length;
    });
  });
  const out: string[] = [];
  for (let i = 0; i < plain.length; i++) {
    if (keep[i] === 1) out.push(plain.charAt(i));
    else if (out[out.length - 1] !== REDACTED) out.push(REDACTED);
  }
  return out.join('');
}

/**
 * Sanitizes ANSI text. The plain text is read in three cuts: whole; cut at every sequence (each piece is sanitized on its own, so a
 * sequence is a word boundary); and cut only at the sequences that are not SGR (so a colour inside a word does not split it, while a
 * cursor move still does). `text` is sanitizeUnion over the three cuts. The ANSI output keeps the colour only when nothing changes
 * (`preserved`); otherwise it is `text` with no colour, because the colour cannot be kept without the split.
 */
function sanitizeAnsi(ansi: string, sanitizeText: TextSanitizer): { ansi: string; text: string; preserved: boolean } {
  // Odd parts are the matched sequences and controls: SGR is kept, anything else is dropped.
  const parts = ansi.split(ESCAPE_OR_CONTROL).map((part, index) => (index % 2 === 0 || SGR_SEQUENCE.test(part) ? part : ''));
  const cleaned = parts.join('');
  const pieces = parts.filter((_, index) => index % 2 === 0).map((piece) => stripAnsi(piece));
  const plain = pieces.join('');
  // The same pieces with the SGR cuts joined. A dropped sequence is '' in `parts`, so it still cuts; an SGR sequence joins its two pieces.
  const acrossSgr: string[] = [pieces[0]];
  parts.forEach((separator, index) => {
    if (index % 2 === 0) return;
    if (SGR_SEQUENCE.test(separator)) acrossSgr[acrossSgr.length - 1] += pieces[(index + 1) / 2];
    else acrossSgr.push(pieces[(index + 1) / 2]);
  });
  const text = sanitizeUnion([[plain], pieces, acrossSgr], sanitizeText);
  const preserved = text === plain && plain === stripAnsi(cleaned);
  return preserved ? { ansi: cleaned, text, preserved } : { ansi: text, text, preserved };
}

/**
 * Sanitizes the evidence. The plain text comes from the ANSI snapshot that is written, because a live pane can change between
 * the plain and ANSI reads. Colour is kept only when sanitizing leaves that text as it was; otherwise the ANSI file and the
 * HTML carry the sanitized plain text, with no colour.
 */
function sanitizeCapture(capture: TerminalCapture, sanitizeText: TextSanitizer): TerminalCapture {
  const { ansi, text, preserved } = sanitizeAnsi(capture.ansi, sanitizeText);
  return { ...capture, plain: text, ansi, ansiPreserved: capture.ansiPreserved && preserved };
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
  const mask = options.mask !== false;
  const redacting = (options.redact?.length ?? 0) > 0 || (options.redactRegex?.length ?? 0) > 0;
  // Undefined with --no-mask and nothing to redact: the capture is written as it was read.
  const sanitize: TextSanitizer | undefined =
    mask || redacting
      ? (text) => (mask ? maskTerminalText(redact(text)) : redact(text))
      : undefined;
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
      // An earlier --run in this directory must not pass for this run: its screenshot and record go before the run starts.
      for (const name of ['terminal.png', 'metadata.json']) rmSync(join(out, name), { force: true });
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
      extra.raw_truncated = result.rawTruncated;
      if (options.sourceLabel !== undefined) extra.source_label = sanitize ? sanitize(options.sourceLabel) : options.sourceLabel;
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
    const evidence = sanitize ? sanitizeCapture(capture, sanitize) : capture;
    writeTextEvidence(out, evidence);
    // The metadata is written before a failed render is reported, so the run leaves its record: png is false with the reason.
    let renderError: string | undefined;
    if (run !== undefined) {
      extra.png = false;
      if (options.browser !== false) {
        try {
          renderPng(out);
          extra.png = true;
        } catch (error) {
          renderError = errorMessage(error);
          extra.png_error = renderError;
        }
      }
    }
    writeMetadata(out, evidence, extra);
    if (renderError !== undefined) throw new Error(renderError);
  } catch (error) {
    console.error(`capture-terminal: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log(`terminal evidence written to ${out}`);
  return 0;
}
