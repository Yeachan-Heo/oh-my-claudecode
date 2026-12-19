/**
 * Project Memory Hook
 * Main orchestrator for auto-detecting and injecting project context
 */
import path from "path";
import { contextCollector } from "../../features/context-injector/collector.js";
import { findProjectRoot } from "../rules-injector/finder.js";
import { loadProjectMemory, saveProjectMemory, shouldRescan, withProjectMemoryLock, } from "./storage.js";
import { detectProjectEnvironment } from "./detector.js";
import { formatContextSummary } from "./formatter.js";
/**
 * Rescan merge: `detected` is authoritative for schema-known fields so
 * removed deps/scripts/workspaces correctly disappear. Three user-contributed
 * arrays and any unknown top-level fields (written by project_memory_write)
 * survive across rescans.
 */
function applyRescanMerge(detected, existing) {
    const merged = {
        ...detected,
        customNotes: Array.isArray(existing.customNotes) ? existing.customNotes : [],
        userDirectives: Array.isArray(existing.userDirectives) ? existing.userDirectives : [],
        hotPaths: Array.isArray(existing.hotPaths) ? existing.hotPaths : [],
    };
    for (const key of Object.keys(existing)) {
        if (!(key in merged)) {
            merged[key] = existing[key];
        }
    }
    return merged;
}
/**
 * Session caches to prevent duplicate injection.
 * Map<sessionId, Set<projectRoot:scopeKey>>
 * Bounded to MAX_SESSIONS entries to prevent memory leaks in long-running MCP processes.
 */
const sessionCaches = new Map();
const MAX_SESSIONS = 100;
export async function registerProjectMemoryContext(sessionId, workingDirectory, deadline = Infinity) {
    const projectRoot = findProjectRoot(workingDirectory);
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
    const cache = sessionCaches.get(sessionId);
    if (cache.has(cacheKey)) {
        return false;
    }
    try {
        let memory = await loadProjectMemory(projectRoot);
        if (!memory || shouldRescan(memory)) {
            if (Date.now() >= deadline)
                return false;
            const existing = memory;
            const detected = await detectProjectEnvironment(projectRoot);
            if (Date.now() >= deadline)
                return false;
            // Detection is slow, so a locked writer (addCustomNote,
            // learnFromToolOutput) may persist user data after the read above.
            // Re-read the latest state and publish under the same lock those
            // writers use, instead of overwriting their writes with the stale
            // snapshot.
            memory = await withProjectMemoryLock(projectRoot, async () => {
                if (Date.now() >= deadline)
                    return null;
                const latest = await loadProjectMemory(projectRoot);
                if (Date.now() >= deadline)
                    return null;
                const base = latest ?? existing;
                const merged = base ? applyRescanMerge(detected, base) : detected;
                await saveProjectMemory(projectRoot, merged);
                return merged;
            });
            if (!memory)
                return false;
        }
        const content = formatContextSummary(memory, {
            workingDirectory: path.relative(projectRoot, workingDirectory),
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
    }
    catch (error) {
        console.error("Error registering project memory context:", error);
        return false;
    }
}
export function clearProjectMemorySession(sessionId) {
    sessionCaches.delete(sessionId);
}
export async function rescanProjectEnvironment(projectRoot) {
    const existing = await loadProjectMemory(projectRoot);
    const detected = await detectProjectEnvironment(projectRoot);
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
function getScopeKey(projectRoot, workingDirectory) {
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
export { loadProjectMemory, saveProjectMemory, withProjectMemoryLock, } from "./storage.js";
export { detectProjectEnvironment } from "./detector.js";
export { formatContextSummary, formatFullContext } from "./formatter.js";
export { learnFromToolOutput, addCustomNote } from "./learner.js";
export { processPreCompact } from "./pre-compact.js";
export { mapDirectoryStructure, updateDirectoryAccess, } from "./directory-mapper.js";
export { trackAccess, getTopHotPaths, decayHotPaths, } from "./hot-path-tracker.js";
export { detectDirectivesFromMessage, addDirective, formatDirectivesForContext, } from "./directive-detector.js";
export * from "./types.js";
