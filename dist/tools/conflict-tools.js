/**
 * Git merge-conflict tools of the opt-in `conflict` group (OMC_ENABLE_TOOLS=conflict): conflict_list numbers the blocks
 * of a file at each call, and conflict_resolve replaces one block, after a check that it still has the hash that
 * conflict_list reported.
 */
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, fchmodSync, fsyncSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { scanConflictLines } from '../../scripts/lib/conflict-scan.mjs';
import { resolveToolFile } from './tool-output.js';
/** Files larger than this are scanned only up to this many bytes, and the output says so. */
const SCAN_MAX_BYTES = 10 * 1024 * 1024;
const TAKES = ['ours', 'theirs', 'base', 'both'];
const text = (value) => ({ content: [{ type: 'text', text: value }] });
const fail = (value) => ({ content: [{ type: 'text', text: value }], isError: true });
/** The lines of a text with the carriage return of each CRLF line removed: markers are matched without it. */
function scanLines(content) {
    return content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}
/** The first SCAN_MAX_BYTES of a regular file as text. `truncated` when the file is larger. */
function readScanText(file, size) {
    const length = Math.min(size, SCAN_MAX_BYTES);
    const fd = openSync(file, 'r');
    try {
        const buffer = Buffer.alloc(length);
        const read = readSync(fd, buffer, 0, length, 0);
        return { content: buffer.subarray(0, read).toString('utf8'), truncated: size > SCAN_MAX_BYTES };
    }
    finally {
        closeSync(fd);
    }
}
/** The first 8 hex digits of the SHA-256 of a block's lines, markers included. The same block gives the same hash. */
function blockHash(lines, block) {
    return createHash('sha256').update(lines.slice(block.startLine - 1, block.endLine).join('\n')).digest('hex').slice(0, 8);
}
/** The lines of one side of a block. `base` exists only in a diff3 block. */
function takeLines(block, take) {
    switch (take) {
        case 'ours':
            return block.oursLines;
        case 'theirs':
            return block.theirsLines;
        case 'both':
            return [...block.oursLines, ...block.theirsLines];
        case 'base':
            if (!block.baseLines)
                throw new Error('This block has no base section (2-way merge): take base works only on a diff3 block.');
            return block.baseLines;
    }
}
/**
 * The lines of `content`, with a line that is exactly @ours, @theirs, @both or @base replaced by that side. One trailing
 * newline is not a line. Other lines pass through as written.
 */
function contentLines(content, block) {
    const body = content.endsWith('\r\n') ? content.slice(0, -2) : content.endsWith('\n') ? content.slice(0, -1) : content;
    if (body === '')
        return [];
    const out = [];
    for (const raw of body.split('\n')) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        switch (line) {
            case '@ours':
                out.push(...block.oursLines);
                break;
            case '@theirs':
                out.push(...block.theirsLines);
                break;
            case '@both':
                out.push(...block.oursLines, ...block.theirsLines);
                break;
            case '@base':
                out.push(...takeLines(block, 'base'));
                break;
            default:
                out.push(line);
        }
    }
    return out;
}
/**
 * Write `text` to `file` through a temporary file in the same directory, renamed over `file`. The temporary file gets the
 * mode of `file` (the open mode is reduced by the umask, so the mode is set again on the descriptor). The rename replaces the
 * file's inode: hard links to the file keep the old content, and the owner and extended attributes of the file are not kept.
 * A temporary file is removed when the write or the rename fails.
 */
function writeKeepingMode(file, text) {
    const mode = statSync(file).mode & 0o7777;
    const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(temp, 'wx', mode);
    try {
        writeFileSync(fd, text, 'utf8');
        fchmodSync(fd, mode);
        fsyncSync(fd);
    }
    catch (error) {
        closeSync(fd);
        unlinkSync(temp);
        throw error;
    }
    closeSync(fd);
    try {
        renameSync(temp, file);
    }
    catch (error) {
        unlinkSync(temp);
        throw error;
    }
}
const conflictListSchema = {
    path: z.string().min(1).describe('File to scan for conflict markers'),
};
export const conflictListTool = {
    name: 'conflict_list',
    description: 'List the git merge-conflict blocks of a file: number, line range, side sizes and a hash for conflict_resolve. Scans the first 10 MB.',
    annotations: { readOnlyHint: true },
    schema: conflictListSchema,
    handler: async (args) => {
        try {
            const file = resolveToolFile(args.path, { insideProject: false });
            const stat = statSync(file);
            if (!stat.isFile())
                return fail(`${args.path} is not a regular file.`);
            const scanned = readScanText(file, stat.size);
            const lines = scanLines(scanned.content);
            const blocks = scanConflictLines(lines, 1);
            const out = [];
            if (blocks.length === 0) {
                out.push('No conflicts');
            }
            else {
                const word = blocks.length === 1 ? 'conflict' : 'conflicts';
                out.push(`${blocks.length} unresolved ${word} in ${args.path}`);
                blocks.forEach((block, index) => {
                    const base = block.baseLines ? block.baseLines.length : 'none';
                    out.push(`#${index + 1} L${block.startLine}-${block.endLine} ours=${block.oursLines.length} base=${base} theirs=${block.theirsLines.length} hash=${blockHash(lines, block)}`);
                });
            }
            if (scanned.truncated)
                out.push('note: file scan hit the 10 MB cap; more conflicts may exist beyond it.');
            return text(out.join('\n'));
        }
        catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
        }
    },
};
const conflictResolveSchema = {
    path: z.string().min(1).describe('File with the conflict'),
    block: z.number().int().min(1).describe('Block number from conflict_list'),
    hash: z.string().regex(/^[0-9a-f]{8}$/).describe('Hash of the block from conflict_list'),
    take: z.enum(TAKES).optional().describe('Side to keep: ours, theirs, base or both. Send take or content'),
    content: z.string().optional().describe('Text that replaces the block; a line @ours, @theirs, @base or @both expands to that side'),
};
export const conflictResolveTool = {
    name: 'conflict_resolve',
    description: 'Replace one conflict block (markers included) with one side or with content. Block and hash come from conflict_list; a changed block is refused. Keeps CRLF and the file mode.',
    annotations: { destructiveHint: true },
    schema: conflictResolveSchema,
    handler: async (args) => {
        try {
            if ((args.take === undefined) === (args.content === undefined))
                return fail('Send either take or content, not both.');
            const file = resolveToolFile(args.path, { insideProject: true });
            const stat = statSync(file);
            if (!stat.isFile())
                return fail(`${args.path} is not a regular file.`);
            if (stat.size > SCAN_MAX_BYTES)
                return fail(`${args.path} is larger than 10 MB; conflict_resolve does not rewrite it.`);
            const bytes = readFileSync(file);
            const raw = bytes.toString('utf8');
            // Text that is not valid UTF-8 would come back with U+FFFD in place of each undecodable byte: refuse it instead.
            if (!Buffer.from(raw, 'utf8').equals(bytes))
                return fail(`${args.path} is not valid UTF-8; conflict_resolve refuses to rewrite it.`);
            // The rewrite replaces the file, so a file the process cannot write is refused before anything is written.
            try {
                accessSync(file, constants.W_OK);
            }
            catch {
                return fail(`${args.path} is read-only; conflict_resolve does not change it.`);
            }
            const lines = scanLines(raw);
            const block = scanConflictLines(lines, 1)[args.block - 1];
            if (!block)
                return fail(`No conflict block ${args.block} in ${args.path}. Run conflict_list.`);
            if (blockHash(lines, block) !== args.hash)
                return fail(`Block ${args.block} changed since conflict_list. Run conflict_list again.`);
            const replacement = args.take !== undefined ? takeLines(block, args.take) : contentLines(args.content ?? '', block);
            // The file is split on LF as it is, so CR at the end of a kept line stays; a replaced line gets CR only in a CRLF file.
            const cr = raw.includes('\r\n') ? '\r' : '';
            const rawLines = raw.split('\n');
            const next = [
                ...rawLines.slice(0, block.startLine - 1),
                ...replacement.map((line) => line + cr),
                ...rawLines.slice(block.endLine),
            ].join('\n');
            writeKeepingMode(file, next);
            const left = scanConflictLines(scanLines(next), 1).length;
            return text(`Resolved block ${args.block} in ${args.path}. Unresolved conflicts left: ${left}.`);
        }
        catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
        }
    },
};
export const conflictTools = [conflictListTool, conflictResolveTool];
