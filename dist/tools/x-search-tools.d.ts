/**
 * The x_search tool: a search of X (Twitter) posts through the hosted x_search tool of xAI, with date and account
 * filters. Registered with the `x` group (OMC_ENABLE_TOOLS, see opt-in-tools.ts) and only when an xAI key is set.
 * The reply contract (parameters, result fields, the degraded flag) follows hermes-agent's
 * apps/docs/content/en/user-guide/features/x-search.md (MIT). The query rules in the description are written here.
 * The answer is text from outside, so it is cut to a byte cap and framed as untrusted.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
import { type XSearchFilters } from './x-search/params.js';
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
/** Whether an xAI key is set in `env`, the same two variables the client reads. */
export declare function xSearchKeyConfigured(env: Record<string, string | undefined>): boolean;
/**
 * The result of one search. `degraded` is true when a narrowing filter was set and neither the top-level citations nor
 * the answer body has a citation: the answer then comes from the model's own knowledge, not from the X index.
 */
export declare function xSearchPayload(reply: unknown, filters: XSearchFilters, model: string, answerText: string): XSearchPayload;
/** The tools of the x_search group, in registration order. */
export declare const xSearchTools: ToolDef[];
