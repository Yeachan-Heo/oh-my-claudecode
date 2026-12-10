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

import { existsSync, readFileSync, mkdirSync } from "fs";
import { join } from "path";
import { getOmcRoot } from "../../lib/worktree-paths.js";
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

interface SectionRegexSet {
  extract: RegExp;
  replace: RegExp;
  comment: RegExp;
}

const SECTION_REGEXES: Record<string, SectionRegexSet> = {
  [PRIORITY_HEADER]: createSectionRegexSet(PRIORITY_HEADER),
  [WORKING_MEMORY_HEADER]: createSectionRegexSet(WORKING_MEMORY_HEADER),
  [MANUAL_HEADER]: createSectionRegexSet(MANUAL_HEADER),
};

function createSectionRegexSet(header: string): SectionRegexSet {
  return {
    extract: new RegExp(`${header}\\n([\\s\\S]*?)(?=\\n## [^#]|$)`),
    // Mirrors `extract`: the boundary lookahead is anchored to a line start and
    // excludes `### ` subsections, so a section body is never cut short at the
    // first entry heading. Trailing blank lines are absorbed so the replacement
    // can emit a single deterministic separator.
    replace: new RegExp(`(${header}\\n)([\\s\\S]*?)\\n*(?=\\n## [^#]|$)`),
    comment: new RegExp(`${header}\\n(<!--[\\s\\S]*?-->)`),
  };
}

function getSectionRegexSet(header: string): SectionRegexSet {
  return SECTION_REGEXES[header] ?? createSectionRegexSet(header);
}

/**
 * Spaces that make part of a note look like notepad structure. A line that
 * starts with `## ` ends the section (leading whitespace counts, because prune
 * trims it). The headings of the later sections and the entry timestamps are
 * also found inside a line, so `### MANUAL` would be taken for `## MANUAL`.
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
  return join(getOmcRoot(directory), NOTEPAD_FILENAME);
}

/**
 * Initialize notepad.md if it doesn't exist
 */
export function initNotepad(directory: string): boolean {
  const omcDir = getOmcRoot(directory);
  if (!existsSync(omcDir)) {
    try {
      mkdirSync(omcDir, { recursive: true });
    } catch {
      return false;
    }
  }

  const notepadPath = getNotepadPath(directory);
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
  const notepadPath = getNotepadPath(directory);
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
 * Extract a section from notepad content using regex
 */
function extractSection(content: string, header: string): string | null {
  // Match from header to next section (## followed by space, at start of line)
  // We need to match ## at the start of a line, not ### which is a subsection
  const match = content.match(getSectionRegexSet(header).extract);
  if (!match) {
    return null;
  }

  // Clean up the content - remove HTML comments and trim
  let section = match[1];
  section = section.replace(/<!--[\s\S]*?-->/g, "").trim();

  return section || null;
}

/**
 * Replace a section in notepad content
 */
function replaceSection(
  content: string,
  header: string,
  newContent: string,
): string {
  const { replace, comment: commentPattern } = getSectionRegexSet(header);

  // Preserve comment if it exists
  const commentMatch = content.match(commentPattern);
  const preservedComment = commentMatch ? commentMatch[1] + "\n" : "";

  // Function replacement: `newContent` and `preservedComment` are user/section
  // text and must never be interpreted as replacement patterns (`$1`, `$&`,
  // `` $` ``, `$'`).
  return content.replace(
    replace,
    (_match, matchedHeader: string) =>
      `${matchedHeader}${preservedComment}${newContent}\n`,
  );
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
      let notepadContent = readFileSync(notepadPath, "utf-8");

      // Check size
      const warning =
        content.length > config.priorityMaxChars
          ? `Priority Context exceeds ${config.priorityMaxChars} chars (${content.length} chars). Consider condensing.`
          : undefined;

      // Replace the section
      notepadContent = replaceSection(
        notepadContent,
        PRIORITY_HEADER,
        keepInsideNote(content),
      );

      atomicWriteFileSync(notepadPath, notepadContent);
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
  // Initialize if needed
  if (!existsSync(getNotepadPath(directory))) {
    if (!initNotepad(directory)) {
      return false;
    }
  }

  const notepadPath = getNotepadPath(directory);

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      let notepadContent = readFileSync(notepadPath, "utf-8");

      // Get current Working Memory content
      const currentMemory =
        extractSection(notepadContent, WORKING_MEMORY_HEADER) || "";

      // Format timestamp
      const now = new Date();
      const timestamp = now.toISOString().slice(0, 16).replace("T", " "); // YYYY-MM-DD HH:MM

      // Add new entry
      const newEntry = `### ${timestamp}\n${keepInsideNote(content)}\n`;
      const updatedMemory = currentMemory
        ? currentMemory + "\n" + newEntry
        : newEntry;

      // Replace the section
      notepadContent = replaceSection(
        notepadContent,
        WORKING_MEMORY_HEADER,
        updatedMemory,
      );

      atomicWriteFileSync(notepadPath, notepadContent);
      return true;
    }, { timeoutMs: 5000 });
  } catch {
    return false;
  }
}

/**
 * Add to MANUAL section
 */
export function addManualEntry(directory: string, content: string): boolean {
  // Initialize if needed
  if (!existsSync(getNotepadPath(directory))) {
    if (!initNotepad(directory)) {
      return false;
    }
  }

  const notepadPath = getNotepadPath(directory);

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      let notepadContent = readFileSync(notepadPath, "utf-8");

      // Get current MANUAL content
      const currentManual = extractSection(notepadContent, MANUAL_HEADER) || "";

      // Add new entry with timestamp
      const now = new Date();
      const timestamp = now.toISOString().slice(0, 16).replace("T", " "); // YYYY-MM-DD HH:MM
      const newEntry = `### ${timestamp}\n${keepInsideNote(content)}\n`;
      const updatedManual = currentManual
        ? currentManual + "\n" + newEntry
        : newEntry;

      // Replace the section
      notepadContent = replaceSection(notepadContent, MANUAL_HEADER, updatedManual);

      atomicWriteFileSync(notepadPath, notepadContent);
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
    return { pruned: 0, remaining: 0 };
  }

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      let notepadContent = readFileSync(notepadPath, "utf-8");
      const workingMemory = extractSection(notepadContent, WORKING_MEMORY_HEADER);

      if (!workingMemory) {
        return { pruned: 0, remaining: 0 } as PruneResult;
      }

      // Parse entries. Only a whole `### YYYY-MM-DD HH:MM` line starts an
      // entry, so `###` subheadings and `###` inside a line stay in their
      // entry. Text before the first entry is kept.
      const entryHeading = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/;
      const preamble: string[] = [];
      const entries: Array<{ timestamp: string; lines: string[] }> = [];

      for (const line of workingMemory.split("\n")) {
        const heading = entryHeading.exec(line);
        if (heading) {
          entries.push({ timestamp: heading[1], lines: [] });
        } else if (entries.length > 0) {
          entries[entries.length - 1].lines.push(line);
        } else {
          preamble.push(line);
        }
      }

      // Calculate cutoff date. Days are counted in UTC, like the entry times.
      const cutoff = new Date();
      cutoff.setUTCDate(cutoff.getUTCDate() - daysOld);

      // Filter entries
      const kept = entries.filter((entry) => {
        // Without the "Z" the time would be read as local time.
        const entryDate = new Date(`${entry.timestamp}Z`);
        return entryDate >= cutoff;
      });

      const pruned = entries.length - kept.length;

      // Rebuild Working Memory section
      const newContent = [
        preamble.join("\n").trim(),
        ...kept.map(
          (entry) => `### ${entry.timestamp}\n${entry.lines.join("\n").trim()}`,
        ),
      ]
        .filter(Boolean)
        .join("\n\n");

      notepadContent = replaceSection(
        notepadContent,
        WORKING_MEMORY_HEADER,
        newContent,
      );

      atomicWriteFileSync(notepadPath, notepadContent);
      return { pruned, remaining: kept.length } as PruneResult;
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
  const notepadPath = getNotepadPath(directory);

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
  const notepadPath = getNotepadPath(directory);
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
