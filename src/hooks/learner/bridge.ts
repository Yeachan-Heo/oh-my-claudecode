/**
 * Skill Bridge Module
 *
 * Exports a focused API for skill-injector.mjs to use via esbuild bundle.
 * This module bridges the TypeScript learner infrastructure with the standalone hook script.
 *
 * Bundled to: dist/hooks/skill-bridge.cjs
 * Usage: const bridge = require('../dist/hooks/skill-bridge.cjs');
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  realpathSync,
} from "fs";
import { join, dirname, basename } from "path";
import { OmcPaths, getOmcRoot } from "../../lib/worktree-paths.js";
import { USER_SKILLS_DIR } from "./constants.js";
import { parseYamlMetadata } from "./parser.js";
import { trustProjectSkills } from "./constants.js";
import { expandTriggers } from "./transliteration-map.js";
import { stripLeadingUtf8Bom } from "../../utils/frontmatter.js";
import { getGlobalOmcConfigPath, getGlobalOmcConfigCandidates } from "../../utils/paths.js";
import { isSkillCuratorEnabled, noteActivityWhileDisabled, recordSkillUsage } from "./curator.js";
import { isStrictFuzzyEnabled } from "./matcher.js";

// Re-export constants
export { USER_SKILLS_DIR };
// GLOBAL_SKILLS_DIR now respects OMC_HOME via getGlobalOmcConfigPath
export const GLOBAL_SKILLS_DIR = getGlobalOmcConfigPath("skills");
export const PROJECT_SKILLS_SUBDIR = OmcPaths.SKILLS;
export const PROJECT_AGENT_SKILLS_SUBDIR = join(".agents", "skills");
export const SKILL_EXTENSION = ".md";

/** Session TTL: 1 hour */
const SESSION_TTL_MS = 60 * 60 * 1000;

/** Maximum recursion depth for directory traversal */
const MAX_RECURSION_DEPTH = 10;

/** Levenshtein cache size limit */
const LEVENSHTEIN_CACHE_SIZE = 1000;

/** Skill metadata cache TTL in milliseconds (30 seconds) */
const SKILL_CACHE_TTL_MS = 30 * 1000;

const MAX_CACHE_ENTRIES = 50;

// =============================================================================
// Performance Caches
// =============================================================================

/** LRU cache for Levenshtein distance calculations */
const levenshteinCache = new Map<string, number>();

/**
 * Get cached Levenshtein distance or compute and cache it.
 * Uses canonical key ordering to maximize cache hits.
 */
function getCachedLevenshtein(str1: string, str2: string): number {
  const key = str1 < str2 ? `${str1}|${str2}` : `${str2}|${str1}`;
  const cached = levenshteinCache.get(key);
  if (cached !== undefined) {
    levenshteinCache.delete(key);
    levenshteinCache.set(key, cached);
    return cached;
  }

  const result = levenshteinDistance(str1, str2);

  if (levenshteinCache.size >= LEVENSHTEIN_CACHE_SIZE) {
    const firstKey = levenshteinCache.keys().next().value;
    if (firstKey) levenshteinCache.delete(firstKey);
  }

  levenshteinCache.set(key, result);
  return result;
}

/** Cached skill metadata for faster matching */
interface CachedSkillData {
  path: string;
  name: string;
  triggers: string[];
  triggersLower: string[];
  matching: "exact" | "fuzzy" | undefined;
  content: string;
  description?: string;
  summary?: string;
  scope: "user" | "project";
}

interface CachedSkillEntry {
  skills: CachedSkillData[];
  timestamp: number;
}

/** Skill metadata cache keyed by project root */
let skillMetadataCache: Map<string, CachedSkillEntry> | null = null;

/**
 * Get cached skill metadata or refresh if stale.
 */
function getSkillMetadataCache(projectRoot: string): CachedSkillData[] {
  if (!skillMetadataCache) {
    skillMetadataCache = new Map();
  }

  const cached = skillMetadataCache.get(projectRoot);
  const now = Date.now();

  if (cached && now - cached.timestamp < SKILL_CACHE_TTL_MS) {
    skillMetadataCache.delete(projectRoot);
    skillMetadataCache.set(projectRoot, cached);
    return cached.skills;
  }

  // Refresh cache
  const candidates = findSkillFiles(projectRoot, {
    scope: trustProjectSkills(projectRoot) ? "all" : "user",
  });
  const skills: CachedSkillData[] = [];

  for (const candidate of candidates) {
    try {
      const content = readFileSync(candidate.path, "utf-8");
      const parsed = parseSkillFile(content);
      if (!parsed) continue;

      const triggers = (parsed.metadata.triggers ?? [])
        .map((trigger) => trigger.trim())
        .filter(Boolean);
      if (triggers.length === 0) continue;

      const name =
        parsed.metadata.name || basename(candidate.path, SKILL_EXTENSION);

      skills.push({
        path: candidate.path,
        name,
        triggers,
        triggersLower: expandTriggers(triggers.map((t) => t.toLowerCase())),
        matching: parsed.metadata.matching,
        content: parsed.content,
        description: parsed.metadata.description,
        summary: summarizeSkillContent(parsed.content),
        scope: candidate.scope,
      });
    } catch {
      // Ignore file read errors
    }
  }

  if (skillMetadataCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = skillMetadataCache.keys().next().value;
    if (firstKey !== undefined) skillMetadataCache.delete(firstKey);
  }

  skillMetadataCache.set(projectRoot, { skills, timestamp: now });
  return skills;
}

/**
 * Clear skill metadata cache (for testing).
 */
export function clearSkillMetadataCache(): void {
  skillMetadataCache = null;
}

/**
 * Clear Levenshtein cache (for testing).
 */
export function clearLevenshteinCache(): void {
  levenshteinCache.clear();
}

function summarizeSkillContent(content: string): string {
  const firstUsefulLine = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line && !line.startsWith("---"));
  return (firstUsefulLine || content.replace(/\s+/g, " ").trim()).slice(0, 240);
}

// =============================================================================
// Types
// =============================================================================

export interface SkillFileCandidate {
  path: string;
  realPath: string;
  scope: "user" | "project";
  /** The root directory this skill was found in */
  sourceDir: string;
}

export interface ParseResult {
  metadata: {
    id?: string;
    name?: string;
    description?: string;
    triggers?: string[];
    tags?: string[];
    matching?: "exact" | "fuzzy";
    model?: string;
    agent?: string;
  };
  content: string;
  valid: boolean;
  errors: string[];
}

export interface MatchedSkill {
  path: string;
  name: string;
  content: string;
  description?: string;
  summary?: string;
  score: number;
  scope: "user" | "project";
  triggers: string[];
  matching?: "exact" | "fuzzy";
}

interface SessionState {
  sessions: {
    [sessionId: string]: {
      injectedPaths: string[];
      timestamp: number;
    };
  };
}

// =============================================================================
// Session Cache (File-Based)
// =============================================================================

/**
 * Get state file path for a project.
 */
function getStateFilePath(projectRoot: string): string {
  return join(getOmcRoot(projectRoot), "state", "skill-sessions.json");
}

/**
 * Read session state from file.
 * Session ids come from the hook payload, so the sessions map has no prototype: an id such as
 * __proto__ or constructor is an entry of its own, and a write never changes the prototype of the map.
 */
function readSessionState(projectRoot: string): SessionState {
  const stateFile = getStateFilePath(projectRoot);
  try {
    if (existsSync(stateFile)) {
      const state = JSON.parse(readFileSync(stateFile, "utf-8"));
      const sessions = Object.assign(
        Object.create(null),
        state.sessions && typeof state.sessions === "object" && !Array.isArray(state.sessions)
          ? state.sessions
          : {},
      );
      return { ...state, sessions };
    }
  } catch {
    // Ignore read/parse errors
  }
  return { sessions: Object.create(null) };
}

/**
 * Write session state to file.
 */
function writeSessionState(projectRoot: string, state: SessionState): void {
  const stateFile = getStateFilePath(projectRoot);
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf-8");
  } catch {
    // Ignore write errors (non-critical)
  }
}

/**
 * Get paths of skills already injected in this session.
 */
export function getInjectedSkillPaths(
  sessionId: string,
  projectRoot: string,
): string[] {
  const state = readSessionState(projectRoot);
  const session = Object.hasOwn(state.sessions, sessionId)
    ? state.sessions[sessionId]
    : undefined;

  if (!session) return [];

  // Check TTL
  if (Date.now() - session.timestamp > SESSION_TTL_MS) {
    return [];
  }

  return session.injectedPaths;
}

/**
 * Mark skills as injected for this session.
 */
export function markSkillsInjected(
  sessionId: string,
  paths: string[],
  projectRoot: string,
): void {
  const state = readSessionState(projectRoot);
  const now = Date.now();

  // Prune expired sessions
  for (const [id, session] of Object.entries(state.sessions)) {
    if (now - session.timestamp > SESSION_TTL_MS) {
      delete state.sessions[id];
    }
  }

  // Get existing paths for this session
  const existing = Object.hasOwn(state.sessions, sessionId)
    ? (state.sessions[sessionId]?.injectedPaths ?? [])
    : [];

  // Merge with new paths (dedupe)
  state.sessions[sessionId] = {
    injectedPaths: [...new Set([...existing, ...paths])],
    timestamp: now,
  };

  writeSessionState(projectRoot, state);

  // The usage counter counts a path once per session: only paths not yet injected in this session.
  const freshPaths = [...new Set(paths)].filter((path) => !existing.includes(path));
  if (freshPaths.length > 0) {
    try {
      if (isSkillCuratorEnabled()) recordSkillUsage(freshPaths, now, sessionId);
      // With the switch off nothing is counted, but the unobserved use must break the current observation run.
      else noteActivityWhileDisabled(now);
    } catch {
      // Usage counting is best-effort and must never break the injection hook.
    }
  }
}

// =============================================================================
// File Discovery (Recursive)
// =============================================================================

/**
 * Recursively find all skill files in a directory.
 */
function findSkillFilesRecursive(
  dir: string,
  results: string[],
  depth: number = 0,
): void {
  if (!existsSync(dir)) return;
  if (depth > MAX_RECURSION_DEPTH) return;

  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        findSkillFilesRecursive(fullPath, results, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(SKILL_EXTENSION)) {
        results.push(fullPath);
      }
    }
  } catch {
    // Permission denied or other errors - silently skip
  }
}

/**
 * Resolve symlinks safely with fallback.
 */
function safeRealpathSync(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/**
 * Check if a resolved path is within a boundary directory.
 */
function isWithinBoundary(realPath: string, boundary: string): boolean {
  const normalizedReal = safeRealpathSync(realPath)
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");
  const normalizedBoundary = safeRealpathSync(boundary)
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");
  return (
    normalizedReal === normalizedBoundary ||
    normalizedReal.startsWith(normalizedBoundary + "/")
  );
}

/**
 * Find all skill files for a given project.
 * Returns project skills first (higher priority), then user skills.
 * Now supports RECURSIVE discovery (subdirectories included).
 */
export function findSkillFiles(
  projectRoot: string,
  options?: { scope?: "project" | "user" | "all" },
): SkillFileCandidate[] {
  const candidates: SkillFileCandidate[] = [];
  const seenRealPaths = new Set<string>();
  const scope = options?.scope ?? "all";

  // 1. Search project-level skills (higher priority)
  if (scope === "project" || scope === "all") {
    const projectSkillDirs = [
      join(projectRoot, PROJECT_SKILLS_SUBDIR),
      join(projectRoot, PROJECT_AGENT_SKILLS_SUBDIR),
    ];

    for (const projectSkillsDir of projectSkillDirs) {
      const projectFiles: string[] = [];
      findSkillFilesRecursive(projectSkillsDir, projectFiles);

      for (const filePath of projectFiles) {
        const realPath = safeRealpathSync(filePath);
        if (seenRealPaths.has(realPath)) continue;
        if (!isWithinBoundary(realPath, projectSkillsDir)) continue;
        seenRealPaths.add(realPath);

        candidates.push({
          path: filePath,
          realPath,
          scope: "project",
          sourceDir: projectSkillsDir,
        });
      }
    }
  }

  // 2. Search user-level skills from both directories (lower priority)
  if (scope === "user" || scope === "all") {
    // Check all candidates for global skills (respects OMC_HOME and legacy paths)
    const globalSkillsCandidates = getGlobalOmcConfigCandidates("skills");
    const userDirs = [...globalSkillsCandidates, USER_SKILLS_DIR];
    for (const userDir of userDirs) {
      const userFiles: string[] = [];
      findSkillFilesRecursive(userDir, userFiles);

      for (const filePath of userFiles) {
        const realPath = safeRealpathSync(filePath);
        if (seenRealPaths.has(realPath)) continue;
        if (!isWithinBoundary(realPath, userDir)) continue;
        seenRealPaths.add(realPath);

        candidates.push({
          path: filePath,
          realPath,
          scope: "user",
          sourceDir: userDir,
        });
      }
    }
  }

  return candidates;
}

// =============================================================================
// Parsing
// =============================================================================

/**
 * Parse YAML frontmatter and content from a skill file.
 */
export function parseSkillFile(content: string): ParseResult | null {
  const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
  // A UTF-8 BOM (Windows editors) would otherwise hide the opening `---`.
  const match = stripLeadingUtf8Bom(content).match(frontmatterRegex);

  if (!match) {
    // No frontmatter - still valid, use filename as name
    return {
      metadata: {},
      content: content.trim(),
      valid: true,
      errors: [],
    };
  }

  const yamlContent = match[1];
  const body = match[2].trim();
  const errors: string[] = [];

  try {
    const metadata = parseYamlMetadata(yamlContent) as ParseResult["metadata"];
    return {
      metadata,
      content: body,
      valid: true,
      errors,
    };
  } catch (e) {
    return {
      metadata: {},
      content: body,
      valid: false,
      errors: [`YAML parse error: ${e}`],
    };
  }
}

// =============================================================================
// Matching
// =============================================================================

/**
 * Calculate Levenshtein distance using O(n) space with 2 rows.
 */
function levenshteinDistance(str1: string, str2: string): number {
  const m = str1.length;
  const n = str2.length;

  // Optimize by making n the smaller dimension
  if (m < n) {
    return levenshteinDistance(str2, str1);
  }

  // Use 2 rows instead of full matrix for O(n) space
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      if (str1[i - 1] === str2[j - 1]) {
        curr[j] = prev[j - 1];
      } else {
        curr[j] = 1 + Math.min(prev[j], curr[j - 1], prev[j - 1]);
      }
    }
    [prev, curr] = [curr, prev];
  }

  return prev[n];
}

/**
 * Fuzzy match a trigger against prompt text.
 * Returns confidence score 0-100.
 */
function fuzzyMatchTrigger(prompt: string, trigger: string): number {
  const words = prompt.split(/\s+/).filter((w) => w.length > 0);

  // Strict mode (OMC_SKILL_STRICT_FUZZY=1): a short prompt word ("a", "be") sits inside
  // many triggers, so containment counts only for a word of 4+ characters that covers at
  // least half the trigger. Off by default.
  const strict = isStrictFuzzyEnabled();

  // Exact word match
  for (const word of words) {
    if (word === trigger) return 100;
    const coversTrigger = !strict || (word.length >= 4 && word.length * 2 >= trigger.length);
    if (word.includes(trigger) || (coversTrigger && trigger.includes(word))) {
      return 80;
    }
  }

  let bestScore = 0;
  for (const word of words) {
    const distance = getCachedLevenshtein(word, trigger);
    const maxLen = Math.max(word.length, trigger.length);
    const similarity = maxLen > 0 ? ((maxLen - distance) / maxLen) * 100 : 0;
    bestScore = Math.max(bestScore, similarity);
  }

  return Math.round(bestScore);
}

/**
 * Find matching skills for injection based on prompt triggers.
 *
 * Options:
 * - fuzzyThreshold: minimum score for fuzzy match (default: 60)
 * - maxResults: maximum skills to return (default: 5)
 */
export function matchSkillsForInjection(
  prompt: string,
  projectRoot: string,
  sessionId: string,
  options: { fuzzyThreshold?: number; maxResults?: number } = {},
): MatchedSkill[] {
  const { fuzzyThreshold = 60, maxResults = 5 } = options;
  const promptLower = prompt.toLowerCase();

  const alreadyInjected = new Set(
    getInjectedSkillPaths(sessionId, projectRoot),
  );

  // Use cached skill metadata instead of re-reading files each time
  const cachedSkills = getSkillMetadataCache(projectRoot);
  const matches: MatchedSkill[] = [];

  for (const skill of cachedSkills) {
    if (alreadyInjected.has(skill.path)) continue;

    const useFuzzy = skill.matching === "fuzzy";
    let totalScore = 0;

    for (const triggerLower of skill.triggersLower) {
      if (promptLower.includes(triggerLower)) {
        totalScore += 10;
        continue;
      }

      if (useFuzzy) {
        const fuzzyScore = fuzzyMatchTrigger(promptLower, triggerLower);
        if (fuzzyScore >= fuzzyThreshold) {
          totalScore += Math.round(fuzzyScore / 10);
        }
      }
    }

    if (totalScore > 0) {
      matches.push({
        path: skill.path,
        name: skill.name,
        content: skill.content,
        description: skill.description,
        summary: skill.summary,
        score: totalScore,
        scope: skill.scope,
        triggers: skill.triggers,
        matching: skill.matching,
      });
    }
  }

  // Sort by score (descending) and limit
  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, maxResults);
}
