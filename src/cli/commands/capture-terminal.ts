/**
 * `omc capture-terminal` - save a terminal pane, or saved ANSI text, as UI and TUI review evidence.
 *
 * `--pane` captures a tmux pane twice: plain text (`capture-pane -p`) and ANSI text (`capture-pane -e -p`). A cmux or
 * herdr pane goes through the team pane capture, which returns plain text, so its ANSI file equals the plain file and
 * metadata records `ansi: false`. `--from-file` reads ANSI text that was saved earlier. Every run writes `terminal.txt`,
 * `terminal-ansi.txt`, `terminal.html` and `metadata.json` into the output directory. Secrets in the captured text are masked unless `--no-mask` is given.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { captureTeamPane, isCmuxSurfaceTarget, isHerdrPaneId } from '../../team/tmux-session.js';
import { stripAnsi } from '../../utils/string-width.js';
import { tmuxExec } from '../tmux-utils.js';

const DEFAULT_FIXTURE_COLS = 80;
const DEFAULT_FIXTURE_ROWS = 24;

export interface CaptureTerminalOptions {
  pane?: string;
  fromFile?: string;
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
  command: string;
  source: 'live' | 'fixture';
}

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

function paneSize(pane: string): { cols: number; rows: number } {
  const [cols, rows] = tmuxExec(['display-message', '-p', '-t', pane, '#{pane_width} #{pane_height}'])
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
  const { cols, rows } = paneSize(pane);
  return {
    plain: tmuxExec(['capture-pane', '-p', '-t', pane]),
    ansi: tmuxExec(['capture-pane', '-e', '-p', '-t', pane]),
    ansiPreserved: true,
    cols,
    rows,
    command: 'tmux capture-pane',
    source: 'live',
  };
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

function writeEvidence(out: string, capture: TerminalCapture): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'terminal.txt'), capture.plain);
  writeFileSync(join(out, 'terminal-ansi.txt'), capture.ansi);
  writeFileSync(join(out, 'terminal.html'), htmlDocument(sgrToHtml(capture.ansi)));
  const metadata = {
    cols: capture.cols,
    rows: capture.rows,
    capturedAt: new Date().toISOString(),
    command: capture.command,
    source: capture.source,
    ansi: capture.ansiPreserved,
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
  const { pane, fromFile, out } = options;
  let capture: TerminalCapture;
  try {
    if (fromFile !== undefined) {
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
    writeEvidence(out, options.mask === false ? capture : { ...capture, plain: maskSecrets(capture.plain), ansi: maskSecrets(capture.ansi) });
  } catch (error) {
    console.error(`capture-terminal: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log(`terminal evidence written to ${out}`);
  return 0;
}
