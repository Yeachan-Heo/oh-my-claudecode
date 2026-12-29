/**
 * Provider command of effect_commit (OMC_EFFECT_PROVIDER_CMD). Each call starts the command once, writes one JSON request
 * to its stdin and reads one JSON value from its stdout:
 *   {"op":"accept","effect_id","binding"}  -> {"decision","receipt_id","projection"}
 *   {"op":"query","effect_id","binding"}   -> the same shape, or {"decision":"unknown"}
 * The request never goes into argv, and stderr is not read, so nothing from the provider reaches the model.
 */
import { spawn } from 'child_process';
import { killProcessTree } from '../../platform/process-utils.js';
import { isBoundedJsonValue } from './schemas.js';
export const PROVIDER_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 64 * 1024;
/** A receipt projection deeper than this cannot be serialized safely when the receipt is stored. */
const MAX_PROJECTION_DEPTH = 64;
/** Time a provider tree gets between SIGTERM and SIGKILL after a timeout. */
export const KILL_GRACE_MS = 2_000;
/**
 * Run the provider command with one request. A missing answer, a non-zero exit, a timeout or output that is not JSON is
 * a failure; the caller decides what a failure means for the effect.
 */
export function callProvider(command, request, timeoutMs = PROVIDER_TIMEOUT_MS) {
    return new Promise((resolve) => {
        let settled = false;
        let stdout = '';
        let invalidOutput = false;
        let timer;
        const finish = (result) => {
            if (settled)
                return;
            settled = true;
            if (timer)
                clearTimeout(timer);
            resolve(result);
        };
        let child;
        try {
            // On POSIX the command leads its own process group, so a timeout can signal everything the command started.
            child = spawn(command, {
                shell: true,
                detached: process.platform !== 'win32',
                stdio: ['pipe', 'pipe', 'ignore'],
                windowsHide: true,
            });
        }
        catch {
            finish({ ok: false, failure: 'spawn_failed' });
            return;
        }
        timer = setTimeout(() => {
            stopProvider(child);
            finish({ ok: false, failure: 'timeout' });
        }, timeoutMs);
        const decoder = new TextDecoder('utf-8', { fatal: true });
        child.stdout?.on('data', (chunk) => {
            if (invalidOutput)
                return;
            let text;
            try {
                text = decoder.decode(chunk, { stream: true });
            }
            catch {
                invalidOutput = true;
                return;
            }
            if (stdout.length + text.length > MAX_OUTPUT_CHARS) {
                invalidOutput = true;
                return;
            }
            stdout += text;
        });
        child.on('error', () => finish({ ok: false, failure: 'spawn_failed' }));
        child.on('close', (code) => {
            if (code !== 0) {
                finish({ ok: false, failure: 'exit_code' });
                return;
            }
            if (invalidOutput) {
                finish({ ok: false, failure: 'invalid_output' });
                return;
            }
            try {
                const tail = decoder.decode();
                if (stdout.length + tail.length > MAX_OUTPUT_CHARS) {
                    finish({ ok: false, failure: 'invalid_output' });
                    return;
                }
                stdout += tail;
                finish({ ok: true, value: JSON.parse(stdout) });
            }
            catch {
                finish({ ok: false, failure: 'invalid_output' });
            }
        });
        // A provider that exits before it reads its request closes stdin with EPIPE; the exit code decides the outcome.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(`${JSON.stringify(request)}\n`);
    });
}
/**
 * End a provider that did not answer in time: close its pipes, signal its whole process tree, and send SIGKILL to the tree
 * after a grace period in case it ignores SIGTERM.
 */
function stopProvider(child) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    if (child.pid === undefined) {
        child.kill();
        return;
    }
    const pid = child.pid;
    void killProcessTree(pid, 'SIGTERM');
    setTimeout(() => void killProcessTree(pid, 'SIGKILL'), KILL_GRACE_MS);
}
/** Check the shape of a describe answer. */
export function readProviderDescription(value) {
    if (!isRecord(value) || !Array.isArray(value.guarantees) || typeof value.readback !== 'boolean')
        return undefined;
    if (!value.guarantees.every((guarantee) => typeof guarantee === 'string'))
        return undefined;
    return { guarantees: value.guarantees, readback: value.readback };
}
/** Check the shape of an accept or query answer. Anything else is not a decision. */
export function readProviderDecision(value) {
    if (!isRecord(value))
        return undefined;
    const { decision, receipt_id: receiptId, projection } = value;
    if (decision !== 'accepted' && decision !== 'rejected' && decision !== 'no_change')
        return undefined;
    if (typeof receiptId !== 'string' || receiptId === '' || receiptId.length > 200)
        return undefined;
    if (!isRecord(projection) || !isBoundedJsonValue(projection, MAX_PROJECTION_DEPTH))
        return undefined;
    return { decision, receipt_id: receiptId, projection };
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
