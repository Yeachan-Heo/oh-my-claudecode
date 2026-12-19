/**
 * The system clipboard for `omc webchat`. The first tool on the PATH is used; the
 * environment variables OMC_WEBCHAT_COPY_CMD and OMC_WEBCHAT_PASTE_CMD replace the
 * search with a shell command (text on stdin for copy, text on stdout for paste).
 */

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { WebchatError } from './types.js';

interface ClipboardTool {
  command: string;
  args: string[];
}

const COPY_TOOLS: ClipboardTool[] = [
  { command: 'pbcopy', args: [] },
  { command: 'wl-copy', args: [] },
  { command: 'xclip', args: ['-selection', 'clipboard'] },
  { command: 'xsel', args: ['--clipboard', '--input'] },
  { command: 'clip.exe', args: [] },
  { command: 'powershell', args: ['-NoProfile', '-Command', '$input | Set-Clipboard'] },
];

const PASTE_TOOLS: ClipboardTool[] = [
  { command: 'pbpaste', args: [] },
  { command: 'wl-paste', args: ['--no-newline'] },
  { command: 'xclip', args: ['-selection', 'clipboard', '-o'] },
  { command: 'xsel', args: ['--clipboard', '--output'] },
  { command: 'powershell', args: ['-NoProfile', '-Command', 'Get-Clipboard -Raw'] },
];

const COMMAND_TIMEOUT_MS = 30_000;

function isMissing(result: SpawnSyncReturns<string>): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function describeFailure(result: SpawnSyncReturns<string>): string {
  if (result.error) return result.error.message;
  return `exit status ${result.status ?? 'unknown'}`;
}

/**
 * Puts the text on the clipboard. Returns the name of the method used; OSC 52 (the
 * terminal sets the clipboard) is the last resort when no tool is installed.
 */
export function copyClipboardText(text: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.OMC_WEBCHAT_COPY_CMD;
  if (custom) {
    const result = spawnSync(custom, { cwd, shell: true, input: text, encoding: 'utf-8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (result.status !== 0) throw new WebchatError(`OMC_WEBCHAT_COPY_CMD failed: ${describeFailure(result)}`);
    return 'OMC_WEBCHAT_COPY_CMD';
  }
  for (const tool of COPY_TOOLS) {
    const result = spawnSync(tool.command, tool.args, { cwd, input: text, encoding: 'utf-8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (isMissing(result)) continue;
    if (result.status === 0) return tool.command;
  }
  process.stdout.write(`\x1b]52;c;${Buffer.from(text, 'utf-8').toString('base64')}\x07`);
  return 'OSC 52';
}

/**
 * Reads the clipboard text. Throws a WebchatError when no reader is installed and no command is set. A reader that is installed but exits
 * non-zero has no text to give (an empty selection, or a clipboard that holds an image), so the text is empty.
 */
export function readClipboardText(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.OMC_WEBCHAT_PASTE_CMD;
  if (custom) {
    const result = spawnSync(custom, { cwd, shell: true, encoding: 'utf-8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (result.status !== 0) throw new WebchatError(`OMC_WEBCHAT_PASTE_CMD failed: ${describeFailure(result)}`);
    return result.stdout;
  }
  let installedReaderFailed = false;
  for (const tool of PASTE_TOOLS) {
    const result = spawnSync(tool.command, tool.args, { cwd, encoding: 'utf-8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
    if (isMissing(result)) continue;
    if (result.status === 0) return result.stdout;
    installedReaderFailed = true;
  }
  if (installedReaderFailed) return '';
  throw new WebchatError('no clipboard reader found; set OMC_WEBCHAT_PASTE_CMD or use --from-file');
}
