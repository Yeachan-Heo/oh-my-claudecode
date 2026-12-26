/**
 * `omc answer` - the open questions the agents asked (ask_later), and the answer to one of them (opt-in: OMC_WISHLIST=1).
 * The answer is written once; the hooks hand it over to the session or agent that asked.
 */
import { ASK_ANSWER_MAX, answerAsk, openAsks } from '../../../scripts/lib/wishlist.mjs';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';

export interface AnswerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AnswerCommandResult {
  code: number;
  stdout: string;
}

const OFF_NOTICE = 'omc answer is off: set OMC_WISHLIST=1 to list and answer questions';

// The names the host sets in its Bash commands (src/lib/session-id.ts). An answer is the user's: a command run from an agent's
// Bash carries them, so it cannot answer a question.
const HOST_BASH_SESSION_ENV = ['CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'] as const;
const AGENT_REFUSAL = 'omc answer runs from the terminal of the user of this computer, not from a command of the agent: nothing was stored.';

/** The omc root of the project of `cwd`, found the way `omc wish` finds it. */
function projectOmcRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  const worktreeRoot = (env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
  return getOmcRoot(worktreeRoot, env);
}

/** No ask id: the open questions, one line each. An ask id with text: the answer, stored once. */
export function answerCommand(args: { askId?: string; text?: string }, options: AnswerOptions = {}): AnswerCommandResult {
  const env = options.env ?? process.env;
  if (env.OMC_WISHLIST !== '1') return { code: 1, stdout: OFF_NOTICE };

  try {
    const omcRoot = projectOmcRoot(options.cwd ?? process.cwd(), env);
    if (args.askId === undefined) {
      const asks = openAsks(omcRoot);
      if (asks.length === 0) return { code: 0, stdout: '(no open questions)' };
      return {
        code: 0,
        stdout: asks.map((ask) => `${ask.ask_id}  ${ask.question}  [working assumption: ${ask.assumption}]`).join('\n'),
      };
    }
    if (HOST_BASH_SESSION_ENV.some((name) => (env[name] ?? '').trim() !== '')) return { code: 1, stdout: AGENT_REFUSAL };
    const result = answerAsk(omcRoot, args.askId, args.text ?? '');
    switch (result.status) {
      case 'answered':
        return { code: 0, stdout: `Answer stored for ${args.askId}. The asking session or agent gets it at its next hook.` };
      case 'unknown_ask':
        return { code: 1, stdout: `No open question named ${args.askId}.` };
      case 'not_open':
        return { code: 1, stdout: `Question ${args.askId} is already answered.` };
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
