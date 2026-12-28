/**
 * Headless mode for a channel route: each event runs `claude --print` once, in one session per route. The first event
 * of a route starts its session with a uuid derived from the route key; later events resume it. Nobody answers a
 * permission prompt in this mode, so prompts are refused, and the run may use only the read-only tools unless the
 * configuration widens the list.
 */
import { execFile } from "child_process";
import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
export const DEFAULT_ALLOWED_TOOLS = ["Read", "Grep", "Glob"];
const CLAUDE_TIMEOUT_MS = 300_000;
const CLAUDE_MAX_BUFFER = 1024 * 1024;
const ERROR_DETAIL_LIMIT = 600;
const ROUTE_NAMESPACE = "omc-channel-route";
/** A uuid derived from the route key, so the same route always names the same session. */
export function routeSessionId(routeKey) {
    const bytes = Buffer.from(createHash("sha256").update(`${ROUTE_NAMESPACE}\0${routeKey}`).digest().subarray(0, 16));
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/**
 * Runs one event of a route. The session is recorded before the run, so a run that stops midway leaves the next
 * event resuming it. A first run that fails leaves no record, because that session never started. If that record cannot be
 * removed, the promise rejects with both errors.
 *
 * Throws before any run for an unreadable sessions file or a tool name that is empty or contains a comma.
 */
export function runHeadlessTurn(options) {
    const tools = options.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
    for (const tool of tools) {
        if (tool.length === 0 || tool.includes(","))
            throw new Error(`headless runner: invalid tool name ${JSON.stringify(tool)}`);
    }
    const sessions = readSessions(options.sessionsFile);
    const known = sessions[options.routeKey];
    const sessionId = known ?? routeSessionId(options.routeKey);
    const sessionArgs = known === undefined ? ["--session-id", sessionId] : ["--resume", sessionId];
    if (known === undefined) {
        sessions[options.routeKey] = sessionId;
        writeSessions(options.sessionsFile, sessions);
    }
    const args = ["--print", "--permission-prompts", "none", "--allowedTools", tools.join(","), ...sessionArgs, options.prompt];
    return new Promise((resolve, reject) => {
        execFile(options.claudeCommand, args, { cwd: options.cwd, timeout: CLAUDE_TIMEOUT_MS, maxBuffer: CLAUDE_MAX_BUFFER }, (error, stdout, stderr) => {
            if (!error) {
                resolve({ ok: true, exitCode: 0, stdout: stdout.trim() });
                return;
            }
            const detail = `${stderr || stdout || error.message}`.trim().slice(0, ERROR_DETAIL_LIMIT);
            if (known === undefined) {
                delete sessions[options.routeKey];
                // An exception thrown in this callback would not reject the promise: it would end the whole channel process.
                try {
                    writeSessions(options.sessionsFile, sessions);
                }
                catch (cleanupError) {
                    const reason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
                    reject(new Error(`headless run failed: ${detail}; the session record of ${options.routeKey} could not be removed: ${reason}`));
                    return;
                }
            }
            resolve({ ok: false, exitCode: typeof error.code === "number" ? error.code : null, error: detail });
        });
    });
}
/** A missing file holds no sessions. A file that cannot be parsed is an error: no session is started on its basis. */
function readSessions(path) {
    // No prototype: a route key such as "constructor" must read as missing, not as an inherited property.
    const sessions = Object.create(null);
    if (!existsSync(path))
        return sessions;
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`headless runner: ${path} is not an object`);
    }
    for (const [routeKey, sessionId] of Object.entries(parsed)) {
        if (typeof sessionId !== "string")
            throw new Error(`headless runner: ${path} has no session id for ${JSON.stringify(routeKey)}`);
        sessions[routeKey] = sessionId;
    }
    return sessions;
}
function writeSessions(path, sessions) {
    atomicWriteJsonSync(path, sessions);
}
