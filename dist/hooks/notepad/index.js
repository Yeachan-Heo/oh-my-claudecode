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
// Constants
// ============================================================================
export const NOTEPAD_FILENAME = "notepad.md";
export const DEFAULT_CONFIG = {
    priorityMaxChars: 500,
    workingMemoryDays: 7,
    maxTotalSize: 8192, // 8KB
};
export const PRIORITY_HEADER = "## Priority Context";
export const WORKING_MEMORY_HEADER = "## Working Memory";
export const MANUAL_HEADER = "## MANUAL";
const SECTION_REGEXES = {
    [PRIORITY_HEADER]: createSectionRegex(PRIORITY_HEADER),
    [WORKING_MEMORY_HEADER]: createSectionRegex(WORKING_MEMORY_HEADER),
    [MANUAL_HEADER]: createSectionRegex(MANUAL_HEADER),
};
function createSectionRegex(header) {
    // Stop at the next level-two heading (even for an empty section) or EOF.
    // With multiline anchors, $ alone would also match the end of every line.
    return new RegExp(`^${header}(\\r?\\n)([\\s\\S]*?)(?=^## [^#]|(?![\\s\\S]))`, "m");
}
/**
 * Spaces that make part of a note look like notepad structure. A line that
 * starts with `## ` ends the section. Later section headings and entry
 * timestamps are also found inside a line, so `### MANUAL` would be taken for `## MANUAL`.
 */
const NOTE_STRUCTURE_SPACES = /(?<=^\s*##) (?!#)|(?<=##) (?=Working Memory|MANUAL)|(?<=###) (?=\d{4}-\d{2}-\d{2} \d{2}:\d{2})/gm;
/**
 * Write these spaces as tabs. `##<tab>Title` is the same Markdown heading, but
 * no reader of notepad.md takes it for a section or an entry.
 * Keep in sync with templates/hooks/post-tool-use.mjs.
 */
function keepInsideNote(content) {
    return content.replace(NOTE_STRUCTURE_SPACES, "\t");
}
// ============================================================================
// File Operations
// ============================================================================
/**
 * Get the path to notepad.md in .omc subdirectory
 */
export function getNotepadPath(directory) {
    return join(getOmcRoot(directory), NOTEPAD_FILENAME);
}
/**
 * Initialize notepad.md if it doesn't exist
 */
export function initNotepad(directory) {
    const omcDir = getOmcRoot(directory);
    if (!existsSync(omcDir)) {
        try {
            mkdirSync(omcDir, { recursive: true });
        }
        catch {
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
    }
    catch {
        return false;
    }
}
/**
 * Read entire notepad content
 */
export function readNotepad(directory) {
    const notepadPath = getNotepadPath(directory);
    if (!existsSync(notepadPath)) {
        return null;
    }
    try {
        return readFileSync(notepadPath, "utf-8");
    }
    catch {
        return null;
    }
}
/**
 * Keep the raw body for edits. Only the read API should strip user comments.
 */
function findSection(content, header) {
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
        replace(next) {
            // Splice literal text so dollar sequences in notes are never expanded.
            const prefix = comment ? comment + eol : "";
            return content.slice(0, start) + header + eol + prefix + next + eol + eol +
                content.slice(start + section.length);
        },
    };
}
const HTML_COMMENTS = /<!--[\s\S]*?-->/g;
function extractSection(content, header) {
    const section = findSection(content, header)?.body.replace(HTML_COMMENTS, "").trim();
    return section || null;
}
// ============================================================================
// Section Access
// ============================================================================
/**
 * Get Priority Context section only (for injection)
 */
export function getPriorityContext(directory) {
    const content = readNotepad(directory);
    if (!content) {
        return null;
    }
    return extractSection(content, PRIORITY_HEADER);
}
/**
 * Get Working Memory section
 */
export function getWorkingMemory(directory) {
    const content = readNotepad(directory);
    if (!content) {
        return null;
    }
    return extractSection(content, WORKING_MEMORY_HEADER);
}
/**
 * Get MANUAL section
 */
export function getManualSection(directory) {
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
export function setPriorityContext(directory, content, config = DEFAULT_CONFIG) {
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
            const warning = content.length > config.priorityMaxChars
                ? `Priority Context exceeds ${config.priorityMaxChars} chars (${content.length} chars). Consider condensing.`
                : undefined;
            atomicWriteFileSync(notepadPath, section.replace(keepInsideNote(content)));
            return { success: true, warning };
        }, { timeoutMs: 5000 });
    }
    catch {
        return { success: false };
    }
}
// True when the body already holds the note as whole lines; line endings do not matter.
function bodyHoldsNote(body, note) {
    return `\n${body.replace(/\r\n/g, "\n")}\n`.includes(`\n${note.replace(/\r\n/g, "\n")}\n`);
}
/**
 * Add an agent note to the end of Priority Context without replacing the user's text. The section stays within
 * priorityMaxChars; a note that does not fit goes to MANUAL, so nothing is dropped.
 */
export function addPriorityNote(directory, content, config = DEFAULT_CONFIG) {
    if (!existsSync(getNotepadPath(directory))) {
        if (!initNotepad(directory)) {
            return false;
        }
    }
    const notepadPath = getNotepadPath(directory);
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
    }
    catch {
        return false;
    }
}
/**
 * Add entry to Working Memory with timestamp
 */
export function addWorkingMemoryEntry(directory, content) {
    return appendEntry(directory, WORKING_MEMORY_HEADER, content);
}
/**
 * Add to MANUAL section
 */
export function addManualEntry(directory, content) {
    return appendEntry(directory, MANUAL_HEADER, content);
}
function appendEntry(directory, header, content) {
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
    }
    catch {
        return false;
    }
}
// ============================================================================
// Pruning
// ============================================================================
/**
 * Prune Working Memory entries older than N days
 */
export function pruneOldEntries(directory, daysOld = DEFAULT_CONFIG.workingMemoryDays) {
    const notepadPath = getNotepadPath(directory);
    if (!existsSync(notepadPath)) {
        return { pruned: 0, remaining: 0 };
    }
    try {
        return withFileLockSync(lockPathFor(notepadPath), () => {
            const section = findSection(readFileSync(notepadPath, "utf-8"), WORKING_MEMORY_HEADER);
            if (!section?.body) {
                return { pruned: 0, remaining: 0 };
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
            const commentEnd = (open) => {
                const close = body.indexOf("-->", open + 4);
                if (close < 0)
                    return 0;
                const crossesRecent = headings.some((h) => h.recent && h.at > open && h.at < close);
                const opener = headings.filter((h) => h.at < open).at(-1);
                if (crossesRecent && !opener?.recent)
                    return 0;
                return close + 3;
            };
            // Match visible timestamps outside comments, but keep offsets into the original text.
            const entryHeading = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/;
            const entries = [];
            let start = 0;
            let hiddenUntil = 0;
            for (const token of body.matchAll(/<!--|\r?\n|$/g)) {
                if (token.index < hiddenUntil)
                    continue;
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
            const kept = [];
            let from = 0;
            let pruned = 0;
            for (const [i, entry] of entries.entries()) {
                if (new Date(`${entry.timestamp}Z`) >= cutoff)
                    continue;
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
    }
    catch {
        return { pruned: 0, remaining: 0 };
    }
}
// ============================================================================
// Stats and Info
// ============================================================================
/**
 * Get notepad stats
 */
export function getNotepadStats(directory) {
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
    const wmMatches = workingMemory.match(/<\!-- WM:\d{4}-\d{2}-\d{2} \d{2}:\d{2} -->/g);
    const legacyMatches = workingMemory.match(/### \d{4}-\d{2}-\d{2} \d{2}:\d{2}/g);
    const entryMatches = wmMatches ?? legacyMatches;
    const entryCount = entryMatches ? entryMatches.length : 0;
    // Find oldest entry
    let oldestEntry = null;
    if (entryMatches && entryMatches.length > 0) {
        // Extract just the timestamp part
        const timestamps = entryMatches.map((m) => m.startsWith("<!--") ? m.replace(/^<\!-- WM:| -->$/g, "") : m.replace("### ", ""));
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
export function formatNotepadContext(directory) {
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
export function formatFullNotepad(directory) {
    const content = readNotepad(directory);
    if (!content) {
        return null;
    }
    return content;
}
