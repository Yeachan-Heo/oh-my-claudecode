/**
 * Notepad Support
 *
 * Implements compaction-resilient memory persistence using notepad.md format.
 * Provides a three-tier memory system:
 * 1. Priority Context - Always loaded, critical discoveries (max 500 chars)
 * 2. Working Memory - Session notes, removed only by notepad_prune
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
 * <!-- Session notes. Removed only by notepad_prune. -->
 *
 * ## MANUAL
 * <!-- User content. Never auto-pruned. -->
 * ```
 */

import { existsSync, readFileSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { getOmcRoot } from "../../lib/worktree-paths.js";
import { resolveMemoryLocation } from "../../lib/memory-location.js";
import { memorySwitch } from "../../../scripts/lib/memory-switch.cjs";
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

/** A session id as a Working Memory entry marker takes it. The id cannot end the comment that holds it. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** The hidden line under an entry heading that names the session which wrote the entry. */
const SESSION_MARKER = /^<!-- S:([A-Za-z0-9_-]{1,128}) -->$/;
const ENTRY_HEADING = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/;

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
 * The file of the notepad of a directory, or the reason its memory location is refused. Under OMC_MEMORY=1 the notepad
 * is in the memory location, as the wiki and the memory index use it, so every reader and writer finds the same file.
 * A refused location (a home directory, a filesystem root) has no notepad. Otherwise the notepad is in getOmcRoot.
 */
function notepadFile(directory: string): { path: string } | { refusal: string } {
  if (!memorySwitch("memory", process.env)) return { path: join(getOmcRoot(directory), NOTEPAD_FILENAME) };
  const location = resolveMemoryLocation(directory, process.env);
  return location.ok ? { path: join(location.omcRoot, NOTEPAD_FILENAME) } : { refusal: location.reason };
}

/**
 * Get the path to notepad.md in .omc subdirectory. Throws when the memory location of the directory is refused
 * under OMC_MEMORY=1, so a write reports why it failed.
 */
export function getNotepadPath(directory: string): string {
  const file = notepadFile(directory);
  if ("refusal" in file) throw new Error(`Memory location refused: ${file.refusal}`);
  return file.path;
}

/**
 * The notepad path, or null when the memory location is refused: a read then finds no notepad, and a write fails by its
 * return value. getNotepadPath is the throwing form for callers that report the reason.
 */
function notepadPathOrNull(directory: string): string | null {
  const file = notepadFile(directory);
  return "path" in file ? file.path : null;
}

/**
 * Initialize notepad.md if it doesn't exist
 */
export function initNotepad(directory: string): boolean {
  const notepadPath = getNotepadPath(directory);
  const omcDir = dirname(notepadPath);
  if (!existsSync(omcDir)) {
    try {
      mkdirSync(omcDir, { recursive: true });
    } catch {
      return false;
    }
  }

  if (existsSync(notepadPath)) {
    return true; // Already exists
  }

  const content = `# Notepad
<!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->

${PRIORITY_HEADER}
<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->

${WORKING_MEMORY_HEADER}
<!-- Session notes. Removed only by notepad_prune. -->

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
  const notepadPath = notepadPathOrNull(directory);
  if (notepadPath === null || !existsSync(notepadPath)) {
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

/** One Working Memory entry as it is read back. */
export interface WorkingEntry {
  /** The time of the entry, `YYYY-MM-DD HH:MM` in UTC. */
  timestamp: string;
  /** The text of the entry, without the session marker. */
  content: string;
}

export interface SessionWorkingMemory {
  /** The entries the session wrote, newest first. */
  entries: WorkingEntry[];
  /** Entries of other sessions and entries with no session marker. They are only counted. */
  others: number;
}

/**
 * The Working Memory entries that `sessionId` wrote, newest first, and the number of the other entries: those of other sessions and
 * those with no marker. Null when the notepad has no Working Memory section. Only this session's entries are returned.
 */
export function sessionWorkingMemory(directory: string, sessionId: string): SessionWorkingMemory | null {
  const content = readNotepad(directory);
  const section = content === null ? null : findSection(content, WORKING_MEMORY_HEADER);
  if (!section) return null;

  const entries = entriesOf(section.body);
  return {
    entries: entries
      .filter((entry) => entry.owner === sessionId)
      .reverse()
      .map(({ timestamp, content: text }) => ({ timestamp, content: text })),
    others: entries.filter((entry) => entry.owner !== sessionId).length,
  };
}

/** Splits a Working Memory body into entries. The marker is read only from the line right under an entry heading. */
function entriesOf(body: string): Array<{ timestamp: string; owner: string | null; content: string }> {
  const parsed: Array<{ timestamp: string; owner: string | null; lines: string[] }> = [];
  let afterHeading = false;
  for (const line of body.split(/\r?\n/)) {
    const heading = ENTRY_HEADING.exec(line);
    if (heading) {
      parsed.push({ timestamp: heading[1], owner: null, lines: [] });
      afterHeading = true;
      continue;
    }
    const entry = parsed.at(-1);
    if (entry === undefined) continue;
    const marker = afterHeading ? SESSION_MARKER.exec(line) : null;
    if (marker) entry.owner = marker[1];
    else entry.lines.push(line);
    afterHeading = false;
  }
  return parsed.map(({ timestamp, owner, lines }) => ({ timestamp, owner, content: lines.join("\n").trim() }));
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
  const notepadPath = notepadPathOrNull(directory);
  if (notepadPath === null) return { success: false };

  // Initialize if needed
  if (!existsSync(notepadPath)) {
    if (!initNotepad(directory)) {
      return { success: false };
    }
  }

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

// True when the body already holds the note as whole lines; line endings do not matter.
function bodyHoldsNote(body: string, note: string): boolean {
  return `\n${body.replace(/\r\n/g, "\n")}\n`.includes(`\n${note.replace(/\r\n/g, "\n")}\n`);
}

/**
 * Add an agent note to the end of Priority Context without replacing the user's text. The section stays within
 * priorityMaxChars; a note that does not fit goes to MANUAL, so nothing is dropped.
 */
export function addPriorityNote(
  directory: string,
  content: string,
  config: NotepadConfig = DEFAULT_CONFIG,
): boolean {
  const notepadPath = notepadPathOrNull(directory);
  if (notepadPath === null) return false;

  if (!existsSync(notepadPath)) {
    if (!initNotepad(directory)) {
      return false;
    }
  }

  const note = keepInsideNote(content.trim());

  try {
    const appended = withFileLockSync(lockPathFor(notepadPath), () => {
      const section = findSection(readFileSync(notepadPath, "utf-8"), PRIORITY_HEADER);
      if (!section) {
        return false;
      }

      // A repeated tag from the same agent output: the note is already in Priority Context.
      if (bodyHoldsNote(section.body, note)) {
        return true;
      }

      const next = section.body ? `${section.body}${section.eol}${note}` : note;
      if (next.length > config.priorityMaxChars) {
        return false;
      }

      atomicWriteFileSync(notepadPath, section.replace(next));
      return true;
    }, { timeoutMs: 5000 });
    return appended || addManualEntry(directory, content);
  } catch {
    return false;
  }
}

/**
 * Add entry to Working Memory with timestamp. Under OMC_MEMORY=1 an entry written with a valid session id carries a hidden
 * marker of that session, so the session's entries can be read back after a compaction. Any other entry has no marker,
 * and its text never reads as a marker of a session.
 */
export function addWorkingMemoryEntry(
  directory: string,
  content: string,
  sessionId?: string,
): boolean {
  const owner = sessionId !== undefined && SESSION_ID_PATTERN.test(sessionId) && memorySwitch("memory", process.env)
    ? sessionId
    : undefined;
  return appendEntry(directory, WORKING_MEMORY_HEADER, content, owner);
}

/**
 * Add to MANUAL section
 */
export function addManualEntry(directory: string, content: string): boolean {
  return appendEntry(directory, MANUAL_HEADER, content);
}

function appendEntry(directory: string, header: string, content: string, owner?: string): boolean {
  const notepadPath = notepadPathOrNull(directory);
  if (notepadPath === null) return false;

  // Initialize if needed
  if (!existsSync(notepadPath)) {
    if (!initNotepad(directory)) {
      return false;
    }
  }

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      const section = findSection(readFileSync(notepadPath, "utf-8"), header);
      if (!section) {
        return false;
      }

      const { body, eol } = section;
      const timestamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const marker = owner === undefined ? "" : `<!-- S:${owner} -->${eol}`;
      const text = keepInsideNote(content);
      // Without an owner, a first line that is a session marker would be read as the marker of a session. A blank line
      // under the heading keeps it as text; the read trims that blank line. Only Working Memory entries are read for markers.
      const guard =
        header === WORKING_MEMORY_HEADER && owner === undefined && SESSION_MARKER.test(text.split(/\r?\n/, 1)[0]) ? eol : "";
      const entry = `### ${timestamp}${eol}${marker}${guard}${text}`;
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
  const notepadPath = notepadPathOrNull(directory);
  if (notepadPath === null || !existsSync(notepadPath)) {
    return { pruned: 0, remaining: 0 };
  }

  try {
    return withFileLockSync(lockPathFor(notepadPath), () => {
      const section = findSection(readFileSync(notepadPath, "utf-8"), WORKING_MEMORY_HEADER);
      if (!section?.body) {
        return { pruned: 0, remaining: 0 } as PruneResult;
      }
      const { body } = section;

      // Calculate cutoff date. Days are counted in UTC, like the entry times.
      const cutoff = new Date();
      cutoff.setUTCDate(cutoff.getUTCDate() - daysOld);

      // A comment may hide old dated lines. It cannot run across a recent entry heading unless it
      // opens inside a recent entry: then the hidden lines are only not-pruned text, so no recent
      // text is removed. An unclosed `<!--` in an old note still cannot swallow the newer entries.
      const headings = [...body.matchAll(/^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2})/gm)].map((heading) => ({
        at: heading.index,
        recent: new Date(`${heading[1]}Z`) >= cutoff,
      }));
      const commentEnd = (open: number): number => {
        const close = body.indexOf("-->", open + 4);
        if (close < 0) return 0;
        const crossesRecent = headings.some((h) => h.recent && h.at > open && h.at < close);
        const opener = headings.filter((h) => h.at < open).at(-1);
        if (crossesRecent && !opener?.recent) return 0;
        return close + 3;
      };

      // Match visible timestamps outside comments, but keep offsets into the original text.
      const entryHeading = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/;
      const entries: Array<{ timestamp: string; start: number }> = [];
      let start = 0;
      let hiddenUntil = 0;
      for (const token of body.matchAll(/<!--|\r?\n|$/g)) {
        if (token.index < hiddenUntil) continue;
        if (token[0] === "<!--") {
          // An unclosed or blocked `<!--` is plain text and is left for the next token.
          hiddenUntil = commentEnd(token.index);
          continue;
        }
        const line = body.slice(start, token.index);
        const heading = entryHeading.exec(line.replace(HTML_COMMENTS, ""));
        if (heading) {
          entries.push({ timestamp: heading[1], start });
        }
        start = token.index + token[0].length;
      }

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
  const notepadPath = notepadPathOrNull(directory);

  if (notepadPath === null || !existsSync(notepadPath)) {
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
  const notepadPath = notepadPathOrNull(directory);
  if (notepadPath === null || !existsSync(notepadPath)) {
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
