/**
 * Plans a parsed patch in memory. Every file the patch touches is read and changed here, in order, so a patch that
 * fails on any hunk or operation has written nothing. The plan is the list of files whose bytes change.
 */
import { closeSync, fstatSync, readFileSync } from 'fs';
import { openRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { dominantNewline } from '../encoding/detect.js';
import { applyHunks } from './match.js';
import { PatchError } from './parser.js';
import { snapshotAbsentProjectFile, snapshotParentDirectory } from './project-files.js';
const BOM = '\uFEFF';
/** Plans the operations in order. Throws PatchError when an operation cannot apply. */
export function planPatch(ops, resolve) {
    const files = new Map();
    const stateOf = (target, file) => {
        let state = files.get(target.path);
        if (state === undefined) {
            // The descriptor is opened non-blocking and must be a regular file; its identity is taken before the bytes are
            // read, so a change between the two makes the later write refuse and a FIFO or device never blocks the planner.
            const { planned, before, mode } = readTarget(target.path, file);
            state = { before, current: before === null ? null : decodeText(before, file), mode, originalMode: mode, planned };
            files.set(target.path, state);
        }
        return state;
    };
    for (const op of ops) {
        if (op.kind === 'add') {
            const state = stateOf(resolve(op.path, false), op.path);
            if (state.current !== null)
                throw new PatchError(`Add File: ${op.path} already exists`);
            state.current = op.lines.length === 0 ? '' : `${op.lines.join('\n')}\n`;
        }
        else if (op.kind === 'delete') {
            const target = resolve(op.path, false);
            if (target.symlink)
                throw new PatchError(`Delete File: ${op.path} is a symbolic link; a patch does not delete the file it points to`);
            const state = stateOf(target, op.path);
            if (state.current === null)
                throw new PatchError(`Delete File: ${op.path} does not exist`);
            state.current = null;
        }
        else {
            const source = resolve(op.path, false);
            if (op.moveTo !== undefined && source.symlink) {
                throw new PatchError(`Move to: ${op.path} is a symbolic link; a patch does not move the file it points to`);
            }
            const state = stateOf(source, op.path);
            if (state.current === null)
                throw new PatchError(`Update File: ${op.path} does not exist`);
            // A byte order mark is not part of the first line: it is set aside for matching and put back in front of the result.
            const bom = state.current.startsWith(BOM) ? BOM : '';
            const { lines, keepEnd } = splitText(state.current.slice(bom.length));
            const crlf = dominantNewline(state.current) === '\r\n';
            const updated = bom + joinText(applyHunks(lines, op.hunks, op.path, crlf, keepEnd), keepEnd);
            if (op.moveTo === undefined) {
                state.current = updated;
            }
            else {
                const target = resolve(op.moveTo, false);
                if (target.path === source.path)
                    throw new PatchError(`Move to: ${op.moveTo} is the same file as ${op.path}`);
                const moved = stateOf(target, op.moveTo);
                if (moved.current !== null)
                    throw new PatchError(`Move to: ${op.moveTo} already exists`);
                moved.current = updated;
                moved.mode = state.mode;
                state.current = null;
            }
        }
    }
    const changes = [];
    for (const [path, state] of files) {
        if (state.before === null && state.current === null)
            continue;
        if (state.before !== null && state.current !== null && state.before.equals(Buffer.from(state.current, 'utf8'))) {
            continue;
        }
        const beforeMode = state.before !== null && state.originalMode !== state.mode ? state.originalMode : undefined;
        changes.push({
            path,
            before: state.before,
            after: state.current,
            mode: state.mode,
            ...(beforeMode !== undefined ? { beforeMode } : {}),
            planned: state.planned,
        });
    }
    return changes;
}
function readTarget(path, file) {
    let fd;
    try {
        fd = openRegularFile(path);
    }
    catch (error) {
        const code = error?.code;
        if (code === 'ENOENT')
            return { planned: snapshotAbsentProjectFile(path), before: null, mode: undefined };
        if (code === 'ENOTREG')
            throw new PatchError(`${file} is not a regular file`);
        throw error;
    }
    try {
        const stats = fstatSync(fd, { bigint: true });
        const planned = {
            dev: stats.dev,
            ino: stats.ino,
            mtimeMs: stats.mtimeMs,
            parent: snapshotParentDirectory(path),
        };
        return { planned, before: readFileSync(fd), mode: Number(stats.mode) & 0o7777 };
    }
    finally {
        closeSync(fd);
    }
}
/** The text of a file. A file that is not UTF-8 text is refused: a patch edits text only. */
function decodeText(bytes, file) {
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes))
        throw new PatchError(`${file} is not UTF-8 text`);
    return text;
}
/** Lines of a text, and whether the text ends with a line break (an empty text counts as ending with one). */
function splitText(text) {
    const keepEnd = text === '' || text.endsWith('\n');
    const body = text.endsWith('\n') ? text.slice(0, -1) : text;
    return { lines: text === '' ? [] : body.split('\n'), keepEnd };
}
function joinText(lines, keepEnd) {
    return lines.length === 0 ? '' : lines.join('\n') + (keepEnd ? '\n' : '');
}
