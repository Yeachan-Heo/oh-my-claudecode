/**
 * The one rule that decides whether security.disableExternalLLM stops memory from leaving this machine. Every path that sends
 * memory to an external service asks it: the recall prompt and session start, the judge and the reranker, the embedding vectors,
 * and the remote event spool.
 */

import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { isExternalLLMDisabled } from './security-config.js';
import { resolveMemoryLocation } from './memory-location.js';
import { probeGitTopLevel, resolveSessionStateAnchor } from './worktree-paths.js';

/**
 * The directories whose security switch applies, each once: the working directory; the top of its git checkout, probed fresh
 * because a security decision must not reuse a cached answer (a linked worktree may carry its own project file, and a session in
 * a subdirectory of it does not hide that file; a submodule's own file applies from its subdirectories too); the session state
 * anchor; the memory root (the one passed in); and, with OMC_MEMORY=1, the project root of the memory location of cwd, when that
 * location is not refused. Callers add nothing.
 */
export function policyDirsOf(cwd: string, root: string): string[] {
  const probe = probeGitTopLevel(cwd);
  const dirs: Array<string | null> = [cwd, probe.status === 'ok' ? probe.root : null, resolveSessionStateAnchor(cwd), root];
  if (memorySwitch('memory')) {
    const location = resolveMemoryLocation(cwd);
    if (location.ok) dirs.push(location.projectRoot);
  }
  return [...new Set(dirs.filter((dir): dir is string => dir !== null))];
}

/**
 * Whether security.disableExternalLLM applies: it is set for one of the policy directories. Then no remote judge, reranker,
 * external service, vector or event gets anything. Judges, rerankers and vectors still accept a literal loopback address; the
 * claude-mem bridge and the remote event spool refuse every address.
 */
export function externalForbidden(cwd: string, root: string): boolean {
  return policyDirsOf(cwd, root).some(dir => isExternalLLMDisabled(dir));
}
