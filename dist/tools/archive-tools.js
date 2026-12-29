/**
 * archive_read: lists and reads an archive without unpacking it to disk. The tool is in the opt-in group `archive`.
 */
import { z } from 'zod';
import { singleErrorBlock } from '../agents/prompt-helpers.js';
import { findArchiveNode, listArchiveDirectory, normalizeEntryPath, openArchive } from './archive-reader.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
/** The most text one call returns, before the frame. */
const MAX_OUTPUT_BYTES = 32 * 1024;
/** Lines of one page. The page is kept below the output cap so the footer that names the next offset fits. */
const PAGE_BYTES = 31 * 1024;
/** A file whose first bytes hold a NUL byte is binary: only its size is returned. */
const BINARY_SCAN_BYTES = 8 * 1024;
const archiveShape = {
    path: z.string().describe('Archive file path'),
    entry: z.string().optional().describe('Path inside the archive (omit for the root)'),
    offset: z.number().int().min(0).optional().describe('First line or listing index (default 0)'),
    limit: z.number().int().min(1).optional().describe('Most lines or listing entries to return'),
};
const archiveInput = z.object(archiveShape);
export const archiveReadTool = {
    name: 'archive_read',
    description: 'Lists and reads a zip, tar or tar.gz archive without unpacking it to disk. Without entry it lists the root; a directory lists its children; a file returns its text. Long output is paged: use the offset it names.',
    annotations: { readOnlyHint: true },
    schema: archiveShape,
    handler: async (rawArgs) => {
        const parsed = archiveInput.safeParse(rawArgs);
        if (!parsed.success) {
            return singleErrorBlock(`Invalid arguments: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
        }
        const args = parsed.data;
        try {
            const archivePath = resolveToolFile(args.path, { insideProject: false });
            const archive = await openArchive(archivePath);
            try {
                const entryPath = normalizeEntryPath(args.entry ?? '');
                const node = findArchiveNode(archive, entryPath);
                if (!node)
                    return singleErrorBlock(`Archive entry not found: ${args.entry ?? '/'}`);
                const offset = args.offset ?? 0;
                const limit = args.limit;
                let page;
                if (node.isDirectory) {
                    const lines = listArchiveDirectory(archive, entryPath).map((child) => child.isDirectory ? `${child.name}/` : `${child.name}  ${child.size} B`);
                    page = pageLines(lines, offset, limit);
                }
                else {
                    const entry = archive.entries.get(entryPath);
                    if (!entry)
                        return singleErrorBlock(`Archive entry not found: ${args.entry ?? '/'}`);
                    const bytes = await entry.read();
                    if (isBinary(bytes)) {
                        page = pageLines([`Binary file, ${bytes.length} bytes; contents not shown.`], offset, limit);
                    }
                    else {
                        page = pageText(Buffer.from(bytes).toString('utf8'), offset, limit);
                    }
                }
                const footer = page.next === undefined ? '' : `\n[more: next offset ${page.next} of ${page.total}]`;
                const text = frameUntrusted(capToolText(page.text + footer, MAX_OUTPUT_BYTES), {
                    tool: 'archive_read',
                    source: args.path,
                });
                return { content: [{ type: 'text', text }] };
            }
            finally {
                await archive.close();
            }
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const text = frameUntrusted(capToolText(message, MAX_OUTPUT_BYTES), {
                tool: 'archive_read',
                source: args.path,
            });
            return singleErrorBlock(text);
        }
    },
};
function isBinary(bytes) {
    return bytes.subarray(0, BINARY_SCAN_BYTES).includes(0);
}
/**
 * The lines from `offset`, at most `limit` of them and PAGE_BYTES of text. `next` is the index of the first line that
 * was not returned, or undefined when the page reaches the end. A line that does not fit a page by itself is cut, and
 * the page moves on past it.
 */
function pageLines(lines, offset, limit) {
    const end = limit === undefined ? lines.length : Math.min(lines.length, offset + limit);
    const kept = [];
    let bytes = 0;
    let index = offset;
    while (index < end) {
        const line = lines[index];
        const size = Buffer.byteLength(line) + 1;
        if (bytes + size > PAGE_BYTES) {
            if (kept.length === 0) {
                kept.push(capToolText(line, PAGE_BYTES));
                index += 1;
            }
            break;
        }
        kept.push(line);
        bytes += size;
        index += 1;
    }
    return { text: kept.join('\n'), next: index < lines.length ? index : undefined, total: lines.length };
}
/**
 * Pages the lines of text without first splitting the whole text into an array: an entry near the per-entry limit
 * made mostly of newlines would otherwise create millions of line strings before the page cap applies.
 */
function pageText(text, offset, limit) {
    const end = limit === undefined ? Infinity : offset + limit;
    const kept = [];
    let bytes = 0;
    let total = 0;
    let next;
    let start = 0;
    while (start < text.length) {
        const newline = text.indexOf('\n', start);
        const lineEnd = newline < 0 ? text.length : newline;
        const endWithoutCr = lineEnd > start && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
        const index = total++;
        if (next === undefined && index >= offset && index < end) {
            const line = text.slice(start, endWithoutCr);
            const size = Buffer.byteLength(line) + 1;
            if (bytes + size > PAGE_BYTES) {
                if (kept.length === 0) {
                    kept.push(capToolText(line, PAGE_BYTES));
                    next = index + 1;
                }
                else {
                    next = index;
                }
            }
            else {
                kept.push(line);
                bytes += size;
            }
        }
        if (newline < 0)
            break;
        start = newline + 1;
    }
    if (next === undefined && end < total)
        next = end;
    if (next !== undefined && next >= total)
        next = undefined;
    return { text: kept.join('\n'), next, total };
}
export const archiveTools = [archiveReadTool];
