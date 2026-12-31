/**
 * The external memory service as a source of the recall hook: one search for the turn, at most five items, returned
 * as the untrusted envelope. Only when autoRecall is configured and the working directory is inside the configured
 * repository root. The caller decides whether the prompt may be searched at all (the gate and the on mode).
 * The claude-mem provider answers with a context text instead of records; it is used for the prompt and for session start.
 */

import { isInsideRepository, loadClaudeMemConfig, loadProviderConfig, projectRootOf } from '../../lib/memory-provider/config.js';
import { claudeMemContext, claudeMemEnvelope } from '../../lib/memory-provider/claude-mem.js';
import { createMemoryProvider, EXTERNAL_NOTICE, externalEnvelope } from '../../lib/memory-provider/provider.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { resolveSessionMemoryRoot } from '../project-memory/root.js';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';

const SEARCH_LIMIT = 5;

/**
 * Whether the external service is forbidden for a prompt: security.disableExternalLLM set for the working directory or for the
 * memory root. The working directory counts because a linked worktree may carry its own project file.
 */
export function externalForbidden(cwd: string, root: string): boolean {
  return isExternalLLMDisabled(cwd) || isExternalLLMDisabled(root);
}

/**
 * The envelope text for one prompt, or null when the service is off, out of scope, forbidden, failing, or empty. The working
 * directory `cwd` decides the repository check and the switch; `root` is the memory root whose configuration is read.
 */
export async function externalRecallText(
  cwd: string,
  root: string,
  query: string,
  env: NodeJS.ProcessEnv,
  mask: (text: string) => string = text => text,
): Promise<string | null> {
  const claudeMem = loadClaudeMemConfig(env, root);
  if (claudeMem !== null) {
    if (!isInsideRepository(claudeMem.repositoryRoot, cwd) || externalForbidden(cwd, root)) return null;
    const context = await claudeMemContext(claudeMem, env, { scope: 'agent', query });
    return context === null ? null : claudeMemEnvelope(mask(context));
  }
  const config = loadProviderConfig(env, root);
  if (config === null || config.autoRecall === null) return null;
  if (!isInsideRepository(config.autoRecall.repositoryRoot, cwd)) return null;
  // The query is the prompt: under disableExternalLLM only a loopback provider is searched. A refused search is a failed one.
  if (externalForbidden(cwd, root) && !isLoopbackJevEndpoint(config.baseUrl)) return null;
  const result = await createMemoryProvider(config, env).search(query, SEARCH_LIMIT, config.autoRecall.timeoutMs);
  if (!result.ok) return null;
  return externalEnvelope(EXTERNAL_NOTICE, result.value.map(memory => ({ id: mask(memory.id), content: mask(memory.content) })));
}

/**
 * The claude-mem context of a session start, as the envelope text; null when the service is off, out of scope, or empty.
 * The switch counts from the working directory, from the project root and from the configured repository root and the
 * project root of that repository root. With budgetMs the request ends at the budget too: its timeout is the smaller of
 * the configured timeout and budgetMs.
 */
export async function externalSessionStartText(cwd: string, env: NodeJS.ProcessEnv, budgetMs?: number): Promise<string | null> {
  const session = resolveSessionMemoryRoot(cwd);
  if (!session.ok) return null;
  const config = loadClaudeMemConfig(env, cwd);
  if (config === null || !isInsideRepository(config.repositoryRoot, cwd)) return null;
  // The switch is read from the project root, as the prompt path reads it, as well as from the directory and the configured root.
  // A configured root below the project does not hide the switch of the project root: projectRootOf walks up to its .git entry.
  if (isExternalLLMDisabled(cwd) || isExternalLLMDisabled(session.root) || isExternalLLMDisabled(config.repositoryRoot) || isExternalLLMDisabled(projectRootOf(config.repositoryRoot))) return null;
  const requestConfig = budgetMs === undefined ? config : { ...config, timeoutMs: Math.min(config.timeoutMs, budgetMs) };
  const context = await claudeMemContext(requestConfig, env, { scope: 'session-start' });
  return context === null ? null : claudeMemEnvelope(context);
}
