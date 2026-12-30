/**
 * Encoding-preserving text tools (OMC_ENABLE_TOOLS=encoding). text_read shows a text file in its own encoding, with a
 * header line and numbered lines. text_edit replaces text in such a file and writes the same encoding back. Edit
 * refuses a file that is not UTF-8; text_edit is the fallback for it.
 */
import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'fs';
import { resolve } from 'path';
import { z } from 'zod';
import { atomicReplaceUserFileSync } from '../lib/atomic-write.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { decodeTextFile, dominantNewline, encodeTextFile } from './encoding/detect.js';
import { resolvePatchTarget } from './patch/paths.js';
import { assertDirectorySnapshotUnchanged, snapshotParentDirectory } from './patch/project-files.js';
import { capToolText, resolveToolFile } from './tool-output.js';
const TEXT_READ_MAX_LINES = 2000;
const TEXT_READ_MAX_BYTES = 100_000;
// The whole file is decoded in memory, and the server process shares it with the other tools: larger files are refused
// before they are read.
const TEXT_FILE_MAX_BYTES = 16 * 1024 * 1024;
const fail = (text) => ({ content: [{ type: 'text', text: `Error: ${text}` }], isError: true });
const textReadSchema = {
    path: z.string().describe('File to read, absolute or relative to the project'),
    offset: z.number().int().min(1).optional().describe('First line to show, 1-based (default 1)'),
    limit: z
        .number()
        .int()
        .min(1)
        .max(TEXT_READ_MAX_LINES)
        .optional()
        .describe('Number of lines to show, at most 2000 (default 2000)'),
    encoding: z.string().optional().describe('Encoding name, for example Shift_JIS or windows-1251; skips detection'),
};
const textReadArgs = z.object(textReadSchema);
export const textReadTool = {
    name: 'text_read',
    description: 'Read a text file in any encoding. Detects the encoding (byte order mark, then valid UTF-8, then a guess that needs confidence 0.6 or more), shows a header line (encoding, eol, bom, confidence), then numbered lines like Read. Pass encoding to skip detection. Use text_edit to change the file without changing its encoding.',
    annotations: { readOnlyHint: true },
    schema: textReadSchema,
    handler: async (args) => {
        const parsed = textReadArgs.safeParse(args ?? {});
        if (!parsed.success)
            return fail(`invalid arguments: ${parsed.error.message}`);
        const { path, offset = 1, limit = TEXT_READ_MAX_LINES, encoding } = parsed.data;
        try {
            const real = resolveToolFile(resolve(realpathSync(validateWorkingDirectory()), path), { insideProject: false });
            const info = statSync(real);
            if (!info.isFile())
                return fail(`not a regular file: ${path}`);
            if (info.size > TEXT_FILE_MAX_BYTES)
                return fail(`file is larger than 16 MiB; text_read reads at most 16 MiB: ${path}`);
            const file = decodeTextFile(readFileSync(real), encoding);
            const lines = file.text === '' ? [] : file.text.replace(/\r?\n$/, '').split(/\r?\n/);
            if (offset > lines.length && offset > 1)
                return fail(`offset ${offset} is past the last line (${lines.length}).`);
            const shown = lines.slice(offset - 1, offset - 1 + limit);
            // Lines are dropped from the end until the header and the lines fit, so the header's range is the range shown and
            // the next offset is the line after it. A single line over the cap is left to capToolText.
            const header = (count) => {
                const range = count > 0 ? `${offset}-${offset + count - 1}` : '0';
                return (`encoding=${file.encoding} eol=${file.eol} bom=${file.bom.length > 0 ? 'yes' : 'no'} ` +
                    `confidence=${file.confidence.toFixed(2)} lines=${range} of ${lines.length}`);
            };
            const numbered = shown.map((line, i) => `${offset + i}\t${line}`);
            // The text of the first `count` lines is the header and those lines, each joined by one line break. The bytes are
            // summed as the lines are added, so the largest count that fits is found in one pass, and the text is built once.
            let count = Math.min(1, shown.length);
            let linesBytes = 0;
            for (let next = 1; next <= shown.length; next++) {
                linesBytes += Buffer.byteLength(numbered[next - 1]) + 1;
                if (Buffer.byteLength(header(next)) + linesBytes > TEXT_READ_MAX_BYTES)
                    break;
                count = next;
            }
            const text = [header(count), ...numbered.slice(0, count)].join('\n');
            return { content: [{ type: 'text', text: capToolText(text, TEXT_READ_MAX_BYTES) }] };
        }
        catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
        }
    },
};
const textEditSchema = {
    path: z.string().describe('File to edit, inside the project'),
    old_string: z.string().min(1).describe("Text to replace; line ends match the file's line ends"),
    new_string: z.string().describe('Replacement text'),
    replace_all: z.boolean().optional().describe('Replace every match instead of requiring one (default false)'),
    encoding: z.string().optional().describe('Encoding name; skips detection'),
};
const textEditArgs = z.object(textEditSchema);
export const textEditTool = {
    name: 'text_edit',
    description: 'Use when Edit refuses with File is not valid UTF-8. Replaces old_string with new_string in a file of any text encoding and keeps its encoding, byte order mark, line ends and file mode. old_string must match once unless replace_all is true. Refuses when new_string has a character the encoding cannot hold, when the file does not decode and encode back to the same bytes, or when its encoding was only guessed: pass encoding then.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    schema: textEditSchema,
    handler: async (args) => {
        const parsed = textEditArgs.safeParse(args ?? {});
        if (!parsed.success)
            return fail(`invalid arguments: ${parsed.error.message}`);
        const { path, old_string, new_string, replace_all = false, encoding } = parsed.data;
        try {
            // The same boundary as apply_patch: inside the project root, not inside .git, links resolved.
            const real = resolvePatchTarget(path, true).path;
            const parent = snapshotParentDirectory(real);
            const info = statSync(real);
            if (!info.isFile())
                return fail(`not a regular file: ${path}`);
            if (info.size > TEXT_FILE_MAX_BYTES)
                return fail(`file is larger than 16 MiB; text_edit edits at most 16 MiB: ${path}`);
            // Read through a descriptor: the identity and mtime taken here are what the write checks the file against.
            const fd = openSync(real, 'r');
            let bytes;
            let snapshot;
            try {
                const stats = fstatSync(fd, { bigint: true });
                snapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
                bytes = readFileSync(fd);
            }
            finally {
                closeSync(fd);
            }
            const file = decodeTextFile(bytes, encoding);
            // A guessed encoding can decode and round trip and still be wrong for the text that is not ASCII. Writing with it would
            // store the new text in that encoding, so the name has to be given: text_read shows the guess for the file.
            if (file.guessed) {
                return fail(`${path} has no byte order mark and is not valid UTF-8; its encoding was guessed as ${file.encoding} (confidence ${file.confidence.toFixed(2)}). Nothing was written. Check the text with text_read, then pass encoding: ${file.encoding} to text_edit.`);
            }
            // A file with both line ends has no one style for new lines: a match across lines would fail on the minority style or
            // write its new lines in the dominant one. Single-line edits match in any style, so only multi-line text is refused.
            if (file.eol === 'mixed' && (old_string.includes('\n') || new_string.includes('\n'))) {
                return fail(`${path} has mixed line ends (eol=mixed): old_string and new_string must each be one line. Nothing was written; edit one line at a time.`);
            }
            // old_string and new_string take the newline the file uses most, so an LF argument matches CRLF lines.
            const newline = dominantNewline(file.text);
            const oldText = old_string.replace(/\r?\n/g, newline);
            const newText = new_string.replace(/\r?\n/g, newline);
            if (oldText === newText)
                return fail('old_string and new_string are the same.');
            const count = file.text.split(oldText).length - 1;
            if (count === 0)
                return fail('old_string was not found in the file.');
            if (count > 1 && !replace_all) {
                return fail(`Found ${count} matches of old_string; give a longer old_string or set replace_all.`);
            }
            const firstAt = file.text.indexOf(oldText);
            const firstLine = file.text.slice(0, firstAt).split('\n').length;
            const updated = replace_all
                ? file.text.split(oldText).join(newText)
                : file.text.slice(0, firstAt) + newText + file.text.slice(firstAt + oldText.length);
            // Refuses a new_string the encoding cannot hold before anything is written.
            const out = encodeTextFile(file, updated);
            const parentChanged = () => new Error(`parent directory changed after text_edit read the file: ${path}`);
            assertDirectorySnapshotUnchanged(real, parent, parentChanged);
            const { fallback } = atomicReplaceUserFileSync(real, out, snapshot, {
                beforeTargetRecheck: () => assertDirectorySnapshotUnchanged(real, parent, parentChanged),
            });
            const replaced = replace_all ? count : 1;
            const note = fallback ? ' The rename was refused, so the file was written in place.' : '';
            return {
                content: [
                    {
                        type: 'text',
                        text: `Replaced ${replaced} occurrence(s) in ${path}, first at line ${firstLine}. encoding=${file.encoding} eol=${file.eol} bom=${file.bom.length > 0 ? 'yes' : 'no'}.${note}`,
                    },
                ],
            };
        }
        catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
        }
    },
};
export const encodingTools = [textReadTool, textEditTool];
