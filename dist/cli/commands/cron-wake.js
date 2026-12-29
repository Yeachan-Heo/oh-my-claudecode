/**
 * The model part of a cron job (`omc cron add --prompt-file`): one `claude -p` call per run that printed output.
 *
 * The script's output is the model's input, so it is untrusted. The model gets only the tools in WAKE_TOOLS (read-only), no
 * MCP servers, no settings and no slash commands (ISOLATED_ARGS), and the output reaches it inside an untrusted-content
 * envelope. Every call is booked in a cost ledger per job (`<name>.runs.jsonl`), and a lock per job keeps two runs apart.
 * cron.ts decides when a run happens and where its result goes; this module starts the model and keeps the books.
 */
import { spawn } from 'child_process';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { delimiter, dirname } from 'path';
import { untrustedEnvelope } from '../../../scripts/lib/context-text-sanitize.mjs';
import { providerLib } from '../../../scripts/lib/provider-lib.mjs';
import { ISOLATED_ARGS } from '../../a2a/claude-run.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
export const WAKE_TOOLS = ['Read', 'Grep', 'Glob'];
export const WAKE_DEFAULT_MAX_TURNS = 5;
const WAKE_MAX_TURNS_LIMIT = 50;
/** Time limit of one model call: the child is killed when it is reached. */
const WAKE_TIMEOUT_MS = 600_000;
const WAKE_ID = /^[0-9a-f]{16}$/;
function isBudget(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
function errorCode(error) {
    const code = error.code;
    return code ?? (error instanceof Error ? error.message : String(error));
}
/**
 * Checks a wake object as `add` wrote it or as `run` reads it from jobs.json. The tools are checked again at every run: a
 * registry edited by hand cannot grant Bash, Edit or Write.
 */
export function checkWake(value) {
    const no = (reason) => ({ ok: false, reason });
    if (typeof value !== 'object' || value === null)
        return no('wake is not an object');
    const w = value;
    if (typeof w.id !== 'string' || !WAKE_ID.test(w.id))
        return no('wake id must be 16 lowercase hex digits');
    if (typeof w.promptFile !== 'string' || w.promptFile === '')
        return no('wake prompt file is missing');
    if (typeof w.until !== 'string' || !Number.isFinite(Date.parse(w.until)))
        return no('wake until is not a date');
    if (!isBudget(w.maxUsd))
        return no('wake maxUsd must be a positive number');
    if (!isBudget(w.maxTotalUsd) || w.maxTotalUsd < w.maxUsd)
        return no('wake maxTotalUsd must be a positive number, not below maxUsd');
    const tools = w.tools;
    if (!Array.isArray(tools) || tools.length === 0 || new Set(tools).size !== tools.length
        || !tools.every((tool) => typeof tool === 'string' && WAKE_TOOLS.includes(tool))) {
        return no(`wake tools must be a non-empty list of ${WAKE_TOOLS.join(', ')}`);
    }
    if (typeof w.maxTurns !== 'number' || !Number.isInteger(w.maxTurns) || w.maxTurns < 1 || w.maxTurns > WAKE_MAX_TURNS_LIMIT) {
        return no(`wake maxTurns must be a whole number from 1 to ${WAKE_MAX_TURNS_LIMIT}`);
    }
    if (typeof w.claude !== 'string' || w.claude.trim() === '')
        return no('wake claude binary is missing');
    return {
        ok: true,
        wake: {
            id: w.id,
            promptFile: w.promptFile,
            until: w.until,
            maxUsd: w.maxUsd,
            maxTotalUsd: w.maxTotalUsd,
            tools: tools,
            maxTurns: w.maxTurns,
            claude: w.claude,
        },
    };
}
/** The claude binary that `add` stores: the same search as the provider launchers (OMC_PROVIDER_CLAUDE_BIN first). */
export function resolveWakeClaude(env = process.env) {
    return providerLib('settings.cjs').resolveClaudeBinary({}, env);
}
/** The environment of a model call: the same cleaning as the other one-shot calls, the login token of claude kept, and the node directory first on PATH. */
export function wakeEnv(env, execPath) {
    const clean = providerLib('claude-child.cjs').childEnv(env);
    const token = env.CLAUDE_CODE_OAUTH_TOKEN;
    if (token)
        clean.CLAUDE_CODE_OAUTH_TOKEN = token;
    clean.PATH = [dirname(execPath), clean.PATH].filter(Boolean).join(delimiter);
    return clean;
}
/** The arguments of one call. The order is fixed: the run tests compare it exactly. */
export function wakeArgs(wake) {
    return [
        '-p',
        '--output-format',
        'json',
        '--tools',
        wake.tools.join(','),
        '--disallowedTools',
        'mcp__*',
        '--permission-mode',
        'dontAsk',
        '--max-turns',
        String(wake.maxTurns),
        '--max-budget-usd',
        String(wake.maxUsd),
        '--no-session-persistence',
        ...ISOLATED_ARGS,
    ];
}
/** The stdin of one call: the prompt file's text, then the script output inside the untrusted-content envelope. */
export function wakeInput(prompt, output) {
    return `${prompt}\n\n${untrustedEnvelope(output, 'file-content')}\n`;
}
/** The program and arguments that start the claude of a wake job on `platform`; a Windows .cmd shim is started through node. */
export function wakeInvocation(wake, platform, env) {
    return providerLib('settings.cjs').starterCommand(wake.claude, wakeArgs(wake), { platform, env });
}
/** Usage is compared in micro-dollars: a sum of cents-sized costs drifts in floating point. */
export function overBudget(spentUsd, maxUsd, maxTotalUsd) {
    return Math.round((spentUsd + maxUsd) * 1_000_000) > Math.round(maxTotalUsd * 1_000_000);
}
function parseLedgerRow(line) {
    let value;
    try {
        value = JSON.parse(line);
    }
    catch {
        return null;
    }
    if (typeof value !== 'object' || value === null)
        return null;
    const r = value;
    if (typeof r.job !== 'string' || typeof r.run !== 'string' || typeof r.at !== 'string')
        return null;
    if (r.event === 'started' && isBudget(r.maxUsd)) {
        return { event: 'started', job: r.job, run: r.run, maxUsd: r.maxUsd, at: r.at };
    }
    if (r.event === 'done' && (r.total_cost_usd === undefined || (typeof r.total_cost_usd === 'number' && Number.isFinite(r.total_cost_usd) && r.total_cost_usd >= 0))) {
        return { event: 'done', job: r.job, run: r.run, ...(r.total_cost_usd === undefined ? {} : { total_cost_usd: r.total_cost_usd }), at: r.at };
    }
    return null;
}
/**
 * USD spent by the runs of one wake job. A run counts the cost claude reported; a run without one, or one with no `done` row
 * (its process was killed), counts the maxUsd it reserved. An unreadable row is an error: the caller must not call the model.
 */
export function wakeSpentUsd(ledger, jobId) {
    if (!existsSync(ledger))
        return { ok: true, spent: 0 };
    let text;
    try {
        text = readFileSync(ledger, 'utf8');
    }
    catch (error) {
        return { ok: false, reason: `cost ledger cannot be read: ${ledger}: ${errorCode(error)}` };
    }
    const runs = new Map();
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
        if (line.trim() === '')
            continue;
        const row = parseLedgerRow(line);
        const run = row?.event === 'done' ? runs.get(row.run) : undefined;
        const unreadable = { ok: false, reason: `cost ledger row ${index + 1} is unreadable: ${ledger}` };
        if (!row)
            return unreadable;
        if (row.event === 'started') {
            if (runs.has(row.run))
                return unreadable;
            runs.set(row.run, { job: row.job, maxUsd: row.maxUsd, done: false });
            continue;
        }
        // A done row must follow its started row, once, from the same job.
        if (!run || run.done || run.job !== row.job)
            return unreadable;
        run.done = true;
        run.cost = row.total_cost_usd;
    }
    let spent = 0;
    for (const run of runs.values()) {
        if (run.job === jobId)
            spent += run.cost ?? run.maxUsd;
    }
    return { ok: true, spent };
}
/** Books one row of the cost ledger. A row that cannot be written throws: no call may follow a `started` row that is missing. */
export function appendWakeRow(ledger, row) {
    appendFileSync(ledger, `${JSON.stringify(row)}\n`);
}
/**
 * Takes the lock of one wake job. A lock whose owner (PID and start identity) is gone is replaced; a live owner keeps it, and
 * the caller then runs nothing. Returns the release function, or null when the job is held.
 */
export function takeWakeLock(ledger) {
    // staleLockMs 0: the owner decides, not the age of the lock file.
    const handle = acquireFileLockSync(lockPathFor(ledger), { staleLockMs: 0 });
    return handle ? () => releaseFileLockSync(handle) : null;
}
function readReply(stdout, status, signal, timedOut) {
    if (timedOut)
        return { ok: false, reason: `timed out after ${WAKE_TIMEOUT_MS / 1000} s` };
    if (status !== 0)
        return { ok: false, reason: status !== null ? `exit ${status}` : `signal ${signal}` };
    let parsed;
    try {
        parsed = JSON.parse(stdout);
    }
    catch {
        return { ok: false, reason: 'printed no JSON' };
    }
    if (typeof parsed !== 'object' || parsed === null)
        return { ok: false, reason: 'printed no JSON' };
    const reply = parsed;
    const totalCostUsd = typeof reply.total_cost_usd === 'number' && Number.isFinite(reply.total_cost_usd) && reply.total_cost_usd >= 0
        ? reply.total_cost_usd
        : undefined;
    if (reply.is_error === true)
        return { ok: false, reason: 'reported an error', totalCostUsd };
    if (typeof reply.result !== 'string' || reply.result.trim() === '')
        return { ok: false, reason: 'returned no text', totalCostUsd };
    return { ok: true, text: reply.result.trim(), totalCostUsd };
}
/**
 * One model call in `cwd`, with `input` on stdin. Never rejects: a start error, a timeout and a failed run all come back as a
 * failed reply, which the caller sends as an alert.
 */
export function callWake(wake, input, cwd) {
    return new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let timer;
        let stdout = '';
        const finish = (reply) => {
            if (settled)
                return;
            settled = true;
            if (timer)
                clearTimeout(timer);
            resolve(reply);
        };
        const env = wakeEnv(process.env, process.execPath);
        let child;
        try {
            const invocation = wakeInvocation(wake, process.platform, env);
            child = spawn(invocation.file, invocation.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        }
        catch (error) {
            finish({ ok: false, reason: `cannot start claude (${errorCode(error)})` });
            return;
        }
        timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, WAKE_TIMEOUT_MS);
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => {
            stdout += chunk;
        });
        child.stdin?.on('error', () => {
            // EPIPE when claude exits before it reads its input: the exit decides the outcome.
        });
        child.on('error', (error) => finish({ ok: false, reason: `cannot start claude (${errorCode(error)})` }));
        child.on('close', (status, signal) => finish(readReply(stdout, status, signal, timedOut)));
        child.stdin?.end(input);
    });
}
