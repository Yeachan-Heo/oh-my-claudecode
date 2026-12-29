/**
 * Python REPL Tool - Main handler implementation
 *
 * Provides a persistent Python REPL environment for code execution.
 * JSON-RPC 2.0 over Unix socket with session locking and timeout escalation.
 *
 * Actions:
 * - execute: Run Python code in the persistent environment
 * - interrupt: Stop running code; the session state is kept, signals only escalate
 * - reset: Clear the execution namespace
 * - get_state: Get memory usage and variable list
 *
 * @module python-repl/tool
 */
import { z } from 'zod';
import { validatePathSegment } from './paths.js';
import { SessionLock, LockTimeoutError } from './session-lock.js';
import { sendSocketRequest, SocketConnectionError, SocketTimeoutError, JsonRpcError } from './socket-client.js';
import { ensureBridge, findLiveBridge, killBridgeWithEscalation, spawnBridgeServer, } from './bridge-manager.js';
import { PYTHON_REPL_SANDBOX_BOUNDARY } from './sandbox.js';
import { TOOL_CATEGORIES } from '../../constants/index.js';
import { appendCell, executionCell, readRun, researchRunDir, timeoutCell, writeRun, } from '../../lib/research-notebook.js';
import { isToolGroupEnabled } from '../../../scripts/lib/tool-groups.mjs';
// =============================================================================
// CONSTANTS
// =============================================================================
const DEFAULT_EXECUTION_TIMEOUT_MS = 300000; // 5 minutes
const DEFAULT_QUEUE_TIMEOUT_MS = 30000; // 30 seconds
// Largest execution timeout whose socket wait (plus the 10 s response allowance)
// still fits Node's 32-bit setTimeout limit; larger values fire at once.
const MAX_EXECUTION_TIMEOUT_MS = 2147483647 - 10000;
// JSON-RPC error codes
const _ERROR_INVALID_ACTION = -32600;
const _ERROR_QUEUE_TIMEOUT = -32004;
const _ERROR_BRIDGE_FAILED = -32005;
// =============================================================================
// ZOD SCHEMA
// =============================================================================
/**
 * Input schema for the Python REPL tool.
 * Validates and types all input parameters.
 */
export const pythonReplSchema = z.object({
    action: z
        .enum(['execute', 'interrupt', 'reset', 'get_state'])
        .describe('Action to perform: ' +
        'execute (run Python code), ' +
        'interrupt (stop running code), ' +
        'reset (clear namespace), ' +
        'get_state (memory and variables)'),
    researchSessionID: z
        .string()
        .min(1, 'researchSessionID is required')
        .describe('Unique identifier for the research session'),
    code: z
        .string()
        .optional()
        .describe('Python code to execute (required for "execute" action)'),
    executionLabel: z
        .string()
        .optional()
        .describe('Human-readable label for this code execution. ' +
        'Examples: "Summarize response times", "Compare cohort means", "Recompute totals"'),
    executionTimeout: z
        .number()
        .positive()
        .max(MAX_EXECUTION_TIMEOUT_MS)
        .default(DEFAULT_EXECUTION_TIMEOUT_MS)
        .describe('Timeout for code execution in milliseconds (default: 300000 = 5 min)'),
    queueTimeout: z
        .number()
        .positive()
        .default(DEFAULT_QUEUE_TIMEOUT_MS)
        .describe('Timeout for acquiring session lock in milliseconds (default: 30000 = 30 sec)'),
    projectDir: z
        .string()
        .optional()
        .describe('Project directory containing .venv/. Defaults to current working directory.'),
});
// =============================================================================
// EXECUTION COUNTER
// =============================================================================
const executionCounters = new Map();
/**
 * Get and increment the execution counter for a session.
 * Used for tracking execution order in a session.
 */
function getNextExecutionCount(sessionId) {
    const current = executionCounters.get(sessionId) || 0;
    const next = current + 1;
    executionCounters.set(sessionId, next);
    return next;
}
// =============================================================================
// OUTPUT FORMATTING
// =============================================================================
/**
 * Format execution result into a readable string for Claude.
 */
function formatExecuteResult(result, sessionId, executionLabel, executionCount) {
    const lines = [];
    lines.push('=== Python REPL Execution ===');
    lines.push(`Session: ${sessionId}`);
    if (executionLabel) {
        lines.push(`Label: ${executionLabel}`);
    }
    if (executionCount !== undefined) {
        lines.push(`Execution #: ${executionCount}`);
    }
    lines.push('');
    // Output section
    if (result.stdout) {
        lines.push('--- Output ---');
        lines.push(result.stdout.trimEnd());
        lines.push('');
    }
    // Errors section
    if (result.stderr) {
        lines.push('--- Errors ---');
        lines.push(result.stderr.trimEnd());
        lines.push('');
    }
    // Markers section (scientific findings, statistics, etc.)
    if (result.markers && result.markers.length > 0) {
        lines.push('--- Markers ---');
        for (const marker of result.markers) {
            const subtypeStr = marker.subtype ? `:${marker.subtype}` : '';
            lines.push(`[${marker.type}${subtypeStr}] ${marker.content}`);
        }
        lines.push('');
    }
    // Timing section
    if (result.timing) {
        lines.push('--- Timing ---');
        const durationSec = (result.timing.duration_ms / 1000).toFixed(3);
        lines.push(`Duration: ${durationSec}s`);
        lines.push(`Started: ${result.timing.started_at}`);
        lines.push('');
    }
    // Memory section
    if (result.memory) {
        lines.push('--- Memory ---');
        lines.push(`RSS: ${result.memory.rss_mb.toFixed(1)} MB`);
        lines.push(`VMS: ${result.memory.vms_mb.toFixed(1)} MB`);
        lines.push('');
    }
    // Error details section (for failed executions)
    if (result.error) {
        lines.push('=== Execution Failed ===');
        lines.push(`Error Type: ${result.error.type}`);
        lines.push(`Message: ${result.error.message}`);
        if (result.error.traceback) {
            lines.push('');
            lines.push('Traceback:');
            lines.push(result.error.traceback);
        }
        lines.push('');
    }
    lines.push(result.success ? '=== Execution Complete ===' : '=== Execution Failed ===');
    return lines.join('\n');
}
/**
 * Format state result into a readable string.
 */
function formatStateResult(result, sessionId) {
    const lines = [];
    lines.push('=== Python REPL State ===');
    lines.push(`Session: ${sessionId}`);
    lines.push('');
    lines.push('--- Memory ---');
    lines.push(`RSS: ${result.memory.rss_mb.toFixed(1)} MB`);
    lines.push(`VMS: ${result.memory.vms_mb.toFixed(1)} MB`);
    lines.push('');
    lines.push('--- Variables ---');
    lines.push(`Count: ${result.variable_count}`);
    if (result.variables.length > 0) {
        lines.push('');
        // Group variables, max 10 per line for readability
        const chunks = [];
        for (let i = 0; i < result.variables.length; i += 10) {
            chunks.push(result.variables.slice(i, i + 10));
        }
        for (const chunk of chunks) {
            lines.push(chunk.join(', '));
        }
    }
    else {
        lines.push('(no user variables defined)');
    }
    lines.push('');
    lines.push('=== State Retrieved ===');
    return lines.join('\n');
}
/**
 * Format reset result into a readable string.
 */
function formatResetResult(result, sessionId) {
    const lines = [];
    lines.push('=== Python REPL Reset ===');
    lines.push(`Session: ${sessionId}`);
    lines.push(`Status: ${result.status}`);
    lines.push('');
    lines.push('--- Memory After Reset ---');
    lines.push(`RSS: ${result.memory.rss_mb.toFixed(1)} MB`);
    lines.push(`VMS: ${result.memory.vms_mb.toFixed(1)} MB`);
    lines.push('');
    lines.push('=== Namespace Cleared ===');
    return lines.join('\n');
}
/** The detail of a cancelled call that never took the session: its code was not run. */
const CANCELLED_BEFORE_RUN = 'The task was cancelled before its code ran: nothing was executed in this session.';
/** The detail of a cancelled execute: its bridge was stopped, so the session's variables are gone. */
const CANCELLED_WHILE_RUNNING = 'The task was cancelled while its code ran. The bridge of this session was stopped, so its variables are lost; ' +
    'the next execute starts a new bridge.';
function formatCancelledResult(sessionId, detail) {
    return ['=== Python REPL Cancelled ===', `Session: ${sessionId}`, 'Status: cancelled', '', detail].join('\n');
}
/**
 * Format interrupt result into a readable string.
 */
function formatInterruptResult(result, sessionId) {
    const lines = [];
    lines.push('=== Python REPL Interrupt ===');
    lines.push(`Session: ${sessionId}`);
    lines.push(`Status: ${result.status}`);
    if (result.terminatedBy) {
        lines.push(`Terminated By: ${result.terminatedBy}`);
    }
    if (result.terminationTimeMs !== undefined) {
        lines.push(`Termination Time: ${result.terminationTimeMs}ms`);
    }
    lines.push('');
    if (result.status === 'interrupted' || result.status === 'force_killed') {
        lines.push('=== Execution Interrupted ===');
    }
    if (result.status === 'force_killed') {
        lines.push('The bridge was stopped: the variables of this session are lost. The next execute starts a new bridge.');
    }
    return lines.join('\n');
}
/**
 * Format a lock timeout error into a readable string.
 */
function formatLockTimeoutError(error, sessionId) {
    const lines = [];
    lines.push('=== Session Busy ===');
    lines.push(`Session: ${sessionId}`);
    lines.push('');
    lines.push('The session is currently busy processing another request.');
    lines.push(`Queue timeout: ${error.timeout}ms`);
    lines.push('');
    if (error.lastHolder) {
        lines.push('Current holder:');
        lines.push(`  PID: ${error.lastHolder.pid}`);
        lines.push(`  Host: ${error.lastHolder.hostname}`);
        lines.push(`  Since: ${error.lastHolder.acquiredAt}`);
        lines.push('');
    }
    lines.push('Suggestions:');
    lines.push('  1. Wait and retry later');
    lines.push('  2. Use the "interrupt" action to stop the current execution');
    lines.push('  3. Use the "reset" action to clear the session');
    return lines.join('\n');
}
/**
 * Format a socket connection error into a readable string.
 */
function formatSocketError(error, sessionId) {
    const lines = [];
    lines.push('=== Connection Error ===');
    lines.push(`Session: ${sessionId}`);
    lines.push('');
    lines.push(`Error: ${error.message}`);
    lines.push(`Socket: ${error.socketPath}`);
    lines.push('');
    lines.push('Troubleshooting:');
    lines.push('  1. The bridge process may have crashed - retry will auto-restart');
    lines.push('  2. Use "reset" action to force restart the bridge');
    lines.push('  3. Ensure .venv exists with Python installed');
    return lines.join('\n');
}
/**
 * Format a general error into a readable string.
 */
function formatGeneralError(error, sessionId, action) {
    const lines = [];
    lines.push('=== Error ===');
    lines.push(`Session: ${sessionId}`);
    lines.push(`Action: ${action}`);
    lines.push('');
    lines.push(`Type: ${error.name}`);
    lines.push(`Message: ${error.message}`);
    // Stack traces intentionally omitted to avoid leaking internal paths
    return lines.join('\n');
}
// =============================================================================
// ACTION HANDLERS
// =============================================================================
/**
 * Adds a cell for this execution to the notebook of the research run with the same id, when the research group is
 * enabled and the run is not closed. A drafted run (status incomplete) becomes active again with the cell. The caller
 * holds the session lock. A write error goes to stderr and leaves the result of the execution as it is.
 */
async function recordResearchCell(sessionId, cell) {
    if (!isToolGroupEnabled(TOOL_CATEGORIES.RESEARCH, process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) {
        return;
    }
    try {
        const runDir = researchRunDir(sessionId);
        const run = await readRun(runDir);
        if (run === null || run.status === 'closed')
            return;
        await appendCell(runDir, cell);
        if (run.status === 'incomplete') {
            run.status = 'active';
            run.updatedAt = new Date().toISOString();
            await writeRun(runDir, run);
        }
    }
    catch (error) {
        console.error(`python_repl: the research notebook was not updated: ${error.message}`);
    }
}
/**
 * Handle the 'execute' action - run Python code.
 */
async function handleExecute(sessionId, socketPath, code, executionTimeout, executionLabel) {
    const executionCount = getNextExecutionCount(sessionId);
    try {
        // Send execute request with extra time for response
        const result = await sendSocketRequest(socketPath, 'execute', { code, timeout: executionTimeout / 1000 }, executionTimeout + 10000 // Allow extra time for response
        );
        await recordResearchCell(sessionId, executionCell({
            source: 'python_repl',
            code,
            success: result.success,
            stdout: result.stdout,
            stderr: result.stderr,
            error: result.error
                ? { name: result.error.type, message: result.error.message, traceback: result.error.traceback }
                : null,
        }));
        return formatExecuteResult(result, sessionId, executionLabel, executionCount);
    }
    catch (error) {
        // Handle specific socket errors that might be recoverable
        if (error instanceof SocketConnectionError) {
            throw error; // Let the main handler retry with a new bridge
        }
        if (error instanceof SocketTimeoutError) {
            // Execution timeout - the code took too long
            await recordResearchCell(sessionId, timeoutCell('python_repl', code, executionTimeout / 1000));
            // The bridge did not answer within the socket wait, so its own limit did not stop the code.
            const interruptLines = await describeInterruptAfterTimeout(sessionId, socketPath);
            return [
                '=== Execution Timeout ===',
                `Session: ${sessionId}`,
                `Label: ${executionLabel || '(none)'}`,
                '',
                `The code execution exceeded the timeout of ${executionTimeout / 1000} seconds.`,
                ...interruptLines,
            ].join('\n');
        }
        if (error instanceof JsonRpcError) {
            return [
                '=== Execution Failed ===',
                `Session: ${sessionId}`,
                '',
                `Error Code: ${error.code}`,
                `Message: ${error.message}`,
                error.data ? `Data: ${JSON.stringify(error.data, null, 2)}` : '',
            ]
                .filter(Boolean)
                .join('\n');
        }
        throw error;
    }
}
/**
 * Handle the 'reset' action - clear the namespace.
 */
async function handleReset(sessionId, socketPath) {
    try {
        const result = await sendSocketRequest(socketPath, 'reset', {}, 10000);
        return formatResetResult(result, sessionId);
    }
    catch (_error) {
        // If reset fails, try to kill and restart the bridge
        await killBridgeWithEscalation(sessionId);
        return [
            '=== Bridge Restarted ===',
            `Session: ${sessionId}`,
            '',
            'The bridge was unresponsive and has been terminated.',
            'A new bridge will be spawned on the next request.',
            '',
            'Memory has been cleared.',
        ].join('\n');
    }
}
/**
 * Handle the 'get_state' action - retrieve memory and variables.
 */
async function handleGetState(sessionId, socketPath) {
    try {
        const result = await sendSocketRequest(socketPath, 'get_state', {}, 5000);
        return formatStateResult(result, sessionId);
    }
    catch (error) {
        if (error instanceof SocketConnectionError) {
            throw error; // Let main handler deal with connection issues
        }
        if (error instanceof SocketTimeoutError) {
            return [
                '=== State Retrieval Timeout ===',
                `Session: ${sessionId}`,
                '',
                'Could not retrieve state within timeout.',
                'The bridge may be busy with a long-running execution.',
            ].join('\n');
        }
        throw error;
    }
}
/**
 * Interrupt the running execute and keep the session namespace. Signal escalation is only for a
 * bridge that does not answer or code that does not stop within the grace period (for example a
 * long C call). Throws only when the escalation itself fails.
 */
async function handleInterrupt(sessionId, socketPath, gracePeriodMs = 5000) {
    let result = null;
    let requestError;
    try {
        result = await sendSocketRequest(socketPath, 'interrupt', {}, Math.min(gracePeriodMs, 5000));
    }
    catch (error) {
        requestError = error.message;
    }
    if (result && result.status !== 'still_running') {
        return result.status === 'interrupted' ? { ...result, terminatedBy: 'graceful' } : result;
    }
    // Graceful interrupt failed - escalate with signals
    const escalationResult = await killBridgeWithEscalation(sessionId, { gracePeriodMs });
    return {
        status: 'force_killed',
        terminatedBy: escalationResult.terminatedBy,
        terminationTimeMs: escalationResult.terminationTimeMs,
        requestError,
    };
}
/**
 * Interrupt the code that outlived its socket wait, and describe for the user what became of the
 * code and the session variables. An interrupt that throws is reported with its message.
 */
async function describeInterruptAfterTimeout(sessionId, socketPath) {
    let outcome;
    try {
        outcome = await handleInterrupt(sessionId, socketPath);
    }
    catch (error) {
        return [`Interrupt failed: ${error.message}`, 'The state of the bridge is unknown.'];
    }
    const lines = [];
    if (outcome.requestError !== undefined) {
        lines.push(`Interrupt request failed: ${outcome.requestError}`);
    }
    switch (outcome.status) {
        case 'interrupted':
            lines.push('The code was interrupted. The variables of this session are kept.');
            break;
        case 'idle':
            lines.push('The code had already finished before the interrupt. The variables of this session are kept.');
            break;
        case 'force_killed':
            lines.push('The bridge did not stop the code, so it was killed. The variables of this session are lost; ' +
                'the next execute starts a new bridge.');
            break;
        default:
            lines.push(`Interrupt status: ${outcome.status}`);
    }
    return lines;
}
// =============================================================================
// MAIN HANDLER
// =============================================================================
/**
 * Main handler for the Python REPL tool.
 *
 * @param input - Validated input from the tool call
 * @returns Formatted string output for Claude
 *
 * @example
 * ```typescript
 * const output = await pythonReplHandler({
 *   action: 'execute',
 *   researchSessionID: 'my-session',
 *   code: 'print("Hello, World!")',
 * });
 * ```
 */
export async function pythonReplHandler(input, options = {}) {
    // Aborted when the MCP task that runs this call is cancelled.
    const { signal } = options;
    // Step 1: Validate input with Zod
    const parseResult = pythonReplSchema.safeParse(input);
    if (!parseResult.success) {
        const errors = parseResult.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`);
        return [
            '=== Validation Error ===',
            '',
            'Invalid input parameters:',
            ...errors.map((e) => `  - ${e}`),
        ].join('\n');
    }
    const { action, researchSessionID: sessionId, code, executionLabel, executionTimeout, queueTimeout, projectDir, } = parseResult.data;
    // Step 2: Validate session ID (path traversal protection)
    try {
        validatePathSegment(sessionId, 'researchSessionID');
    }
    catch (error) {
        return [
            '=== Invalid Session ID ===',
            '',
            `Error: ${error.message}`,
            '',
            'Session IDs must be safe path segments without:',
            '  - Path separators (/ or \\)',
            '  - Parent directory references (..)',
            '  - Null bytes',
            '  - Windows reserved names (CON, PRN, etc.)',
        ].join('\n');
    }
    // Step 3: Validate action-specific requirements
    if (action === 'execute' && !code) {
        return [
            '=== Missing Code ===',
            '',
            'The "execute" action requires the "code" parameter.',
            '',
            'Example:',
            '  action: "execute"',
            '  code: "print(\'Hello!\')"',
        ].join('\n');
    }
    // Interrupt runs without the session lock: the lock is held by the execute it must
    // stop, and it spawns no bridge, since a session without one has nothing to stop.
    if (action === 'interrupt') {
        const liveBridge = await findLiveBridge(sessionId);
        if (!liveBridge) {
            return [
                '=== Python REPL Interrupt ===',
                `Session: ${sessionId}`,
                'Status: idle',
                '',
                'No bridge is running for this session. Nothing to interrupt.',
            ].join('\n');
        }
        return formatInterruptResult(await handleInterrupt(sessionId, liveBridge.socketPath), sessionId);
    }
    // Step 4: Acquire session lock
    const lock = new SessionLock(sessionId);
    try {
        await lock.acquire(queueTimeout, signal);
    }
    catch (error) {
        // A cancelled call that waits for the lock gives up its place in the queue: its code never runs.
        if (signal?.aborted)
            return formatCancelledResult(sessionId, CANCELLED_BEFORE_RUN);
        if (error instanceof LockTimeoutError) {
            return formatLockTimeoutError(error, sessionId);
        }
        return formatGeneralError(error, sessionId, action);
    }
    // The bridge stop a cancel starts for this call's execute. The lock is released only after it has finished.
    let stopping;
    try {
        // A call cancelled after it took the lock neither starts a bridge nor runs its code.
        if (signal?.aborted)
            return formatCancelledResult(sessionId, CANCELLED_BEFORE_RUN);
        // Reset on a session without a bridge has nothing to clear: report that instead of spawning one.
        if (action === 'reset' && !(await findLiveBridge(sessionId))) {
            return [
                '=== Python REPL Reset ===',
                `Session: ${sessionId}`,
                'Status: idle',
                '',
                'No bridge is running for this session. Nothing to clear.',
            ].join('\n');
        }
        // Step 5: Ensure bridge is running
        let meta;
        try {
            meta = await ensureBridge(sessionId, projectDir);
        }
        catch (error) {
            return [
                '=== Bridge Startup Failed ===',
                `Session: ${sessionId}`,
                '',
                `Error: ${error.message}`,
                '',
                'Ensure you have a Python virtual environment:',
                '  python -m venv .venv',
            ].join('\n');
        }
        // Step 6: Dispatch to action handler
        switch (action) {
            case 'execute': {
                if (signal?.aborted)
                    return formatCancelledResult(sessionId, CANCELLED_BEFORE_RUN);
                // Only this call's own execute is stopped by a cancel. The stop starts here, not in the task store, so it
                // never reaches the code of another call. It is added right before the request, so no other request is in between.
                // A cancel stops the bridge itself: an interrupt request that arrives before the code runs is answered idle.
                const stopBridge = () => {
                    stopping = killBridgeWithEscalation(sessionId).catch(() => undefined);
                };
                signal?.addEventListener('abort', stopBridge, { once: true });
                try {
                    return await handleExecute(sessionId, meta.socketPath, code, executionTimeout, executionLabel);
                }
                catch (error) {
                    if (signal?.aborted)
                        return formatCancelledResult(sessionId, CANCELLED_WHILE_RUNNING);
                    // On connection error, try respawning the bridge once
                    if (error instanceof SocketConnectionError) {
                        try {
                            meta = await spawnBridgeServer(sessionId, projectDir);
                            // A cancel during the respawn must not send the code to the new bridge.
                            if (signal?.aborted)
                                return formatCancelledResult(sessionId, CANCELLED_BEFORE_RUN);
                            return await handleExecute(sessionId, meta.socketPath, code, executionTimeout, executionLabel);
                        }
                        catch (retryError) {
                            return formatSocketError(retryError instanceof SocketConnectionError
                                ? retryError
                                : new SocketConnectionError(retryError.message, meta.socketPath), sessionId);
                        }
                    }
                    return formatGeneralError(error, sessionId, action);
                }
                finally {
                    signal?.removeEventListener('abort', stopBridge);
                }
            }
            case 'reset':
                return await handleReset(sessionId, meta.socketPath);
            case 'get_state':
                try {
                    return await handleGetState(sessionId, meta.socketPath);
                }
                catch (error) {
                    if (error instanceof SocketConnectionError) {
                        return formatSocketError(error, sessionId);
                    }
                    return formatGeneralError(error, sessionId, action);
                }
            default:
                return [
                    '=== Unknown Action ===',
                    '',
                    `Received action: ${action}`,
                    '',
                    'Valid actions are:',
                    '  - execute: Run Python code',
                    '  - interrupt: Stop running code',
                    '  - reset: Clear the namespace',
                    '  - get_state: Get memory and variable info',
                ].join('\n');
        }
    }
    finally {
        // Step 7: Always release lock. After a cancel, that waits for the bridge stop to finish, including signal escalation
        // and removal of the old bridge's socket, so the next call never binds a new bridge to a path still being cleaned up.
        if (stopping)
            await stopping;
        await lock.release();
    }
}
// =============================================================================
// TOOL DEFINITION FOR REGISTRATION
// =============================================================================
/**
 * Tool definition for registration with the tool registry.
 */
export const pythonReplTool = {
    name: 'python_repl',
    description: 'Execute Python code in a persistent REPL environment. ' +
        'Variables and state persist between calls within the same session. ' +
        'Actions: execute (run code), interrupt (stop execution), reset (clear state), get_state (view memory/variables). ' +
        PYTHON_REPL_SANDBOX_BOUNDARY,
    schema: pythonReplSchema.shape,
    handler: async (args, options) => {
        const output = await pythonReplHandler(args, options);
        return {
            content: [{ type: 'text', text: output }],
        };
    },
};
// =============================================================================
// EXPORTS
// =============================================================================
export { getNextExecutionCount };
/**
 * Reset the execution counter for a session.
 * Useful for testing or when manually resetting state.
 */
export function resetExecutionCounter(sessionId) {
    executionCounters.delete(sessionId);
}
/**
 * Get the current execution count for a session without incrementing.
 */
export function getExecutionCount(sessionId) {
    return executionCounters.get(sessionId) || 0;
}
