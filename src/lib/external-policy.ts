/**
 * The one rule that decides whether security.disableExternalLLM stops memory from leaving this machine. Every path that sends
 * memory to an external service asks it: the recall prompt and session start, the judge and the reranker, the embedding vectors,
 * and the remote event spool.
 */

import { isExternalLLMDisabled } from './security-config.js';
import { resolveSessionStateAnchor } from './worktree-paths.js';

/**
 * The directories whose security switch applies: the working directory, the root of its git worktree (a linked worktree may carry
 * its own project file, and a session in a subdirectory of it does not hide that file), and the memory root.
 */
export function policyDirsOf(cwd: string, root: string): string[] {
  return [cwd, resolveSessionStateAnchor(cwd), root];
}

/**
 * Whether security.disableExternalLLM applies: it is set for one of the policy directories. Then no remote judge, reranker,
 * external service, vector or event gets anything; a literal loopback address still works.
 */
export function externalForbidden(cwd: string, root: string): boolean {
  return policyDirsOf(cwd, root).some(dir => isExternalLLMDisabled(dir));
}
