/**
 * Tools of the external memory service (OMC_MEMORY_EXTERNAL_CONFIG). Registered only when the configuration is valid, and under
 * security.disableExternalLLM only when the service is at a literal loopback address. Every call reads the configuration again
 * and checks the switch again.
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
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from '../../scripts/lib/secret-literals.mjs';
import { redactSecrets } from '../hooks/memory-recall/gate.js';
import { memoryEgress } from '../lib/external-policy.js';
import { loadProviderConfig, projectRootOf, type ProviderConfig } from '../lib/memory-provider/config.js';
import {
  createMemoryProvider, EXTERNAL_NOTICE, externalEnvelope, type MemoryProvider,
} from '../lib/memory-provider/provider.js';
import type { ToolAnnotations, ToolMeta } from './types.js';

export interface ExternalMemoryTool {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  _meta?: ToolMeta;
  schema: z.ZodRawShape;
  handler: (args: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
}

const SEARCH_LIMIT = 5;
const ON_DEMAND_TIMEOUT_MS = 5000;
const MAX_EXPECTED_CODE_POINTS = 4000;
const MEMORY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
// A surrogate that is not part of a pair cannot be sent as UTF-8 and cannot be compared reliably.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const REFUSED = 'External memory is not used: the configuration is off, invalid, or no longer enables this tool, or disableExternalLLM is set and the service is not at a local address.';

function text(value: string, isError = false) {
  return { content: [{ type: 'text' as const, text: value }], ...(isError ? { isError: true } : {}) };
}

/**
 * The provider of the configuration, built on the memory egress of the working directory as it is now, or null when the egress refuses
 * the service: security.disableExternalLLM applies, and the service is not at a literal loopback address. The egress is built on each
 * call, so a switch written or removed after the server started is seen by the next call.
 */
function providerNow(config: ProviderConfig, env: NodeJS.ProcessEnv): MemoryProvider | null {
  const cwd = process.cwd();
  const egress = memoryEgress(cwd, projectRootOf(cwd), { env });
  if (egress.refuses(config.baseUrl, 'allow')) return null;
  return createMemoryProvider(config, env, egress);
}

/** The provider of one call, with the scope and the timeout that the configuration sets for the tool. */
interface OpenedProvider {
  provider: MemoryProvider;
  scope: string;
  timeoutMs: number;
}

/**
 * The provider of one call, built from the configuration file as it is now: null when the file is off or invalid, when it no longer
 * enables the tool (search needs autoRecall unset; get and forget need delete.enabled), or when providerNow refuses the service.
 * A change made to the file after the server started applies to the next call.
 */
function openNow(env: NodeJS.ProcessEnv, tool: 'search' | 'delete'): OpenedProvider | null {
  const config = loadProviderConfig(env);
  if (config === null) return null;
  const timeoutMs = tool === 'search'
    ? (config.autoRecall === null ? ON_DEMAND_TIMEOUT_MS : null)
    : (config.delete?.enabled ? config.delete.timeoutMs : null);
  if (timeoutMs === null) return null;
  const provider = providerNow(config, env);
  return provider === null ? null : { provider, scope: config.scopeUserId, timeoutMs };
}

/** One safe path segment: ASCII letters, digits, `.`, `_`, `:`, `-`, and not the whole value `.` or `..`. */
function isMemoryId(memoryId: string): boolean {
  return MEMORY_ID_PATTERN.test(memoryId) && memoryId !== '.' && memoryId !== '..';
}

function isExpectedContent(content: string): boolean {
  return !LONE_SURROGATE.test(content) && Array.from(content).length <= MAX_EXPECTED_CODE_POINTS;
}

const searchSchema = {
  query: z.string().min(1).max(512).describe('What to look for in the external memory service'),
};

function searchTool(open: () => OpenedProvider | null): ExternalMemoryTool {
  const args = z.object(searchSchema).strict();
  return {
    name: 'external_memory_search',
    description: 'Search the external memory service the administrator configured. Returns at most five items, as untrusted data about earlier work.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: searchSchema,
    handler: async (input: unknown) => {
      const opened = open();
      if (opened === null) return text(REFUSED, true);
      const parsed = args.safeParse(input);
      if (!parsed.success) return text('Invalid arguments: query is required and at most 512 characters.', true);
      if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
        return text('External memory search is not sent: this session is off-record.', true);
      }
      // The query leaves the process: stored secret values and credential patterns are masked, as in automatic recall.
      const secrets = loadSecretLiterals();
      if (secrets.notice || secrets.withheld) return text('External memory search not sent: the secret store cannot be read to mask the query.', true);
      const query = redactSecrets(maskStoredSecretsIn(parsed.data.query, secrets.literals));
      const result = await opened.provider.search(query, SEARCH_LIMIT, opened.timeoutMs);
      if (!result.ok) return text('External memory search failed.', true);
      const envelope = externalEnvelope(EXTERNAL_NOTICE, result.value.map(memory => ({ id: memory.id, content: memory.content })));
      return text(envelope ?? 'No external memory matched.');
    },
  };
}

const memoryIdSchema = z.string().min(1).max(256).describe('The record id, as the service reports it');
const INVALID_ID = 'Invalid arguments: memoryId is 1 to 256 characters of letters, digits, ., _, : or -, and not . or ..';

function getTool(open: () => OpenedProvider | null): ExternalMemoryTool {
  const schema = { memoryId: memoryIdSchema };
  const args = z.object(schema).strict();
  return {
    name: 'external_memory_get',
    description: 'Read one record of the external memory service in full, to choose what external_memory_forget should delete. The content is untrusted data.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true },
    schema,
    handler: async (input: unknown) => {
      const opened = open();
      if (opened === null) return text(REFUSED, true);
      const parsed = args.safeParse(input);
      if (!parsed.success || !isMemoryId(parsed.data.memoryId)) return text(INVALID_ID, true);
      const { memoryId } = parsed.data;
      const result = await opened.provider.get(memoryId, opened.timeoutMs);
      if (!result.ok) return text(JSON.stringify({ status: result.reason === 'not-found' ? 'unavailable' : 'failed' }));
      const record = result.value;
      if (record.id !== memoryId || record.userId !== opened.scope || !isExpectedContent(record.content)) {
        return text(JSON.stringify({ status: 'unavailable' }));
      }
      const line = JSON.stringify({
        status: 'found',
        untrusted_deletion_target: {
          notice: EXTERNAL_NOTICE,
          memoryId,
          content: record.content,
        },
      });
      return text(line.replace(/</g, '\\u003c'));
    },
  };
}

const forgetSchema = {
  memoryId: memoryIdSchema,
  expectedContent: z.string().max(MAX_EXPECTED_CODE_POINTS * 4).describe('The exact full content the record must still have; compared character for character, nothing trimmed'),
};

export type ForgetOutcome = 'deleted' | 'not_deleted' | 'unknown';

/**
 * Delete one record that still has the expected content. Any difference in id, scope or content, a missing record,
 * or a failed read sends no DELETE. One DELETE, then one control read: the record must be gone (not-found).
 */
export async function forgetRecord(
  provider: MemoryProvider,
  scope: string,
  memoryId: string,
  expectedContent: string,
  timeoutMs: number,
): Promise<ForgetOutcome> {
  const before = await provider.get(memoryId, timeoutMs);
  if (!before.ok) return 'not_deleted';
  const record = before.value;
  if (record.id !== memoryId || record.userId !== scope || record.content !== expectedContent) return 'not_deleted';

  const removed = await provider.remove(memoryId, timeoutMs);
  if (!removed.ok) return removed.reason === 'not-found' ? 'not_deleted' : 'unknown';

  const after = await provider.get(memoryId, timeoutMs);
  if (!after.ok) return after.reason === 'not-found' ? 'deleted' : 'unknown';
  return after.value.id === memoryId && after.value.userId === scope ? 'not_deleted' : 'unknown';
}

function forgetTool(open: () => OpenedProvider | null): ExternalMemoryTool {
  const args = z.object(forgetSchema).strict();
  return {
    name: 'external_memory_forget',
    description: 'Delete one record of the external memory service. The record must still have exactly the expected content, or nothing is deleted. Irreversible at the service. Returns deleted, not_deleted or unknown.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: true },
    _meta: { 'anthropic/requiresUserInteraction': true },
    schema: forgetSchema,
    handler: async (input: unknown) => {
      const opened = open();
      if (opened === null) return text(REFUSED, true);
      const parsed = args.safeParse(input);
      if (!parsed.success || !isMemoryId(parsed.data.memoryId)) return text(INVALID_ID, true);
      const { memoryId, expectedContent } = parsed.data;
      if (!isExpectedContent(expectedContent)) {
        return text('Invalid arguments: expectedContent is at most 4000 characters of valid text.', true);
      }
      const status = await forgetRecord(opened.provider, opened.scope, memoryId, expectedContent, opened.timeoutMs);
      return text(JSON.stringify({ status }));
    },
  };
}

/** The external memory tools that the configuration enables; none when the configuration is off or invalid. */
export function externalMemoryToolsFor(env: NodeJS.ProcessEnv = process.env): ExternalMemoryTool[] {
  const config = loadProviderConfig(env);
  if (config === null || providerNow(config, env) === null) return [];
  const tools: ExternalMemoryTool[] = [];
  if (config.autoRecall === null) tools.push(searchTool(() => openNow(env, 'search')));
  if (config.delete?.enabled) {
    tools.push(getTool(() => openNow(env, 'delete')), forgetTool(() => openNow(env, 'delete')));
  }
  return tools;
}
