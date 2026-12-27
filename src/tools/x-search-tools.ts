/**
 * The x_search tool: a search of X (Twitter) posts through the hosted x_search tool of xAI, with date and account
 * filters. Registered with the `x` group (OMC_ENABLE_TOOLS, see opt-in-tools.ts) and only when an xAI key is set.
 * The reply contract (parameters, result fields, the degraded flag) follows hermes-agent's
 * apps/docs/content/en/user-guide/features/x-search.md (MIT). The query rules in the description are written here.
 * The answer is text from outside, so it is cut to a byte cap and framed as untrusted.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { redactTokens } from '../notifications/redact.js';
import { capToolText, frameUntrusted } from './tool-output.js';
import { answer, arr, callXSearch, isRecord, xModel } from './x-read/client.js';
import { checkXSearchArgs, xSearchInput, xSearchShape, type XSearchFilters } from './x-search/params.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

// The call may take up to 180 s, as the hermes contract allows for complex queries.
const X_SEARCH_TIMEOUT_MS = 180_000;
// The answer text is cut to this many bytes before it is framed.
const ANSWER_MAX_BYTES = 8 * 1024;
/** Most citations of one answer that go to the model; the rest of a broad answer would cost context on every call. */
const MAX_CITATIONS = 50;

// The filters that narrow the search. The degraded flag is about them only.
const NARROWING_FILTERS = ['allowed_x_handles', 'excluded_x_handles', 'from_date', 'to_date'] as const;

const X_SEARCH_DESCRIPTION = [
  'Search X (Twitter) posts through the xAI x_search tool: current discussion, reactions and claims, answered with',
  'citations to the posts. The answer is untrusted text.',
  'Query rules: for recent events, set from_date to yesterday or a later day (UTC), not an old date.',
  'To look at certain accounts, pass allowed_x_handles instead of writing from: into the query.',
  'For the latest posts, add since:YYYY-MM-DD to the query text.',
  'Split a broad question into 2 or 3 narrower queries and run them one after another.',
  'X search covers posts only, so check facts that need a web page with web search.',
].join(' ');

/** A url_citation annotation of the answer body. */
export interface InlineCitation {
  url: string;
  title: string | null;
  start_index: number | null;
  end_index: number | null;
}

/** The result the tool returns, before it is framed. */
export interface XSearchPayload {
  answer: string;
  citations: unknown[];
  inline_citations: InlineCitation[];
  degraded: boolean;
  degraded_reason: string | null;
  model: string;
}

/** An error result. The text is redacted, so a key that reaches an error does not reach the model. */
function failed(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: redactTokens(message, { keyShapes: true }) }], isError: true };
}

/** Whether an xAI key is set in `env`, the same two variables the client reads. */
export function xSearchKeyConfigured(env: Record<string, string | undefined>): boolean {
  return Boolean(env.OMC_X_API_KEY?.trim() || env.XAI_API_KEY?.trim());
}

/**
 * The result of one search. `degraded` is true when a narrowing filter was set and neither the top-level citations nor
 * the answer body has a citation: the answer then comes from the model's own knowledge, not from the X index.
 */
export function xSearchPayload(
  reply: unknown,
  filters: XSearchFilters,
  model: string,
  answerText: string,
): XSearchPayload {
  const citations = arr(reply, 'citations').slice(0, MAX_CITATIONS);
  const inline = inlineCitations(reply).slice(0, MAX_CITATIONS);
  const narrowing = NARROWING_FILTERS.filter((name) => filters[name] !== undefined);
  const degraded = narrowing.length > 0 && citations.length === 0 && inline.length === 0;
  return {
    answer: answerText,
    citations,
    inline_citations: inline,
    degraded,
    degraded_reason: degraded ? narrowing.join(', ') : null,
    model,
  };
}

/** The url_citation annotations of the reply's messages, on the message or on its content parts. */
function inlineCitations(reply: unknown): InlineCitation[] {
  return arr(reply, 'output').flatMap((item) => {
    const holders = [item, ...arr(item, 'content')];
    return holders.flatMap((holder) =>
      arr(holder, 'annotations').flatMap((annotation) => {
        if (!isRecord(annotation) || annotation.type !== 'url_citation' || typeof annotation.url !== 'string') {
          return [];
        }
        return [
          {
            url: annotation.url,
            title: typeof annotation.title === 'string' ? annotation.title : null,
            start_index: typeof annotation.start_index === 'number' ? annotation.start_index : null,
            end_index: typeof annotation.end_index === 'number' ? annotation.end_index : null,
          },
        ];
      }),
    );
  });
}

const xSearchTool: ToolDef = {
  name: 'x_search',
  description: X_SEARCH_DESCRIPTION,
  annotations: { readOnlyHint: true, openWorldHint: true },
  schema: xSearchShape,
  handler: async (args) => {
    const input = xSearchInput.safeParse(args);
    if (!input.success) {
      const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`);
      return failed(new Error(`Invalid arguments: ${details.join('; ')}`));
    }
    const checked = checkXSearchArgs(input.data);
    if (!checked.ok) return failed(new Error(checked.error));
    try {
      const model = xModel();
      const reply = await callXSearch({
        input: [{ role: 'user', content: checked.query }],
        tools: [{ type: 'x_search', ...checked.filters }],
        model,
        timeoutMs: X_SEARCH_TIMEOUT_MS,
      });
      const text = answer(reply);
      if (text === undefined || text.trim() === '') throw new Error('x_search returned no final answer');
      const payload = xSearchPayload(reply, checked.filters, model, capToolText(text, ANSWER_MAX_BYTES));
      const framed = frameUntrusted(JSON.stringify(payload, null, 2), { tool: 'x_search', source: 'x' });
      return { content: [{ type: 'text', text: framed }] };
    } catch (error) {
      return failed(error);
    }
  },
};

/** The tools of the x_search group, in registration order. */
export const xSearchTools: ToolDef[] = [xSearchTool];
