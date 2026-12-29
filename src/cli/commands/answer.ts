/**
 * `omc answer` - the open questions the agents asked (ask_later), the answer to one of them, and the rejection of one (opt-in:
 * OMC_WISHLIST=1). Writing (an answer, a drop) needs the user's terminal; a script the user runs passes --from-script.
 */
import { readFileSync } from 'node:fs';
import {
  ASK_ANSWER_MAX,
  answerAsk,
  askDeliveryTarget,
  dropAsk,
  openAsks,
  plainAskText,
  sharedProjectDir,
  unreadableAsks,
} from '../../../scripts/lib/wishlist.mjs';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export interface AnswerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** The user's terminal: stdin and stdout are terminals. Defaults to the process's own. */
  terminal?: boolean;
  /** The text of `-`: the answer from stdin. Defaults to reading file descriptor 0. */
  readStdin?: () => string;
}

export interface AnswerCommandArgs {
  askId?: string;
  text?: string;
  drop?: string;
  fromScript?: boolean;
}

export interface AnswerCommandResult {
  code: number;
  stdout: string;
}

const OFF_NOTICE = 'omc answer is off: set OMC_WISHLIST=1 to list and answer questions';
const NEEDS_TERMINAL = 'omc answer writes the decision of the user: run it in the user\'s terminal (a script the user runs adds --from-script). Nothing was stored.';

// The names the host sets in its Bash commands (src/lib/session-id.ts), and CLAUDECODE. A command of an agent carries them.
const HOST_BASH_ENV = ['CLAUDECODE', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'] as const;
const AGENT_REFUSAL = 'omc answer runs from the terminal of the user of this computer, not from a command of an agent: nothing was stored.';

/** The refusal of a write that does not come from the user's terminal, or null when the write may go on. */
function writeRefusal(args: AnswerCommandArgs, options: AnswerOptions): AnswerCommandResult | null {
  if (args.fromScript) return null;
  const terminal = options.terminal ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!terminal) return { code: 1, stdout: NEEDS_TERMINAL };
  const env = options.env ?? process.env;
  if (HOST_BASH_ENV.some((name) => (env[name] ?? '').trim() !== '')) return { code: 1, stdout: AGENT_REFUSAL };
  return null;
}

function readStdinDefault(): string {
  return readFileSync(0, 'utf8');
}

/**
 * No ask id: the open questions, one line each, and the files that cannot be read. An ask id with text (or `-` for stdin):
 * the answer, stored once, and the line that says who it goes to. `--drop <id>` rejects an open question.
 */
export async function answerCommand(args: AnswerCommandArgs, options: AnswerOptions = {}): Promise<AnswerCommandResult> {
  const env = options.env ?? process.env;
  if (env.OMC_WISHLIST !== '1') return { code: 1, stdout: OFF_NOTICE };

  try {
    const omcRoot = getOmcRoot(sharedProjectDir(options.cwd ?? process.cwd()), env);

    if (args.drop !== undefined) {
      const refused = writeRefusal(args, options);
      if (refused) return refused;
      const result = dropAsk(omcRoot, args.drop);
      if (result.status === 'dropped') return { code: 0, stdout: `Question ${args.drop} dropped: no answer will be handed over for it.` };
      return { code: 1, stdout: `No open question ${args.drop} to drop (${result.status}).` };
    }

    if (args.askId === undefined) {
      const lines = openAsks(omcRoot).map((ask) =>
        `${ask.ask_id}  ${plainAskText(ask.question)}  [working assumption: ${plainAskText(ask.assumption)}]`);
      for (const askId of unreadableAsks(omcRoot)) lines.push(`unreadable question file: ${askId} (kept on disk, not listed)`);
      return { code: 0, stdout: lines.length > 0 ? lines.join('\n') : '(no open questions)' };
    }

    const refused = writeRefusal(args, options);
    if (refused) return refused;
    const text = args.text === '-' ? (options.readStdin ?? readStdinDefault)() : (args.text ?? '');
    const result = answerAsk(omcRoot, args.askId, text);
    switch (result.status) {
      case 'answered':
        return { code: 0, stdout: `Answer stored for ${args.askId}. ${askDeliveryTarget(omcRoot, args.askId)}` };
      case 'unknown_ask':
        return { code: 1, stdout: `No question named ${args.askId}.` };
      case 'not_open':
        return { code: 1, stdout: `Question ${args.askId} is not open (already answered, dropped, or being handed over).` };
      case 'empty_answer':
        return { code: 1, stdout: 'The answer is empty; nothing was stored.' };
      case 'answer_too_long':
        return { code: 1, stdout: `The answer is longer than ${ASK_ANSWER_MAX} characters; nothing was stored.` };
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { code: 1, stdout: `omc answer: cannot read or write the questions: ${detail}` };
  }
}
