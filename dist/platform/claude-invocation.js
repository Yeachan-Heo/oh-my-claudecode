/**
 * How to launch the claude command: directly on POSIX, or through cmd.exe on Windows so a .cmd shim works there.
 * `omc term` and `omc attention` take their invocation from here, so the platform rule lives in one place.
 */
import { quoteForCmd } from '../cli/tmux-utils.js';
/** Resolve how to launch claude: directly on POSIX, or through cmd.exe so a .cmd shim works on Windows. */
export function claudeInvocation(args, platform = process.platform, comspec = process.env.COMSPEC) {
    if (platform !== 'win32') {
        return { command: 'claude', args, windowsVerbatimArguments: false };
    }
    return {
        command: comspec || 'cmd.exe',
        args: ['/d', '/s', '/c', ['claude', ...args].map(quoteForCmd).join(' ')],
        windowsVerbatimArguments: true,
    };
}
