/**
 * The one rule that decides whether security.disableExternalLLM stops memory from leaving this machine. Every path that sends
 * memory to an external service asks it: the recall prompt and session start, the judge and the reranker, the embedding vectors,
 * and the remote event spool.
 */

import { createMemoryEgress, type MemoryEgress } from '../../scripts/lib/memory-egress.mjs';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { resolveMemoryLocation } from './memory-location.js';
import { probeGitTopLevel, resolveSessionStateAnchor } from './worktree-paths.js';

/** The optional facts of memoryEgress: the environment the switch and the memory location are read from, and the fetch it wraps. */
export interface MemoryEgressOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly extraDirs?: readonly string[];
}

/**
 * The egress of the memory of `cwd` in the project of memory root `root`: every send to an external service goes through it. It
 * collects the directories the switch applies to: `cwd`; the top of its git checkout, probed on each call because a security decision
 * must not reuse a cached answer; the session state anchor; `root`; and, under OMC_MEMORY=1, the project root of the memory location
 * when that location is known. It reads the switch from the files on each send. Under OMC_MEMORY=1 a memory location that cannot be
 * found for a transient reason (a git failure, not a missing repository) forbids every send.
 */
export function memoryEgress(cwd: string, root: string, options: MemoryEgressOptions = {}): MemoryEgress {
  const env = options.env ?? process.env;
  const probe = probeGitTopLevel(cwd);
  let memoryRoot: string | null = null;
  let locationUnknown = false;
  if (memorySwitch('memory', env)) {
    const location = resolveMemoryLocation(cwd, env);
    if (location.ok) memoryRoot = location.projectRoot;
    else locationUnknown = location.transient;
  }
  return createMemoryEgress({
    cwd,
    gitTop: probe.status === 'ok' ? probe.root : null,
    anchor: resolveSessionStateAnchor(cwd, env),
    root,
    memoryRoot,
    locationUnknown,
    extraDirs: options.extraDirs,
    env,
    fetchImpl: options.fetchImpl,
  });
}
