/**
 * MCP tool `codegraph`: questions about the project's code graph, answered by the local CodeGraph CLI
 * (https://github.com/colbymchenry/codegraph). Read-only: the tool runs the query commands of the CLI, never indexes and
 * never edits files. Opt-in group `codegraph` (OMC_ENABLE_TOOLS). Ported from gajae-code docs/codegraph-custom-tool.md (MIT).
 */
import { spawn, spawnSync } from 'child_process';
import { statSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import { z } from 'zod';
import { getGitTopLevel, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { capToolText, frameUntrusted } from './tool-output.js';
const CODEGRAPH_TIMEOUT_MS = 60_000;
const OUTPUT_MAX_BYTES = 24 * 1024;
// The CLI output is read whole, so a larger answer is an error rather than memory the server keeps.
const CLI_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
const SEARCH_LIMIT_DEFAULT = 10;
const CALLERS_LIMIT_DEFAULT = 20;
const INSTALL_ADVICE = 'The codegraph CLI is not installed. Install it with: npm i -g @colbymchenry/codegraph, then run codegraph init in the project.' +
    (process.platform === 'win32'
        ? ' On Windows the CLI must be a native codegraph.exe: an npm .cmd shim cannot be started without a shell.'
        : '');
const INIT_ADVICE = 'CodeGraph is not initialized for this project. Run `codegraph init` in the project root.';
const OPERATIONS = ['explore', 'search', 'callers', 'callees', 'impact', 'status'];
const codegraphSchema = {
    op: z
        .enum(OPERATIONS)
        .describe('explore: context for a question; search: symbol search; callers, callees, impact: need target; status: index health'),
    target: z
        .string()
        .optional()
        .describe('Question (explore), query (search) or symbol (callers, callees, impact). Unused by status.'),
    limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('results, 1 to 100 (search default 10; callers, callees 20)'),
    maxFiles: z.number().int().min(1).max(100).optional().describe('explore: source files, 1 to 100'),
};
const inputSchema = z.object(codegraphSchema);
/** Children of running queries, so the MCP shutdown can kill them instead of orphaning them. */
const activeChildren = new Set();
let lifecycleHooksRegistered = false;
const HANDLED_SIGNALS = ['SIGINT', 'SIGTERM'];
const signalHandlers = {
    SIGINT: () => onSignal('SIGINT'),
    SIGTERM: () => onSignal('SIGTERM'),
};
/**
 * Kills the child and its descendants. On POSIX the CLI runs in its own process group (detached), so the group is
 * killed: a launcher that spawns the CLI instead of replacing itself with it must not leave the CLI behind.
 */
function killChildTree(child, platform = process.platform) {
    const pid = child.pid;
    if (pid === undefined)
        return;
    if (platform === 'win32') {
        // Windows has no process groups: taskkill ends the tree. It finishes before tracking is cleared, so a host
        // exiting right after cleanup cannot drop a still-running kill helper.
        let failed = false;
        try {
            const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 2_000 });
            // spawnSync reports a missing taskkill, timeout or nonzero exit in the result instead of throwing.
            failed = Boolean(result.error) || result.status !== 0;
        }
        catch {
            failed = true;
        }
        if (failed) {
            try {
                child.kill('SIGKILL');
            }
            catch {
                // Best effort when the child is already gone.
            }
        }
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    }
    catch {
        // The group may already be gone; kill the direct child anyway.
        try {
            child.kill('SIGKILL');
        }
        catch {
            // Best effort while the process is exiting.
        }
    }
}
function killActiveChildrenSync() {
    for (const child of activeChildren)
        killChildTree(child, process.platform);
    activeChildren.clear();
}
function unregisterLifecycleHooks() {
    if (!lifecycleHooksRegistered)
        return;
    lifecycleHooksRegistered = false;
    process.off('exit', onProcessExit);
    for (const signal of HANDLED_SIGNALS)
        process.off(signal, signalHandlers[signal]);
}
function registerLifecycleHooks() {
    if (lifecycleHooksRegistered)
        return;
    lifecycleHooksRegistered = true;
    process.on('exit', onProcessExit);
    // Prepend so a once-only host handler has not removed itself before listenerCount is checked.
    for (const signal of HANDLED_SIGNALS)
        process.prependListener(signal, signalHandlers[signal]);
}
function onProcessExit() {
    // process.exit() in an in-process SDK host drops the deadline timer with the host; kill the detached group synchronously.
    killActiveChildrenSync();
    lifecycleHooksRegistered = false;
}
function onSignal(signal) {
    // Adding a signal listener replaces Node's default termination; keep it when no host handler exists.
    const soleHandler = process.listenerCount(signal) <= 1;
    killActiveChildrenSync();
    unregisterLifecycleHooks();
    if (soleHandler) {
        try {
            process.kill(process.pid, signal);
        }
        catch {
            process.exit(signal === 'SIGINT' ? 130 : 143);
        }
    }
}
function trackChild(child) {
    activeChildren.add(child);
    registerLifecycleHooks();
}
function untrackChild(child) {
    activeChildren.delete(child);
    if (activeChildren.size === 0)
        unregisterLifecycleHooks();
}
/** Kills the children of running queries; the standalone MCP server calls this on shutdown. */
export function killActiveCodegraphChildren(platform = process.platform) {
    for (const child of activeChildren)
        killChildTree(child, platform);
    activeChildren.clear();
    unregisterLifecycleHooks();
}
/** The CLI executable: OMC_CODEGRAPH_BIN when it is set (an absolute path to a file), otherwise `codegraph` from PATH. */
export function codegraphExecutable() {
    const configured = process.env.OMC_CODEGRAPH_BIN?.trim();
    if (!configured)
        return 'codegraph';
    if (!isAbsolute(configured) || !statSync(configured, { throwIfNoEntry: false })?.isFile()) {
        throw new Error('OMC_CODEGRAPH_BIN must be the absolute path of an existing codegraph executable file.');
    }
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(configured)) {
        throw new Error('OMC_CODEGRAPH_BIN must be a native codegraph.exe: a .cmd or .bat shim cannot be started without a shell.');
    }
    return configured;
}
/**
 * Runs the CLI without a shell and resolves with its exit code and output. Rejects when it cannot be started (for
 * example ENOENT), when the hard deadline `timeoutMs` passes (the CLI is killed with SIGKILL), or when its output is too
 * large.
 */
export function runCodegraphCli(file, args, cwd, timeoutMs = CODEGRAPH_TIMEOUT_MS) {
    // Bare `codegraph` (and taskkill) lookups on Windows must not search the project directory first.
    hardenWindowsExeSearch();
    return new Promise((resolve, reject) => {
        let settled = false;
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        // A process group of its own (POSIX), so the deadline settles even when the CLI is a launcher with descendants.
        const child = spawn(file, args, {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            detached: process.platform !== 'win32',
        });
        const settle = (finish) => {
            if (settled)
                return;
            settled = true;
            untrackChild(child);
            clearTimeout(deadline);
            finish();
        };
        const outputTooLarge = () => settle(() => {
            killChildTree(child);
            child.stdout?.destroy();
            child.stderr?.destroy();
            reject(new Error('codegraph output is too large.'));
        });
        child.stdout?.on('data', (chunk) => {
            if (settled)
                return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > CLI_STDOUT_MAX_BYTES)
                outputTooLarge();
            else
                stdoutChunks.push(chunk);
        });
        child.stderr?.on('data', (chunk) => {
            if (settled)
                return;
            stderrBytes += chunk.length;
            if (stderrBytes > CLI_STDOUT_MAX_BYTES)
                outputTooLarge();
            else
                stderrChunks.push(chunk);
        });
        // A spawn failure (ENOENT, EACCES) has no exit code; reject it so the handler's install advice still applies.
        child.on('error', (error) => settle(() => reject(error)));
        child.on('close', (code, signal) => {
            // A launcher can exit while its descendants still run: clean the group before dropping the tracking and deadline.
            killChildTree(child);
            settle(() => {
                const stdout = Buffer.concat(stdoutChunks).toString('utf8');
                const stderr = Buffer.concat(stderrChunks).toString('utf8');
                // A signal termination carries its diagnostics in the error message, so it is routed through the same bounded,
                // untrusted diagnostic path as a nonzero exit (a crash must not escape the frame or the output cap).
                if (signal) {
                    const signalNote = `codegraph was terminated by signal ${signal}.`;
                    // The signal note comes first, so the cap cannot cut it away from the diagnostics.
                    resolve({ code: 1, stdout, stderr: [signalNote, stderr.trim()].filter(Boolean).join('\n') });
                    return;
                }
                resolve({ code: code ?? 1, stdout, stderr });
            });
        });
        trackChild(child);
        // The deadline is enforced here: SIGKILL cannot be ignored, and the promise settles on time even when a launcher
        // keeps running.
        const deadline = setTimeout(() => {
            settle(() => {
                killChildTree(child);
                child.stdout?.destroy();
                child.stderr?.destroy();
                reject(new Error(`codegraph timed out after ${Math.round(timeoutMs / 1000)} s.`));
            });
        }, timeoutMs);
    });
}
/** The CLI arguments of each operation. The target is one argument; no shell reads it. */
function buildArgs(op, target, input, cwd) {
    if (op === 'status')
        return ['status', cwd, '--json'];
    if (op === 'search') {
        return ['query', target, '--json', '--limit', String(input.limit ?? SEARCH_LIMIT_DEFAULT), '--path', cwd];
    }
    if (op === 'explore') {
        const args = ['explore', target, '--path', cwd];
        if (input.maxFiles !== undefined)
            args.push('--max-files', String(input.maxFiles));
        return args;
    }
    const args = [op, target, '--json'];
    if ((op === 'callers' || op === 'callees') && input.limit !== undefined)
        args.push('--limit', String(input.limit));
    return [...args, '--path', cwd];
}
function refLine(ref) {
    const file = ref.filePath ?? ref.file;
    const line = ref.startLine ?? ref.line;
    return `  - ${String(ref.name)} (${String(ref.kind)}), ${String(file)}:${String(line)}`;
}
function listOf(data, key) {
    const list = data[key];
    if (!Array.isArray(list))
        throw new Error(`codegraph output has no list "${key}".`);
    return list;
}
/**
 * The warning for the files the CLI lists under changedOnDisk: they changed after the last index, so their lines may be off
 * and new callers may be missing. Empty when the answer lists none.
 */
function staleNote(data) {
    const changed = data.changedOnDisk;
    if (!Array.isArray(changed) || changed.length === 0)
        return '';
    const files = changed.map((entry) => {
        if (typeof entry === 'string')
            return entry;
        const ref = entry;
        return String(ref?.filePath ?? ref?.file ?? JSON.stringify(entry));
    });
    return `These files changed after the last index, so lines may be off and new callers may be missing: ${files.join(', ')}. Run codegraph sync before trusting these lines.`;
}
/** Renders the CLI output of one operation as the text the model reads. Throws when the output does not have its shape. */
function render(op, target, stdout, limit) {
    if (op === 'explore')
        return stdout.trim() || `No exploration results for "${target}".`;
    let parsed;
    try {
        parsed = JSON.parse(stdout);
    }
    catch {
        // The CLI prints plain text for some answers, for example a symbol it does not know. That text is the answer.
        const text = stdout.trim();
        if (text === '')
            throw new Error(`codegraph ${op} returned no output.`);
        return text;
    }
    if (op === 'search') {
        if (!Array.isArray(parsed))
            throw new Error('codegraph search returned no list of symbols.');
        const hits = parsed;
        if (hits.length === 0)
            return `No symbols matched "${target}".`;
        return [
            `${hits.length} symbol(s) matching "${target}":`,
            ...hits.map(({ node }) => {
                const exported = node.isExported ? ' [exported]' : '';
                const signature = node.signature ? ` ${String(node.signature)}` : '';
                return `  - ${String(node.name)} (${String(node.kind)})${signature}${exported}, ${String(node.filePath ?? node.file)}:${String(node.startLine ?? node.line)}`;
            }),
        ].join('\n');
    }
    if (typeof parsed !== 'object' || parsed === null)
        throw new Error(`codegraph ${op} returned no object.`);
    const data = parsed;
    if (op === 'callers' || op === 'callees') {
        const symbol = String(data.symbol ?? target);
        const list = listOf(data, op);
        const stale = staleNote(data);
        if (list.length === 0) {
            const none = op === 'callers' ? `No callers found for "${symbol}".` : `"${symbol}" has no recorded callees.`;
            return [none, stale].filter(Boolean).join('\n');
        }
        const heading = op === 'callers' ? 'caller(s) of' : 'callee(s) of';
        // The CLI reports the full count and whether its limit cut the list; the count must not hide the cut.
        const total = typeof data.total === 'number' ? data.total : list.length;
        const partial = data.truncated === true || total > list.length;
        const count = partial ? `${list.length} of ${total}` : String(list.length);
        // A larger limit helps only below the maximum of 100; at 100 the list can only be narrowed.
        let note = '';
        if (partial) {
            note =
                (limit ?? CALLERS_LIMIT_DEFAULT) < 100
                    ? ' The list is cut at the limit; pass a larger limit (max 100) to see more.'
                    : ' The list is cut at the maximum limit (100); narrow the target or use impact.';
        }
        return [`${count} ${heading} "${symbol}":${note}`, stale, ...list.map(refLine)].filter(Boolean).join('\n');
    }
    if (op === 'impact') {
        const cut = data.truncated === true ? ' The result is truncated at the CLI safety budget, so these counts are partial.' : '';
        const header = `Impact of changing "${String(data.symbol ?? target)}" (depth ${String(data.depth)}): ${String(data.nodeCount)} node(s), ${String(data.edgeCount)} edge(s) affected.${cut}`;
        const affected = Array.isArray(data.affected) ? data.affected : [];
        const top = [header, staleNote(data)].filter(Boolean);
        return affected.length === 0 ? top.join('\n') : [...top, 'Affected:', ...affected.map(refLine)].join('\n');
    }
    // status
    if (!data.initialized)
        return `CodeGraph is not initialized for ${String(data.projectPath)}. Run \`codegraph init\`.`;
    const lines = [
        `CodeGraph index for ${String(data.projectPath)}:`,
        `  files: ${String(data.fileCount)}, nodes: ${String(data.nodeCount)}, edges: ${String(data.edgeCount)}`,
    ];
    if (Array.isArray(data.languages) && data.languages.length > 0)
        lines.push(`  languages: ${data.languages.join(', ')}`);
    const pending = data.pendingChanges;
    if (pending && (pending.added || pending.modified || pending.removed)) {
        lines.push(`  pending sync: +${pending.added} ~${pending.modified} -${pending.removed}`);
    }
    return lines.join('\n');
}
/**
 * The text of a CLI answer, capped to OUTPUT_MAX_BYTES with the frame included, and framed as untrusted data: the answer
 * is built from file contents and symbol names that anyone may have written.
 */
function framed(text, op) {
    const meta = { tool: 'codegraph', source: op };
    const overhead = Buffer.byteLength(frameUntrusted('', meta));
    return frameUntrusted(capToolText(text, OUTPUT_MAX_BYTES - overhead), meta);
}
function fail(text) {
    return { content: [{ type: 'text', text }], isError: true };
}
function sessionProjectRoot(projectRoot) {
    const resolved = resolve(projectRoot);
    if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`workingDirectory '${projectRoot}' does not exist or is not accessible.`);
    }
    return getGitTopLevel(resolved) ?? resolved;
}
function createCodegraphHandler(boundProjectRoot) {
    return async (args) => {
        // sessionProjectRoot() runs git, so harden Windows executable lookup before it as well as before spawning.
        hardenWindowsExeSearch();
        const parsed = inputSchema.safeParse(args ?? {});
        if (!parsed.success) {
            return fail(`Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
        }
        const input = parsed.data;
        const op = input.op;
        const target = input.target?.trim() ?? '';
        if (op !== 'status' && target === '')
            return fail(`${op} needs a non-empty target.`);
        if (target.startsWith('-'))
            return fail('target cannot start with "-".');
        try {
            const executable = codegraphExecutable();
            const cwd = boundProjectRoot === undefined ? validateWorkingDirectory() : sessionProjectRoot(boundProjectRoot);
            const run = await runCodegraphCli(executable, buildArgs(op, target, input, cwd), cwd);
            if (run.code !== 0) {
                const stderr = run.stderr.toLowerCase();
                if (stderr.includes('not initialized') || stderr.includes('no index')) {
                    return fail(INIT_ADVICE);
                }
                const diagnostic = run.stderr.trim() || 'no diagnostic output';
                // The prefix goes inside the frame, so the whole error stays under the output cap.
                return fail(framed(`codegraph ${op} exited with code ${run.code}.\n${diagnostic}`, op));
            }
            return { content: [{ type: 'text', text: framed(render(op, target, run.stdout, input.limit), op) }] };
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return fail(INSTALL_ADVICE);
            return fail(error instanceof Error ? error.message : String(error));
        }
    };
}
export const codegraphTool = {
    name: 'codegraph',
    description: 'Project code graph via the local CodeGraph CLI: explore context for a question, search symbols, callers, callees, impact of a symbol, index status. Read-only; needs codegraph init.',
    annotations: { readOnlyHint: true },
    schema: codegraphSchema,
    handler: createCodegraphHandler(),
};
/** The same tool with its project root bound to an SDK session's working directory. */
export function bindCodegraphTool(projectRoot) {
    return { ...codegraphTool, handler: createCodegraphHandler(projectRoot) };
}
