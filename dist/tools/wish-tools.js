/**
 * wish_capture: records one wish for a person (a question, decision, review or idea). It never blocks work and never
 * notifies. Registered only when OMC_WISHLIST=1 is set when the server starts.
 */
import { z } from 'zod';
import { WISH_BOUND_AGENT_PATTERN, WISH_EVIDENCE_MAX, WISH_KEY_PATTERN, WISH_KINDS, WISH_TEXT_MAX, WishInputError, captureWish, } from '../../scripts/lib/wishlist.mjs';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
/** Counts code points, as the store does (scripts/lib/wishlist.mjs): a non-BMP character is one, not two. */
const withinCodePoints = (max) => (value) => [...value.trim()].length <= max;
const schema = {
    wish_key: z.string().regex(WISH_KEY_PATTERN).describe('Stable slug for this wish, [a-z0-9:_-], up to 80 characters. A repeated key updates the wish.'),
    kind: z.enum(WISH_KINDS).describe('question, decision, review or idea'),
    text: z.string().min(1).refine(withinCodePoints(WISH_TEXT_MAX), `text is at most ${WISH_TEXT_MAX} characters`)
        .describe(`What you wish a person would look at, up to ${WISH_TEXT_MAX} characters`),
    evidence: z.string().min(1).refine(withinCodePoints(WISH_EVIDENCE_MAX), `evidence is at most ${WISH_EVIDENCE_MAX} characters`)
        .describe('Where the wish comes from: a commit, file:line or PR'),
    bound_agent: z.string().regex(WISH_BOUND_AGENT_PATTERN).optional().describe('Agent id the wish belongs to; defaults to main'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};
export const wishCaptureTool = {
    name: 'wish_capture',
    description: 'Record a wish for a person: a question, decision, review or idea they may answer later. A wish never blocks work and never sends a notification. ' +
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
                        type: 'text',
                        text: JSON.stringify({ status: result.status, wish_key: args.wish_key }),
                    }],
            };
        }
        catch (error) {
            const message = error instanceof WishInputError
                ? error.message
                : `Error capturing the wish: ${error instanceof Error ? error.message : String(error)}`;
            return {
                isError: true,
                content: [{ type: 'text', text: message }],
            };
        }
    },
};
