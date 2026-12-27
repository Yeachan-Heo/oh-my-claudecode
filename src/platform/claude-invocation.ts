/**
 * How to launch the claude command: directly on POSIX, or through cmd.exe on Windows so a .cmd shim works there.
 * `omc term` and `omc attention` take their invocation from here, so the platform rule lives in one place.
 */
import { quoteForCmd } from '../cli/tmux-utils.js';

export interface ClaudeInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/** Resolve how to launch claude: directly on POSIX, or through cmd.exe so a .cmd shim works on Windows. */
export function claudeInvocation(
  args: string[],
  platform: NodeJS.Platform = process.platform,
  comspec: string | undefined = process.env.COMSPEC,
): ClaudeInvocation {
  if (platform !== 'win32') {
    return { command: 'claude', args, windowsVerbatimArguments: false };
  }
  return {
    command: comspec || 'cmd.exe',
    args: ['/d', '/s', '/c', ['claude', ...args].map(quoteForCmd).join(' ')],
    windowsVerbatimArguments: true,
  };
}
