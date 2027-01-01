/**
 * The bridge access of the phone's session through the Bash tool: four permission rules for the bridge launcher, the
 * environment, and how the session calls the commands. The launcher itself is written by setup (python-env.ts,
 * writeBridgeLauncher), so this access writes no file. The bridge folder and the command come only from the context.
 */
import type { DriverContext } from '../session-driver.js';
import type { BridgeAccess } from '../session-settings.js';

const COMMANDS = ['wait', 'say', 'answer', 'later'] as const;

/** The bridge access the Bash variant gives the session. The driver does not know which variant it is. */
export function bridgeAccess(ctx: DriverContext): BridgeAccess {
  const command = bridgeCommandText(ctx.bridgeCommand);
  return {
    allow: COMMANDS.map((name) => `Bash(${command} ${name} *)`),
    // The launcher exports its own variables, so the session needs none of its own.
    env: {},
    howTo: howTo(command),
    // No file: the launcher is written by setup, and holds no key.
    files: {},
  };
}

/**
 * The launcher as the session types it: the plain path when it has no character a shell reads specially, otherwise the
 * path in single quotes. The permission rules, the instruction and the wait prompt all use this form, so the command the
 * session runs is the one its rule allows.
 */
export function bridgeCommandText(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : shellQuote(path);
}

function howTo(command: string): string {
  return [
    `Run \`${command} wait\` to wait for the caller's next turn. It prints \`TURN <n>\` blocks; the last block is the turn to answer. A line starting with \`SILENCE:\` means nothing new: run \`${command} wait\` again.`,
    `Answer turn <n> with \`${command} answer <n>\`, the answer text on stdin (a heredoc works). The command then waits for the next turn and prints it.`,
    `While turn <n> goes on, say one short sentence with \`${command} say <n>\`, the text on stdin.`,
    `To say something outside a turn, use \`${command} later\`, the text on stdin; it is spoken at the next silence.`,
    'A `wait` returns after about four minutes. Run these commands in the foreground.',
  ].join('\n');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
