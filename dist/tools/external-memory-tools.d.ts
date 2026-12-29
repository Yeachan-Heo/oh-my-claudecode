/**
 * Tools of the external memory service (OMC_MEMORY_EXTERNAL_CONFIG). Registered only when the configuration is valid, and under
 * security.disableExternalLLM only when the service is at a literal loopback address. Every call checks that again.
 *
 * external_memory_search is the on-demand search. It exists only without autoRecall: with autoRecall the prompt hook
 * is the one search of a turn, so the model cannot cause a second one.
 *
 * external_memory_get and external_memory_forget exist only with delete.enabled. Forget is destructive and irreversible
 * at the service, so it first reads the record and deletes only when the record matches the caller's expected content
 * exactly; the host asks the user before every call (_meta anthropic/requiresUserInteraction).
 *
 * Source of the safeguards (repository containment, bounded reads, closed dialect, exact-match precheck, the untrusted
 * envelope): qwen-code (Apache-2.0), docs/design/direct-external-context-auto-recall.md,
 * external-context-mem0-auto-recall.md and external-context-mem0-explicit-delete.md.
 */
import { z } from 'zod';
import { type MemoryProvider } from '../lib/memory-provider/provider.js';
import type { ToolAnnotations, ToolMeta } from './types.js';
export interface ExternalMemoryTool {
    name: string;
    description: string;
    annotations: ToolAnnotations;
    _meta?: ToolMeta;
    schema: z.ZodRawShape;
    handler: (args: unknown) => Promise<{
        content: Array<{
            type: 'text';
            text: string;
        }>;
        isError?: boolean;
    }>;
}
export type ForgetOutcome = 'deleted' | 'not_deleted' | 'unknown';
/**
 * Delete one record that still has the expected content. Any difference in id, scope or content, a missing record,
 * or a failed read sends no DELETE. One DELETE, then one control read: the record must be gone (not-found).
 */
export declare function forgetRecord(provider: MemoryProvider, scope: string, memoryId: string, expectedContent: string, timeoutMs: number): Promise<ForgetOutcome>;
/** The external memory tools that the configuration enables; none when the configuration is off or invalid. */
export declare function externalMemoryToolsFor(env?: NodeJS.ProcessEnv): ExternalMemoryTool[];
