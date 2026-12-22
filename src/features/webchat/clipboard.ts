/**
 * The system clipboard for `omc webchat`. The first tool on the PATH is used; the
 * environment variables OMC_WEBCHAT_COPY_CMD and OMC_WEBCHAT_PASTE_CMD replace the
 * search with a shell command (text on stdin for copy, text on stdout for paste).
 */

import { type SpawnSyncOptions, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { WebchatError } from './types.js';

interface ClipboardTool {
  command: string;
  args: string[];
}

// Windows: clip.exe takes the text in the console code page, so it is not used. PowerShell reads stdin and writes stdout as raw UTF-8 bytes: its `$input`
// reads the text in the console code page, which turns non-ASCII letters into other characters.
export const COPY_TOOLS: ClipboardTool[] = [
  { command: 'pbcopy', args: [] },
  { command: 'wl-copy', args: [] },
  { command: 'xclip', args: ['-selection', 'clipboard'] },
  { command: 'xsel', args: ['--clipboard', '--input'] },
  {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-Command',
      '$r = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8); Set-Clipboard -Value $r.ReadToEnd()',
    ],
  },
];

export const PASTE_TOOLS: ClipboardTool[] = [
  { command: 'pbpaste', args: [] },
  { command: 'wl-paste', args: ['--no-newline'] },
  { command: 'xclip', args: ['-selection', 'clipboard', '-o'] },
  { command: 'xsel', args: ['--clipboard', '--output'] },
  {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-Command',
      '$b = [System.Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw)); $o = [Console]::OpenStandardOutput(); $o.Write($b, 0, $b.Length); $o.Flush()',
    ],
  },
];

const COMMAND_TIMEOUT_MS = 30_000;
// A copy tool may fork into the background and keep its output open (xclip and xsel do): its output is not read, so the copy returns when the
// tool exits, not when that child closes the pipes.
const COPY_STDIO: SpawnSyncOptions['stdio'] = ['pipe', 'ignore', 'ignore'];

function isMissing(result: SpawnSyncReturns<string>): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function describeFailure(result: SpawnSyncReturns<string>): string {
  if (result.error) return result.error.message;
  return `exited with status ${result.status ?? 'unknown'}`;
}

/**
 * Puts the text on the clipboard. Returns the name of the method used. OSC 52 (the terminal sets the
 * clipboard) is the last resort when no tool is installed, and only on a terminal: elsewhere the sequence reaches nothing.
 */
export function copyClipboardText(text: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.OMC_WEBCHAT_COPY_CMD;
  if (custom) {
    const result = spawnSync(custom, { cwd, shell: true, input: text, encoding: 'utf-8', stdio: COPY_STDIO, timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (result.status !== 0) throw new WebchatError(`OMC_WEBCHAT_COPY_CMD failed: the command ${describeFailure(result)}`);
    return 'OMC_WEBCHAT_COPY_CMD';
  }
  for (const tool of COPY_TOOLS) {
    const result = spawnSync(tool.command, tool.args, { cwd, input: text, encoding: 'utf-8', stdio: COPY_STDIO, timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (isMissing(result)) continue;
    if (result.status === 0) return tool.command;
  }
  if (process.stdout.isTTY !== true) {
    throw new WebchatError('no clipboard tool found (pbcopy, wl-copy, xclip, xsel, PowerShell) and stdout is not a terminal; set OMC_WEBCHAT_COPY_CMD');
  }
  process.stdout.write(`\x1b]52;c;${Buffer.from(text, 'utf-8').toString('base64')}\x07`);
  return 'OSC 52';
}

/**
 * Reads the clipboard text. Throws a WebchatError when no reader is installed, and when the installed reader fails: a reader that fails on every
 * read (no display, no data-control protocol, a clipboard that holds an image) must not look like an empty clipboard.
 */
export function readClipboardText(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.OMC_WEBCHAT_PASTE_CMD;
  if (custom) {
    const result = spawnSync(custom, { cwd, shell: true, encoding: 'utf-8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (result.status !== 0) throw new WebchatError(`OMC_WEBCHAT_PASTE_CMD failed: the command ${describeFailure(result)}`);
    return result.stdout;
  }
  let failure: string | null = null;
  for (const tool of PASTE_TOOLS) {
    const result = spawnSync(tool.command, tool.args, { cwd, encoding: 'utf-8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (isMissing(result)) continue;
    if (result.status === 0) return result.stdout;
    failure ??= `${tool.command} ${describeFailure(result)}`;
  }
  if (failure !== null) throw new WebchatError(`${failure}; set OMC_WEBCHAT_PASTE_CMD to use another reader`);
  throw new WebchatError('no clipboard reader found; set OMC_WEBCHAT_PASTE_CMD or use --from-file');
}
