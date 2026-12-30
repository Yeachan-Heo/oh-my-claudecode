import { readFileSync } from 'fs';
/** The text of a message `content`: a string, or the text blocks of a content array. */
function textOf(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return undefined;
    return content.flatMap((part) => {
        if (!part || typeof part !== 'object')
            return [];
        const block = part;
        return block.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
    }).join('\n');
}
/**
 * The message of a record in the Claude transcript shape: `{type, message: {role, content}}`. A record with no text,
 * such as a tool call or a tool result, is not a message. Subagent records, meta records (injected caveats and
 * expanded skill prompts) and compaction summaries are not what the user typed, so they are not published either.
 */
function messageOf(record) {
    if (!record || typeof record !== 'object')
        return undefined;
    const flags = record;
    if (flags.isSidechain === true || flags.isMeta === true || flags.isCompactSummary === true)
        return undefined;
    const message = flags.message;
    if (!message || typeof message !== 'object')
        return undefined;
    const { role, content } = message;
    if (typeof role !== 'string')
        return undefined;
    const text = textOf(content);
    return text === undefined || text.trim() === '' ? undefined : { role, text };
}
/** The records of a Claude transcript (JSONL). A SessionMetrics summary holds no messages, so it yields none. */
function parseRecords(target) {
    if (!target.filePath.endsWith('.jsonl'))
        return [];
    const text = readFileSync(target.filePath, 'utf8');
    return text.split('\n').flatMap((line) => {
        if (!line.trim())
            return [];
        try {
            return [JSON.parse(line)];
        }
        catch {
            return []; // a torn line from an interrupted write is not a message
        }
    });
}
/** The messages of one session transcript from `listProjectTranscripts`, in file order. */
export function readSessionFile(target) {
    const id = target.fileSessionId ?? '';
    const messages = parseRecords(target).flatMap((record) => {
        const message = messageOf(record);
        return message === undefined ? [] : [message];
    });
    return { id, title: `Session ${id}`, messages };
}
