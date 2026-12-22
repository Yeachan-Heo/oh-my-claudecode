/**
 * Final-report source for the SubagentStop completion gate.
 *
 * An agent can hand its report back through a dedicated tool call; that handback is stored per
 * agent under the session state directory and takes precedence over the host's
 * last_assistant_message, which may only carry a short closing line.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { join } from "path";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
function isSafeId(id) {
    return typeof id === "string" && ID_PATTERN.test(id);
}
function reportsDir(omcRoot, sessionId) {
    return join(omcRoot, "state", "sessions", sessionId, "subagent-reports");
}
/**
 * Store the handback report of an agent. Written atomically with owner-only permissions. Returns
 * false, writing nothing, when an id is unsafe or the write fails.
 */
export function recordHandbackReport(omcRoot, sessionId, agentId, message) {
    if (!isSafeId(sessionId) || !isSafeId(agentId))
        return false;
    const target = join(reportsDir(omcRoot, sessionId), `${agentId}.json`);
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
        mkdirSync(reportsDir(omcRoot, sessionId), { recursive: true });
        writeFileSync(temp, JSON.stringify({ message }), { encoding: "utf8", mode: 0o600 });
        renameSync(temp, target);
        return true;
    }
    catch {
        rmSync(temp, { force: true });
        return false;
    }
}
function readHandbackReport(omcRoot, sessionId, agentId) {
    if (!isSafeId(sessionId) || !isSafeId(agentId))
        return undefined;
    const file = join(reportsDir(omcRoot, sessionId), `${agentId}.json`);
    if (!existsSync(file))
        return undefined;
    try {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        return typeof parsed.message === "string" ? parsed.message : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * The report the completion gate judges: the agent's handback report when one was recorded,
 * otherwise the host's last_assistant_message (empty when absent).
 */
export function resolveSubagentReport(omcRoot, sessionId, agentId, input) {
    const handback = readHandbackReport(omcRoot, sessionId, agentId);
    if (handback !== undefined)
        return { text: handback, source: "handback" };
    return { text: input.last_assistant_message ?? "", source: "last_assistant_message" };
}
