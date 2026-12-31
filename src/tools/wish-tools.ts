/**
 * wish_capture: records one wish for a person (a question, decision, review or idea). It never blocks work and never
 * notifies. ask_later: records a question with the working assumption the work goes on with; the answer returns to the
 * session or agent that asked (see scripts/lib/wishlist.mjs). Both are registered only when OMC_WISHLIST=1 is set when the
 * server starts.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ASK_TEXT_MAX,
  WISH_BOUND_AGENT_PATTERN,
  WISH_EVIDENCE_MAX,
  WISH_KEY_PATTERN,
  WISH_KINDS,
  WISH_TEXT_MAX,
  WishInputError,
  captureAsk,
  captureWish,
  sharedProjectDir,
} from '../../scripts/lib/wishlist.mjs';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
import type { ToolDefinition } from './types.js';

/** Counts code points, as the store does (scripts/lib/wishlist.mjs): a non-BMP character is one, not two. */
const withinCodePoints = (max: number) => (value: string): boolean => [...value.trim()].length <= max;

const schema = {
  wish_key: z.string().regex(WISH_KEY_PATTERN).describe('Stable slug for this wish, [a-z0-9:_-], up to 80 characters. A repeated key updates the wish.'),
  kind: z.enum(WISH_KINDS as unknown as [string, ...string[]]).describe('question, decision, review or idea'),
  text: z.string().min(1).refine(withinCodePoints(WISH_TEXT_MAX), `text is at most ${WISH_TEXT_MAX} characters`)
    .describe(`What you wish a person would look at, up to ${WISH_TEXT_MAX} characters`),
  evidence: z.string().min(1).refine(withinCodePoints(WISH_EVIDENCE_MAX), `evidence is at most ${WISH_EVIDENCE_MAX} characters`)
    .describe('Where the wish comes from: a commit, file:line or PR'),
  bound_agent: z.string().regex(WISH_BOUND_AGENT_PATTERN).optional().describe('Agent id the wish belongs to; defaults to main'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

const askSchema = {
  question: z.string().min(1).refine(withinCodePoints(ASK_TEXT_MAX), `question is at most ${ASK_TEXT_MAX} characters`)
    .describe(`The question for the user, up to ${ASK_TEXT_MAX} characters`),
  assumption: z.string().min(1).refine(withinCodePoints(ASK_TEXT_MAX), `assumption is at most ${ASK_TEXT_MAX} characters`)
    .describe(`The choice you continue with until the answer comes, up to ${ASK_TEXT_MAX} characters`),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/**
 * Remembers the project of an omc root under the global state, so `omc attention` and the session start list its questions from any
 * directory. A failed write leaves the question recorded: only this project is missing from the list.
 */
function rememberAskProject(omcRoot: string, project: string): void {
  try {
    const name = `${createHash('sha256').update(omcRoot).digest('hex').slice(0, 16)}.json`;
    atomicWriteJsonSync(getGlobalOmcStatePath('ask-projects', name), { schema_version: 1, omc_root: omcRoot, project });
  } catch {
    // the question is recorded already; the list of projects misses this root
  }
}

export const askLaterTool: ToolDefinition<typeof askSchema> = {
  name: 'ask_later',
  description:
    'Ask the user a question without stopping the work. Give the question and the working assumption you continue with. ' +
    'The call returns at once with the ask_id; the answer reaches this session or agent later through the hooks. ' +
    'Use it only for a question whose answer can change a later step, not for anything the code or the docs settle. ' +
    'Before an irreversible action (delete, force push, deploy, send, payment), use the ordinary question tool and wait for its answer instead. ' +
    'A subagent cannot use the question tool: it ends with its NEED line, as subagent-need describes, and does not act. ' +
    'At most 100 asks may be open; an ask older than 14 days does not count. The reply status is accepted or ask_list_full.',
  category: TOOL_CATEGORIES.WISH,
  schema: askSchema,
  handler: async (args) => {
    try {
      // one root for every worktree of the repository: the hooks and omc answer read the same questions
      const project = sharedProjectDir(validateWorkingDirectory(args.workingDirectory));
      const omcRoot = getOmcRoot(project);
      const result = captureAsk(omcRoot, { question: args.question, assumption: args.assumption });
      if (result.status === 'ask_list_full') {
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ status: result.status }) }] };
      }
      rememberAskProject(omcRoot, project);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ status: result.status, ask_id: result.ask_id }) }],
      };
    } catch (error) {
      const message = error instanceof WishInputError
        ? error.message
        : `Error recording the question: ${error instanceof Error ? error.message : String(error)}`;
      return { isError: true, content: [{ type: 'text' as const, text: message }] };
    }
  },
};

export const wishCaptureTool: ToolDefinition<typeof schema> = {
  name: 'wish_capture',
  description:
    'Record a wish for a person: a question, decision, review or idea they may answer later. A wish never blocks work and never sends a notification. ' +
    'At most one new wish per user turn; a repeated wish_key updates the wish. The reply status is accepted, duplicate, wish_limit_turn or wish_list_full.',
  category: TOOL_CATEGORIES.WISH,
  schema,
  handler: async (args) => {
    try {
      const omcRoot = getOmcRoot(validateWorkingDirectory(args.workingDirectory));
      const result = captureWish(omcRoot, {
        wish_key: args.wish_key,
        kind: args.kind,
        text: args.text,
        evidence: args.evidence,
        bound_agent: args.bound_agent,
      });
      const refused = result.status === 'wish_limit_turn' || result.status === 'wish_list_full';
      return {
        ...(refused ? { isError: true } : {}),
        content: [{
          type: 'text' as const,
          text: JSON.stringify({ status: result.status, wish_key: args.wish_key }),
        }],
      };
    } catch (error) {
      const message = error instanceof WishInputError
        ? error.message
        : `Error capturing the wish: ${error instanceof Error ? error.message : String(error)}`;
      return {
        isError: true,
        content: [{ type: 'text' as const, text: message }],
      };
    }
  },
};
