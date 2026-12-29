import { readFileSync } from 'node:fs';
const KINDS = ['message', 'edit', 'unsend', 'reaction', 'unreaction'];
function text(record, key, line) {
    const value = record[key];
    if (typeof value !== 'string')
        throw new Error(`replay line ${line}: "${key}" must be a string`);
    return value;
}
/** One JSON object per line, with the fields of ChatEvent and `ts` as an ISO time. */
export function parseReplayLine(raw, line) {
    const record = JSON.parse(raw);
    const kind = text(record, 'kind', line);
    if (!KINDS.includes(kind))
        throw new Error(`replay line ${line}: unknown kind "${kind}"`);
    const ts = Date.parse(text(record, 'ts', line));
    if (Number.isNaN(ts))
        throw new Error(`replay line ${line}: "ts" is not a time`);
    const direct = record.direct;
    if (typeof direct !== 'boolean')
        throw new Error(`replay line ${line}: "direct" must be true or false`);
    const event = {
        id: text(record, 'id', line),
        chatId: text(record, 'chatId', line),
        chatName: text(record, 'chatName', line),
        author: text(record, 'author', line),
        ts,
        text: text(record, 'text', line),
        kind: kind,
        direct,
    };
    if (typeof record.thread === 'string')
        event.thread = record.thread;
    if (typeof record.targetId === 'string')
        event.targetId = record.targetId;
    return event;
}
/** Reads a replay file of chat events in file order. */
export function readReplayFile(file) {
    return readFileSync(file, 'utf8')
        .split('\n')
        .map((line, index) => ({ line: line.trim(), number: index + 1 }))
        .filter(entry => entry.line.length > 0)
        .map(entry => parseReplayLine(entry.line, entry.number));
}
