/**
 * Notepad Support
 *
 * Implements compaction-resilient memory persistence using notepad.md format.
 * Provides a three-tier memory system:
 * 1. Priority Context - Always loaded, critical discoveries (max 500 chars)
 * 2. Working Memory - Session notes, auto-pruned after 7 days
 * 3. MANUAL - User content, never auto-pruned
 *
 * Structure:
 * ```markdown
 * # Notepad
 * <!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->
 *
 * ## Priority Context
 * <!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->
 *
 * ## Working Memory
 * <!-- Session notes. Auto-pruned after 7 days. -->
 *
 * ## MANUAL
 * <!-- User content. Never auto-pruned. -->
 * ```
 */

import { existsSync, readFileSync, mkdirSync, realpathSync, unlinkSync } from "fs";
import { dirname, join, resolve } from "path";
import { getOmcRoot, resolveSessionStateAnchor } from "../../lib/worktree-paths.js";
import { atomicWriteFileSync } from "../../lib/atomic-write.js";
import { lockPathFor, withFileLockSync } from "../../lib/file-lock.js";

// ============================================================================
// Types
// ============================================================================

export interface NotepadConfig {
  /** Maximum characters for Priority Context section */
  priorityMaxChars: number;
  /** Days to keep Working Memory entries before pruning */
  workingMemoryDays: number;
  /** Maximum total file size in bytes */
  maxTotalSize: number;
}

export interface NotepadStats {
  /** Whether notepad.md exists */
  exists: boolean;
  /** Total file size in bytes */
  totalSize: number;
  /** Priority Context section size in bytes */
  prioritySize: number;
  /** Number of Working Memory entries */
  workingMemoryEntries: number;
  /** ISO timestamp of oldest Working Memory entry */
  oldestEntry: string | null;
}

export interface PriorityContextResult {
  /** Whether the operation succeeded */
  success: boolean;
  /** Warning message if content exceeds limit */
  warning?: string;
}

export interface PruneResult {
  /** Number of entries pruned */
  pruned: number;
  /** Number of entries remaining */
  remaining: number;
}

// ============================================================================
// Constants
// ============================================================================

export const NOTEPAD_FILENAME = "notepad.md";

export const DEFAULT_CONFIG: NotepadConfig = {
  priorityMaxChars: 500,
  workingMemoryDays: 7,
  maxTotalSize: 8192, // 8KB
};

export const PRIORITY_HEADER = "## Priority Context";
export const WORKING_MEMORY_HEADER = "## Working Memory";
export const MANUAL_HEADER = "## MANUAL";

const SECTION_REGEXES: Record<string, RegExp> = {
  [PRIORITY_HEADER]: createSectionRegex(PRIORITY_HEADER),
  [WORKING_MEMORY_HEADER]: createSectionRegex(WORKING_MEMORY_HEADER),
  [MANUAL_HEADER]: createSectionRegex(MANUAL_HEADER),
};

function createSectionRegex(header: string): RegExp {
  // Stop at the next level-two heading (even for an empty section) or EOF.
  // With multiline anchors, $ alone would also match the end of every line.
  return new RegExp(`^${header}(\\r?\\n)([\\s\\S]*?)(?=^## [^#]|(?![\\s\\S]))`, "m");
}

/**
 * Spaces that make part of a note look like notepad structure. A line that
 * starts with `## ` ends the section. Later section headings and entry
 * timestamps are also found inside a line, so `### MANUAL` would be taken for `## MANUAL`.
 */
const NOTE_STRUCTURE_SPACES =
  /(?<=^\s*##) (?!#)|(?<=##) (?=Working Memory|MANUAL)|(?<=###) (?=\d{4}-\d{2}-\d{2} \d{2}:\d{2})/gm;

/**
 * Write these spaces as tabs. `##<tab>Title` is the same Markdown heading, but
 * no reader of notepad.md takes it for a section or an entry.
 * Keep in sync with templates/hooks/post-tool-use.mjs.
 */
function keepInsideNote(content: string): string {
  return content.replace(NOTE_STRUCTURE_SPACES, "\t");
}

// ============================================================================
// File Operations
// ============================================================================

/**
 * Get the path to notepad.md in .omc subdirectory
 */
export function getNotepadPath(directory: string): string {
  return join(getOmcRoot(resolveSessionStateAnchor(directory)), NOTEPAD_FILENAME);
}

function samePhysicalFile(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b); } catch { return resolve(a) === resolve(b); }
}

function getLegacyNotepadPath(directory: string): string | null {
  const canonical = getNotepadPath(directory);
  const legacy = join(getOmcRoot(directory), NOTEPAD_FILENAME);
  if (resolve(legacy) === resolve(canonical)) return null;
  if (existsSync(legacy) && existsSync(canonical) && samePhysicalFile(legacy, canonical)) return null;
  return legacy;
}

function getReadableNotepadPath(directory: string): string {
  const canonical = getNotepadPath(directory);
  if (existsSync(canonical)) return canonical;
  const legacy = getLegacyNotepadPath(directory);
  return legacy && existsSync(legacy) ? legacy : canonical;
}

function migrateLegacyNotepad(directory: string, canonicalPath: string): void {
  if (existsSync(canonicalPath)) return;
  const legacy = getLegacyNotepadPath(directory);
  if (!legacy || !existsSync(legacy)) return;
  try {
    const content = readFileSync(legacy, "utf-8");
    mkdirSync(dirname(canonicalPath), { recursive: true });
    atomicWriteFileSync(canonicalPath, content);
    if (!samePhysicalFile(legacy, canonicalPath)) {
      try { unlinkSync(legacy); } catch { /* best-effort retirement */ }
    }
  } catch {
    // Keep the legacy notepad readable if migration cannot complete.
  }
}

/**
 * Initialize notepad.md if it doesn't exist
 */
export function initNotepad(directory: string): boolean {
  const omcDir = getOmcRoot(resolveSessionStateAnchor(directory));
  if (!existsSync(omcDir)) {
    try {
      mkdirSync(omcDir, { recursive: true });
    } catch {
      return false;
    }
  }

  const notepadPath = getNotepadPath(directory);
  if (!existsSync(notepadPath)) {
    migrateLegacyNotepad(directory, notepadPath);
  }
  if (existsSync(notepadPath)) {
    return true; // Already exists
  }

  const content = `# Notepad
<!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->

${PRIORITY_HEADER}
<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->

${WORKING_MEMORY_HEADER}
<!-- Session notes. Auto-pruned after 7 days. -->

${MANUAL_HEADER}
<!-- User content. Never auto-pruned. -->

`;

  try {
    atomicWriteFileSync(notepadPath, content);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read entire notepad content
 */
export function readNotepad(directory: string): string | null {
  const notepadPath = getReadableNotepadPath(directory);
  if (!existsSync(notepadPath)) {
    return null;
  }

  try {
    return readFileSync(notepadPath, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Keep the raw body for edits. Only the read API should strip user comments.
 */
function findSection(content: string, header: string) {
  const match = SECTION_REGEXES[header].exec(content);
  if (!match) {
    return null;
  }

  const [section, eol, raw] = match;
  const comment = raw.match(/^<!--[\s\S]*?-->/)?.[0] ?? "";
  const body = comment ? raw.slice(comment.length).replace(/^\r?\n/, "") : raw;
  const start = match.index;
  return {
    eol,
    body: body.replace(/[\r\n]+$/, ""),
    replace(next: string) {
      // Splice literal text so dollar sequences in notes are never expanded.
      const prefix = comment ? comment + eol : "";
      return content.slice(0, start) + header + eol + prefix + next + eol + eol +
        content.slice(start + section.length);
    },
  };
}

const HTML_COMMENTS = /<!--[\s\S]*?-->/g;

function extractSection(content: string, header: string): string | null {
  const section = findSection(content, header)?.body.replace(HTML_COMMENTS, "").trim();
  return section || null;
}

// ============================================================================
// Section Access
// ============================================================================

/**
 * Get Priority Context section only (for injection)
 */
export function getPriorityContext(directory: string): string | null {
  const content = readNotepad(directory);
  if (!content) {
    return null;
  }

  return extractSection(content, PRIORITY_HEADER);
}

/**
 * Get Working Memory section
 */
export function getWorkingMemory(directory: string): string | null {
  const content = readNotepad(directory);
  if (!content) {
    return null;
  }

  return extractSection(content, WORKING_MEMORY_HEADER);
}

/**
 * Get MANUAL section
 */
export function getManualSection(directory: string): string | null {
  const content = readNotepad(directory);
  if (!content) {
    return null;
  }

  return extractSection(content, MANUAL_HEADER);
}

// ============================================================================
// Section Updates
// ============================================================================

/**
 * Add/update Priority Context (replaces content, warns if over limit)
 */
export function setPriorityContext(
  directory: string,
  content: string,
  config: NotepadConfig = DEFAULT_CONFIG,
): PriorityContextResult {
  // Initialize if needed
  if (!existsSync(getNotepadPath(directory))) {
    if (!initNotepad(directory)) {
      return { success: false };
    }
  }

  const notepadPath = getNotepadPath(directory);

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      const section = findSection(readFileSync(notepadPath, "utf-8"), PRIORITY_HEADER);
      if (!section) {
        return { success: false };
      }

      // Check size
      const warning =
        content.length > config.priorityMaxChars
          ? `Priority Context exceeds ${config.priorityMaxChars} chars (${content.length} chars). Consider condensing.`
          : undefined;

      atomicWriteFileSync(notepadPath, section.replace(keepInsideNote(content)));
      return { success: true, warning } as PriorityContextResult;
    }, { timeoutMs: 5000 });
  } catch {
    return { success: false };
  }
}

/**
 * Add entry to Working Memory with timestamp
 */
export function addWorkingMemoryEntry(
  directory: string,
  content: string,
): boolean {
  return appendEntry(directory, WORKING_MEMORY_HEADER, content);
}

/**
 * Add to MANUAL section
 */
export function addManualEntry(directory: string, content: string): boolean {
  return appendEntry(directory, MANUAL_HEADER, content);
}

function appendEntry(directory: string, header: string, content: string): boolean {
  // Initialize if needed
  if (!existsSync(getNotepadPath(directory))) {
    if (!initNotepad(directory)) {
      return false;
    }
  }

  const notepadPath = getNotepadPath(directory);

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      const section = findSection(readFileSync(notepadPath, "utf-8"), header);
      if (!section) {
        return false;
      }

      const { body, eol } = section;
      const timestamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const entry = `### ${timestamp}${eol}${keepInsideNote(content)}`;
      atomicWriteFileSync(notepadPath, section.replace(body ? body + eol + entry : entry));
      return true;
    }, { timeoutMs: 5000 });
  } catch {
    return false;
  }
}

// ============================================================================
// Pruning
// ============================================================================

/**
 * Prune Working Memory entries older than N days
 */
export function pruneOldEntries(
  directory: string,
  daysOld: number = DEFAULT_CONFIG.workingMemoryDays,
): PruneResult {
  const notepadPath = getNotepadPath(directory);
  if (!existsSync(notepadPath)) {
    migrateLegacyNotepad(directory, notepadPath);
  }
  if (!existsSync(notepadPath)) {
    return { pruned: 0, remaining: 0 };
  }

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      const section = findSection(readFileSync(notepadPath, "utf-8"), WORKING_MEMORY_HEADER);
      if (!section?.body) {
        return { pruned: 0, remaining: 0 } as PruneResult;
      }
      const { body } = section;

      // Match visible timestamps outside comments, but keep offsets into the original text.
      const entryHeading = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/;
      const entries: Array<{ timestamp: string; start: number }> = [];
      let start = 0;
      for (const token of body.matchAll(/<!--[\s\S]*?-->|\r?\n|$/g)) {
        if (token[0].startsWith("<!--")) continue;
        const line = body.slice(start, token.index);
        const heading = entryHeading.exec(line.replace(HTML_COMMENTS, ""));
        if (heading) {
          entries.push({ timestamp: heading[1], start });
        }
        start = token.index + token[0].length;
      }

      // Calculate cutoff date. Days are counted in UTC, like the entry times.
      const cutoff = new Date();
      cutoff.setUTCDate(cutoff.getUTCDate() - daysOld);

      // Copy retained ranges verbatim so pruning cannot change Markdown indentation.
      const kept: string[] = [];
      let from = 0;
      let pruned = 0;
      for (const [i, entry] of entries.entries()) {
        if (new Date(`${entry.timestamp}Z`) >= cutoff) continue;
        kept.push(body.slice(from, entry.start));
        from = entries[i + 1]?.start ?? body.length;
        pruned++;
      }

      if (pruned > 0) {
        kept.push(body.slice(from));
        const newContent = kept.join("").replace(/[\r\n]+$/, "");
        atomicWriteFileSync(notepadPath, section.replace(newContent));
      }
      return { pruned, remaining: entries.length - pruned };
    }, { timeoutMs: 5000 });
  } catch {
    return { pruned: 0, remaining: 0 };
  }
}

// ============================================================================
// Stats and Info
// ============================================================================

/**
 * Get notepad stats
 */
export function getNotepadStats(directory: string): NotepadStats {
  const notepadPath = getReadableNotepadPath(directory);

  if (!existsSync(notepadPath)) {
    return {
      exists: false,
      totalSize: 0,
      prioritySize: 0,
      workingMemoryEntries: 0,
      oldestEntry: null,
    };
  }

  const content = readFileSync(notepadPath, "utf-8");
  const priorityContext = extractSection(content, PRIORITY_HEADER) || "";
  const workingMemory = extractSection(content, WORKING_MEMORY_HEADER) || "";

  // Count entries — support both legacy ### and new HTML comment delimiter formats
  const wmMatches = workingMemory.match(
    /<\!-- WM:\d{4}-\d{2}-\d{2} \d{2}:\d{2} -->/g,
  );
  const legacyMatches = workingMemory.match(/### \d{4}-\d{2}-\d{2} \d{2}:\d{2}/g);
  const entryMatches = wmMatches ?? legacyMatches;
  const entryCount = entryMatches ? entryMatches.length : 0;

  // Find oldest entry
  let oldestEntry: string | null = null;
  if (entryMatches && entryMatches.length > 0) {
    // Extract just the timestamp part
    const timestamps = entryMatches.map((m) =>
      m.startsWith("<!--") ? m.replace(/^<\!-- WM:| -->$/g, "") : m.replace("### ", "")
    );
    timestamps.sort();
    oldestEntry = timestamps[0];
  }

  return {
    exists: true,
    totalSize: Buffer.byteLength(content, "utf-8"),
    prioritySize: Buffer.byteLength(priorityContext, "utf-8"),
    workingMemoryEntries: entryCount,
    oldestEntry,
  };
}

// ============================================================================
// Context Formatting
// ============================================================================

/**
 * Format context for injection into session
 */
export function formatNotepadContext(directory: string): string | null {
  const notepadPath = getReadableNotepadPath(directory);
  if (!existsSync(notepadPath)) {
    return null;
  }

  const priorityContext = getPriorityContext(directory);

  if (!priorityContext) {
    return null;
  }

  const lines = [
    "<notepad-priority>",
    "",
    "## Priority Context",
    "",
    priorityContext,
    "",
    "</notepad-priority>",
    "",
  ];

  return lines.join("\n");
}

/**
 * Format full notepad for display
 */
export function formatFullNotepad(directory: string): string | null {
  const content = readNotepad(directory);
  if (!content) {
    return null;
  }

  return content;
}
