import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isStringArray(value) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
function parseSubscription(value, path) {
    if (!isRecord(value))
        throw new Error(`${path} must be an object`);
    const { name, endpointEnv, filter, projection, adapter } = value;
    if (typeof name !== 'string' || name === '')
        throw new Error(`${path}.name must be a non-empty string`);
    if (typeof endpointEnv !== 'string' || !ENV_NAME.test(endpointEnv)) {
        throw new Error(`${path}.endpointEnv must be the name of an environment variable`);
    }
    if (!isRecord(filter) || typeof filter.pointer !== 'string' || !filter.pointer.startsWith('/') || !('value' in filter)) {
        throw new Error(`${path}.filter must be { pointer: "/...", value }`);
    }
    if (!isStringArray(projection) || projection.length === 0 || projection.some((pointer) => !pointer.startsWith('/'))) {
        throw new Error(`${path}.projection must be a non-empty list of JSON pointers`);
    }
    if (!isStringArray(adapter) || adapter.length === 0) {
        throw new Error(`${path}.adapter must be a non-empty argv array`);
    }
    return { name, endpointEnv, filter: { pointer: filter.pointer, value: filter.value }, projection, adapter };
}
/**
 * Reads the `eventWatch` section of `.omc-config.json`. A missing file or
 * section gives empty settings; a malformed value is an error that names its path.
 */
export function readEventWatchConfig(file = join(getClaudeConfigDir(), '.omc-config.json')) {
    const empty = { tmuxKeywords: [], subscriptions: [] };
    if (!existsSync(file))
        return empty;
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const root = JSON.parse(text);
    const section = isRecord(root) && isRecord(root.eventWatch) ? root.eventWatch : {};
    const tmux = section.tmux === undefined ? {} : section.tmux;
    if (!isRecord(tmux))
        throw new Error('eventWatch.tmux must be an object');
    const keywords = tmux.keywords === undefined ? [] : tmux.keywords;
    if (!isStringArray(keywords))
        throw new Error('eventWatch.tmux.keywords must be an array of strings');
    const subscriptions = section.subscriptions === undefined ? [] : section.subscriptions;
    if (!Array.isArray(subscriptions))
        throw new Error('eventWatch.subscriptions must be an array');
    return {
        tmuxKeywords: keywords,
        subscriptions: subscriptions.map((entry, index) => parseSubscription(entry, `eventWatch.subscriptions[${index}]`)),
    };
}
