/**
 * Project Memory Hook
 * Main orchestrator for auto-detecting and injecting project context
 */

import path from "path";
import { contextCollector } from "../../features/context-injector/collector.js";
import { findProjectRoot } from "../rules-injector/finder.js";
import { isHomeOrFilesystemRoot } from "../../lib/memory-location.js";
import { memorySwitch } from "../../../scripts/lib/memory-switch.cjs";
import { withWriteOrigin } from "../../lib/write-origin.js";
import { resolveHookMemoryRoot } from "./root.js";
import {
  loadProjectMemory,
  saveProjectMemory,
  shouldRescan,
  withProjectMemoryLock,
} from "./storage.js";
import { detectProjectEnvironment } from "./detector.js";
import { formatContextSummary } from "./formatter.js";
import { hotPathScopeOf } from "./hot-path-tracker.js";
import type { ProjectMemory } from "./types.js";

/**
 * Rescan merge: `detected` is authoritative for schema-known fields so
 * removed deps/scripts/workspaces correctly disappear. Three user-contributed
 * arrays and any unknown top-level fields (written by project_memory_write)
 * survive across rescans.
 */
function applyRescanMerge(
  detected: ProjectMemory,
  existing: ProjectMemory,
): ProjectMemory {
  const merged: ProjectMemory = {
    ...detected,
    customNotes: Array.isArray(existing.customNotes) ? existing.customNotes : [],
    userDirectives: Array.isArray(existing.userDirectives) ? existing.userDirectives : [],
    hotPaths: Array.isArray(existing.hotPaths) ? existing.hotPaths : [],
  };
  for (const key of Object.keys(existing)) {
    if (!(key in merged)) {
      (merged as unknown as Record<string, unknown>)[key] = (
        existing as unknown as Record<string, unknown>
      )[key];
    }
  }
  return merged;
}

/**
 * Session caches to prevent duplicate injection.
 * Map<sessionId, Set<projectRoot:scopeKey>>
 * Bounded to MAX_SESSIONS entries to prevent memory leaks in long-running MCP processes.
 */
const sessionCaches = new Map<string, Set<string>>();
const MAX_SESSIONS = 100;

/**
 * Registers the project context of the session for the directory it runs in. The session directory is the write origin of the
 * memory writes it makes (a rescan), so they publish with the external switch of that directory.
 */
export async function registerProjectMemoryContext(
  sessionId: string,
  workingDirectory: string,
  deadline = Infinity,
): Promise<boolean> {
  return withWriteOrigin(path.resolve(workingDirectory), () => registerSessionContext(sessionId, workingDirectory, deadline));
}

async function registerSessionContext(
  sessionId: string,
  workingDirectory: string,
  deadline: number,
): Promise<boolean> {
  const projectRoot = resolveHookMemoryRoot(workingDirectory);
  if (!projectRoot) {
    return false;
  }

  const scopeKey = getScopeKey(projectRoot, workingDirectory);
  const cacheKey = `${projectRoot}:${scopeKey}`;

  if (!sessionCaches.has(sessionId)) {
    if (sessionCaches.size >= MAX_SESSIONS) {
      const firstKey = sessionCaches.keys().next().value;
      if (firstKey !== undefined) {
        sessionCaches.delete(firstKey);
      }
    }
    sessionCaches.set(sessionId, new Set());
  }

  const cache = sessionCaches.get(sessionId)!;
  if (cache.has(cacheKey)) {
    return false;
  }

  try {
    let memory = await loadProjectMemory(projectRoot);

    if (!memory || shouldRescan(memory)) {
      if (Date.now() >= deadline) return false;
      const existing = memory;
      const detected = await detectProjectEnvironment(scanRootOf(projectRoot));
      if (Date.now() >= deadline) return false;
      // Detection is slow, so a locked writer (addCustomNote,
      // learnFromToolOutput) may persist user data after the read above.
      // Re-read the latest state and publish under the same lock those
      // writers use, instead of overwriting their writes with the stale
      // snapshot.
      memory = await withProjectMemoryLock(projectRoot, async () => {
        if (Date.now() >= deadline) return null;
        const latest = await loadProjectMemory(projectRoot);
        if (Date.now() >= deadline) return null;
        const base = latest ?? existing;
        const merged = base ? applyRescanMerge(detected, base) : detected;
        await saveProjectMemory(projectRoot, merged);
        return merged;
      });
      if (!memory) return false;
    }

    const content = formatContextSummary(memory, {
      workingDirectory: hotPathScopeOf(projectRoot, workingDirectory),
      scopeKey,
    });

    if (!content.trim()) {
      return false;
    }

    contextCollector.register(sessionId, {
      id: "project-environment",
      source: "project-memory",
      content,
      priority: "high",
      metadata: {
        projectRoot,
        scopeKey,
        languages: memory.techStack.languages.map((l) => l.name),
        lastScanned: memory.lastScanned,
      },
    });

    cache.add(cacheKey);
    return true;
  } catch (error) {
    console.error("Error registering project memory context:", error);
    return false;
  }
}

export function clearProjectMemorySession(sessionId: string): void {
  sessionCaches.delete(sessionId);
}

export async function rescanProjectEnvironment(
  projectRoot: string,
): Promise<void> {
  const existing = await loadProjectMemory(projectRoot);
  const detected = await detectProjectEnvironment(scanRootOf(projectRoot));
  // Same concurrency contract as registerProjectMemoryContext: detection runs
  // unlocked, but the merge-and-save must re-read the latest state under the
  // lock so concurrent locked writes survive.
  await withProjectMemoryLock(projectRoot, async () => {
    const latest = await loadProjectMemory(projectRoot);
    const base = latest ?? existing;
    const memory = base ? applyRescanMerge(detected, base) : detected;
    await saveProjectMemory(projectRoot, memory);
  });
}

/**
 * The directory the detector scans for a memory root: its nearest project marker, which may sit above the root. Under
 * OMC_MEMORY=1 a marker at the home directory or a filesystem root is not a project, so the scan stays at the root.
 */
function scanRootOf(memoryRoot: string): string {
  const marker = findProjectRoot(memoryRoot);
  if (marker === null) return memoryRoot;
  return memorySwitch("memory", process.env) && isHomeOrFilesystemRoot(marker) ? memoryRoot : marker;
}

function getScopeKey(projectRoot: string, workingDirectory: string): string {
  const relative = path.relative(projectRoot, workingDirectory);
  if (!relative || relative === "") {
    return ".";
  }

  const normalized = relative.replace(/\\/g, "/");
  if (normalized.startsWith("..")) {
    return ".";
  }

  return normalized;
}

export {
  loadProjectMemory,
  saveProjectMemory,
  withProjectMemoryLock,
} from "./storage.js";
export { detectProjectEnvironment } from "./detector.js";
export { formatContextSummary, formatFullContext } from "./formatter.js";
export { learnFromToolOutput, addCustomNote } from "./learner.js";
export { processPreCompact } from "./pre-compact.js";
export {
  mapDirectoryStructure,
  updateDirectoryAccess,
} from "./directory-mapper.js";
export {
  trackAccess,
  getTopHotPaths,
  decayHotPaths,
} from "./hot-path-tracker.js";
export {
  detectDirectivesFromMessage,
  addDirective,
  formatDirectivesForContext,
} from "./directive-detector.js";
export * from "./types.js";
