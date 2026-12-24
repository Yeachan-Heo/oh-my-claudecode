/**
 * The binary analysis tools (OMC_ENABLE_TOOLS=binary): binary_open analyzes a file with Ghidra and makes it the current binary.
 * Every text they return comes from the binary, so it is framed as untrusted data and capped to BINARY_OUTPUT_MAX bytes.
 */
import { existsSync, statSync } from 'fs';
import { z } from 'zod';
import { ensureDirSync } from '../../lib/atomic-write.js';
import { capToolText, frameUntrusted, resolveToolFile } from '../tool-output.js';
import { GhidraWorker } from './worker.js';
import { currentProject, projectOf, removeProjectFiles, setCurrentProject } from './project.js';
/** The bytes of one tool answer, the untrusted frame included. */
export const BINARY_OUTPUT_MAX = 8000;
/** Analysis of a large binary can take minutes. */
const OPEN_TIMEOUT_MS = 600_000;
const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
const errorText = (error) => (error instanceof Error ? error.message : String(error)).slice(0, 500);
/** Text that comes from the binary: framed as untrusted data, and cut so the whole frame fits BINARY_OUTPUT_MAX. */
function binaryText(text, tool) {
    const meta = { tool, source: 'ghidra' };
    const overhead = Buffer.byteLength(frameUntrusted('', meta));
    return frameUntrusted(capToolText(text, BINARY_OUTPUT_MAX - overhead), meta);
}
/** The worker fields that name a project: the binary, its project location and its project name. */
const projectFields = (project) => ({
    binary: project.binary,
    projectLocation: project.projectLocation,
    projectName: project.projectName,
});
/** The address or the name of a target: a Ghidra address (00101000, ram:00101000) or a symbol name, at most 256 characters. */
const TARGET = /^[\w.$@?:-]{1,256}$/;
const NO_BINARY = 'No binary is open: run binary_open first.';
function targetError(input) {
    if (input.addr !== undefined && !TARGET.test(input.addr))
        return 'addr: a Ghidra address of at most 256 characters.';
    if (input.name !== undefined && !TARGET.test(input.name))
        return 'name: a function name of at most 256 characters.';
    return undefined;
}
/** The longest a query of the Ghidra worker may run. */
const QUERY_TIMEOUT_MS = 120_000;
/** A script may run longer than a query. */
const SCRIPT_TIMEOUT_MS = 120_000;
const SCRIPT_MAX = 20_000;
const COMMENT_MAX = 512;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** The return types binary_edit accepts: the names the worker maps to Ghidra built-in types (scripts/binary/ghidra_worker.py). */
const RETURN_TYPES = ['void', 'char', 'uchar', 'byte', 'short', 'ushort', 'int', 'uint', 'long', 'ulong'];
export function createBinaryTools(worker) {
    const binaryOpen = {
        name: 'binary_open',
        description: 'Analyze a binary with Ghidra and make it the current binary.',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        schema: {
            path: z.string().min(1).max(4096).describe('Binary file'),
        },
        handler: async (args) => {
            const { path } = args;
            try {
                const binary = resolveToolFile(path, { insideProject: false });
                if (!existsSync(binary) || !statSync(binary).isFile())
                    return fail(`Binary not found: ${path}`);
                const project = await projectOf(binary);
                // The worker writes the project files into the location, so the directory exists before the request.
                ensureDirSync(project.projectLocation);
                const previous = await currentProject();
                const value = (await worker.request('open', projectFields(project), OPEN_TIMEOUT_MS));
                await setCurrentProject(project);
                // The binary was rebuilt at its path: the project of the old content is no longer used.
                if (previous && previous.binary === project.binary && previous.id !== project.id)
                    removeProjectFiles(previous);
                return ok(binaryText(`Opened ${value.program}: ${value.functions} functions (project ${project.id}).`, 'binary_open'));
            }
            catch (error) {
                return fail(errorText(error));
            }
        },
    };
    const binaryList = {
        name: 'binary_list',
        description: 'List functions, strings, imports or xrefs of the current binary.',
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        schema: {
            kind: z.enum(['functions', 'strings', 'imports', 'xrefs']),
            addr: z.string().max(256).optional(),
            name: z.string().max(256).optional(),
        },
        handler: async (args) => {
            const input = args;
            try {
                const invalid = targetError(input);
                if (invalid)
                    return fail(invalid);
                const project = await currentProject();
                if (!project)
                    return fail(NO_BINARY);
                const rows = (await worker.request('list', { ...projectFields(project), kind: input.kind, addr: input.addr, name: input.name }, QUERY_TIMEOUT_MS));
                return ok(binaryText(rows.length > 0 ? rows.join('\n') : '(none)', 'binary_list'));
            }
            catch (error) {
                return fail(errorText(error));
            }
        },
    };
    const binaryGet = {
        name: 'binary_get',
        description: 'Show the decompiled code or the disassembly of a function.',
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        schema: {
            addr: z.string().max(256).optional(),
            name: z.string().max(256).optional(),
            view: z.enum(['decompile', 'disasm']).optional(),
        },
        handler: async (args) => {
            const input = args;
            try {
                const invalid = targetError(input);
                if (invalid)
                    return fail(invalid);
                if ((input.addr === undefined) === (input.name === undefined))
                    return fail('Give exactly one of addr or name.');
                const project = await currentProject();
                if (!project)
                    return fail(NO_BINARY);
                const value = await worker.request('get', { ...projectFields(project), addr: input.addr, name: input.name, view: input.view ?? 'decompile' }, QUERY_TIMEOUT_MS);
                const text = Array.isArray(value) ? value.join('\n') : String(value);
                return ok(binaryText(text, 'binary_get'));
            }
            catch (error) {
                return fail(errorText(error));
            }
        },
    };
    const binaryEdit = {
        name: 'binary_edit',
        description: 'Rename a function, comment an address, or retype a function return type.',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        schema: {
            addr: z.string().max(256).optional(),
            name: z.string().max(256).optional(),
            rename: z.string().max(128).optional(),
            comment: z.string().max(COMMENT_MAX).optional(),
            retype: z.enum(RETURN_TYPES).optional(),
        },
        handler: async (args) => {
            const input = args;
            try {
                const invalid = targetError(input);
                if (invalid)
                    return fail(invalid);
                const actions = ['rename', 'comment', 'retype'].filter((key) => input[key] !== undefined);
                if (actions.length !== 1)
                    return fail('Give exactly one of rename, comment or retype.');
                if ((input.addr === undefined) === (input.name === undefined))
                    return fail('Give exactly one of addr or name.');
                const action = actions[0];
                const value = input[action];
                if (action === 'rename' && !IDENTIFIER.test(value))
                    return fail('rename: a name of letters, digits and _, starting with a letter or _.');
                if (action === 'comment' && input.addr === undefined)
                    return fail('comment needs addr.');
                if (action === 'comment' && value.length > COMMENT_MAX)
                    return fail(`comment: at most ${COMMENT_MAX} characters.`);
                if (action === 'retype' && !RETURN_TYPES.includes(value))
                    return fail(`retype: one of ${RETURN_TYPES.join(', ')}.`);
                const project = await currentProject();
                if (!project)
                    return fail(NO_BINARY);
                await worker.request('edit', { ...projectFields(project), addr: input.addr, name: input.name, action, value }, QUERY_TIMEOUT_MS);
                return ok(`Edited ${input.addr ?? input.name}: ${action}.`);
            }
            catch (error) {
                return fail(errorText(error));
            }
        },
    };
    const binaryScript = {
        name: 'binary_script',
        description: 'Run Python on the current binary in the Ghidra worker. Can change the project.',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        schema: {
            code: z.string().min(1).max(SCRIPT_MAX),
        },
        handler: async (args) => {
            const { code } = args;
            try {
                if (code.length > SCRIPT_MAX)
                    return fail(`code: at most ${SCRIPT_MAX} characters.`);
                const project = await currentProject();
                if (!project)
                    return fail(NO_BINARY);
                const value = (await worker.request('script', { ...projectFields(project), code }, SCRIPT_TIMEOUT_MS));
                return ok(binaryText(value !== '' ? value : '(no output)', 'binary_script'));
            }
            catch (error) {
                return fail(errorText(error));
            }
        },
    };
    return [binaryOpen, binaryList, binaryGet, binaryEdit, binaryScript];
}
/** The binary tools on the default worker: the Ghidra install from GHIDRA_INSTALL_DIR, the worker script of this package. */
export const binaryTools = createBinaryTools(new GhidraWorker());
