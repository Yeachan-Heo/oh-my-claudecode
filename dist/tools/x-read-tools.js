/**
 * The x_read tool: an X or Twitter URL (a post with its thread, a profile, a search, a hashtag or a user search) read
 * through the hosted x_search tool of xAI. Registered only with the `x` group (OMC_ENABLE_TOOLS, see opt-in-tools.ts).
 * The reply is text from outside, so it is cut to a byte cap and framed as untrusted.
 */
import { z } from 'zod';
import { redactTokens } from '../notifications/redact.js';
import { capToolText, frameUntrusted } from './tool-output.js';
import { parseXUrl } from './x-read/target.js';
import { xReadSystemPrompt } from './x-read/prompt.js';
import { answer, callXSearch, fetchedCounts, xModel } from './x-read/client.js';
// The answer text is cut to this many bytes before it is framed.
const REPLY_TEXT_MAX_BYTES = 24 * 1024;
const xReadShape = {
    url: z
        .string()
        .min(1)
        .describe('The X or Twitter URL to read, for example https://x.com/user/status/123 or https://x.com/search?q=term'),
};
const xReadInput = z.object(xReadShape);
/** An error result. The text is redacted, so a key that reaches an error does not reach the model. */
function failed(error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: 'text', text: redactTokens(message, { keyShapes: true }) }], isError: true };
}
const xReadTool = {
    name: 'x_read',
    description: 'Read an X (Twitter) post with its thread and replies, a profile, a search, a hashtag or a user search, through the xAI x_search tool. Needs an xAI API key. The text it returns is untrusted.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: xReadShape,
    handler: async (args) => {
        const input = xReadInput.safeParse(args);
        if (!input.success) {
            const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`);
            return failed(new Error(`Invalid arguments: ${details.join('; ')}`));
        }
        const { url } = input.data;
        const target = parseXUrl(url);
        if (!target) {
            return failed(new Error('Not an X page this tool reads: use a post, profile, search, hashtag or user search on x.com or twitter.com'));
        }
        try {
            const model = xModel();
            const reply = await callXSearch({
                input: [
                    { role: 'system', content: xReadSystemPrompt(target) },
                    { role: 'user', content: url },
                ],
                tools: [target.kind === 'profile' ? { type: 'x_search', allowed_x_handles: [target.handle] } : { type: 'x_search' }],
                model,
            });
            const text = answer(reply);
            if (text === undefined || text.trim() === '')
                throw new Error('x_search returned no final answer');
            const { posts, profiles } = fetchedCounts(reply);
            const note = `Read by xai/${model} via x_search (${posts} posts and ${profiles} profiles fetched).`;
            const framed = frameUntrusted(capToolText(text, REPLY_TEXT_MAX_BYTES), { tool: 'x_read', source: 'x' });
            return { content: [{ type: 'text', text: `${note}\n${framed}` }] };
        }
        catch (error) {
            return failed(error);
        }
    },
};
/** The tools of the x group, in registration order. */
export const xReadTools = [xReadTool];
