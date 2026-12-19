/**
 * Agent Usage Reminder Storage
 *
 * Persists agent usage state across sessions.
 *
 * Ported from oh-my-opencode's agent-usage-reminder hook.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, } from 'fs';
import { join } from 'path';
import { getAgentUsageReminderStoragePath } from './constants.js';
function getStoragePath(sessionID) {
    return join(getAgentUsageReminderStoragePath(), `${sessionID}.json`);
}
/** @deprecated no replacement; removal in the next major */
export function loadAgentUsageState(sessionID) {
    const filePath = getStoragePath(sessionID);
    if (!existsSync(filePath))
        return null;
    try {
        const content = readFileSync(filePath, 'utf-8');
        return JSON.parse(content);
    }
    catch {
        return null;
    }
}
/** @deprecated no replacement; removal in the next major */
export function saveAgentUsageState(state) {
    const storagePath = getAgentUsageReminderStoragePath();
    if (!existsSync(storagePath)) {
        mkdirSync(storagePath, { recursive: true });
    }
    const filePath = getStoragePath(state.sessionID);
    writeFileSync(filePath, JSON.stringify(state, null, 2));
}
/** @deprecated no replacement; removal in the next major */
export function clearAgentUsageState(sessionID) {
    const filePath = getStoragePath(sessionID);
    if (existsSync(filePath)) {
        unlinkSync(filePath);
    }
}
