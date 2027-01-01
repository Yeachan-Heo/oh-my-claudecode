/**
 * The external memory service as a source of the recall hook: one search for the turn, at most five items, returned
 * as the untrusted envelope. Only when autoRecall is configured and the repository check passes (see autoRecallServiceOf).
 * The caller decides whether the prompt may be searched at all (the gate and the on mode).
 * The claude-mem provider answers with a context text instead of records; it is used for the prompt and for session start.
 */

import {
  isInsideRepository, loadClaudeMemConfig, loadProviderConfig, projectRootOf, type ClaudeMemConfig, type ProviderConfig,
} from '../../lib/memory-provider/config.js';
import { claudeMemContext, claudeMemEnvelope } from '../../lib/memory-provider/claude-mem.js';
import { createMemoryProvider, EXTERNAL_NOTICE, externalEnvelope } from '../../lib/memory-provider/provider.js';
import type { MemoryEgress } from '../../../scripts/lib/memory-egress.mjs';
import { memoryEgress } from '../../lib/external-policy.js';
import { resolveSessionMemoryRoot } from '../project-memory/root.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';

const SEARCH_LIMIT = 5;

/** The directory the configured repositoryRoot must contain: the working directory under OMC_MEMORY=1, otherwise the memory root. */
function repositoryScopeOf(cwd: string, root: string, env: NodeJS.ProcessEnv): string {
  return memorySwitch('memory', env) ? cwd : root;
}

/** The external service that autoRecall configures for a prompt, with what its search needs. */
export type AutoRecallService =
  | { kind: 'claude-mem'; config: ClaudeMemConfig }
  | { kind: 'provider'; config: ProviderConfig; timeoutMs: number };

/**
 * The external service that autoRecall configures for a prompt, or null when none is configured, the repository check fails,
 * or the switch refuses it: claude-mem under any forbidden policy directory, a generic provider unless its address is a literal
 * loopback one. Only configuration files are read, so nothing is sent.
 */
export function autoRecallServiceOf(cwd: string, root: string, env: NodeJS.ProcessEnv): AutoRecallService | null {
  return serviceOf(cwd, root, env, memoryEgress(cwd, root, { env }));
}

/** autoRecallServiceOf with the egress of the prompt already built, so one prompt reads the switch facts once. */
function serviceOf(cwd: string, root: string, env: NodeJS.ProcessEnv, egress: MemoryEgress): AutoRecallService | null {
  const scope = repositoryScopeOf(cwd, root, env);
  const claudeMem = loadClaudeMemConfig(env, root);
  if (claudeMem !== null) {
    // claude-mem is refused under a forbidden directory even at a loopback address; only a generic provider has that exception.
    return !egress.disabled() && isInsideRepository(claudeMem.repositoryRoot, scope) ? { kind: 'claude-mem', config: claudeMem } : null;
  }
  const config = loadProviderConfig(env, root);
  if (config === null || config.autoRecall === null || !isInsideRepository(config.autoRecall.repositoryRoot, scope)) return null;
  // The query is the prompt: under disableExternalLLM only a loopback provider is searched.
  if (egress.refuses(config.baseUrl, 'allow')) return null;
  return { kind: 'provider', config, timeoutMs: config.autoRecall.timeoutMs };
}

/**
 * The envelope text for one prompt, or null when the service is off, out of scope, forbidden, failing, or empty. `cwd` and
 * `root` decide the service as autoRecallServiceOf does; `query` is the prompt.
 */
export async function externalRecallText(
  cwd: string,
  root: string,
  query: string,
  env: NodeJS.ProcessEnv,
  mask: (text: string) => string = text => text,
): Promise<string | null> {
  const egress = memoryEgress(cwd, root, { env });
  const service = serviceOf(cwd, root, env, egress);
  if (service === null) return null;
  if (service.kind === 'claude-mem') {
    const context = await claudeMemContext(service.config, env, { scope: 'agent', query }, egress);
    return context === null ? null : claudeMemEnvelope(mask(context));
  }
  // A refused search is a failed one: the caller gets null, as for any other failure.
  const result = await createMemoryProvider(service.config, env, egress).search(query, SEARCH_LIMIT, service.timeoutMs);
  if (!result.ok) return null;
  return externalEnvelope(EXTERNAL_NOTICE, result.value.map(memory => ({ id: mask(memory.id), content: mask(memory.content) })));
}

/**
 * The claude-mem context of a session start, as the envelope text; null when the service is off, out of scope, or empty.
 * The switch counts from the memory egress of cwd and the session root, from the project root of cwd, and from the configured
 * repository root and the project root of that repository root. With budgetMs the request ends at the budget too: its timeout
 * is the smaller of the configured timeout and budgetMs.
 */
export async function externalSessionStartText(cwd: string, env: NodeJS.ProcessEnv, budgetMs?: number): Promise<string | null> {
  const session = resolveSessionMemoryRoot(cwd);
  if (!session.ok) return null;
  const config = loadClaudeMemConfig(env, cwd);
  if (config === null || !isInsideRepository(config.repositoryRoot, cwd)) return null;
  // The project root of cwd and of the configured root counts even when no git probe answers: projectRootOf reads the .git entries.
  const egress = memoryEgress(cwd, session.root, {
    env,
    extraDirs: [projectRootOf(cwd), config.repositoryRoot, projectRootOf(config.repositoryRoot)],
  });
  if (egress.disabled()) return null;
  const requestConfig = budgetMs === undefined ? config : { ...config, timeoutMs: Math.min(config.timeoutMs, budgetMs) };
  const context = await claudeMemContext(requestConfig, env, { scope: 'session-start' }, egress);
  return context === null ? null : claudeMemEnvelope(context);
}
