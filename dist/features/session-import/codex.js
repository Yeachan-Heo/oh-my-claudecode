/**
 * Codex CLI rollout parser (`rollout-*.jsonl`, one JSON record per line). Adapted from gajae-code (MIT),
 * packages/coding-agent/src/session-import/provider-codex.ts. Records that are not valid JSON or not a known
 * shape are quarantined with a digest and a redacted line, never dropped silently.
 */
import { boundEvidence, ConversationBuilder, isRecord } from './builder.js';
import { redactJsonEvidence } from './redact.js';
function textFromContent(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    const parts = [];
    for (const block of content) {
        if (isRecord(block) && typeof block.text === 'string' && ['output_text', 'input_text', 'text'].includes(String(block.type))) {
            parts.push(block.text);
        }
    }
    return parts.join('\n');
}
function summarizeArguments(args, redact) {
    if (typeof args !== 'string' || args.length === 0)
        return '';
    const trimmed = args.trim();
    try {
        const parsed = JSON.parse(trimmed);
        if (isRecord(parsed)) {
            const { command, cmd, path, file_path: filePath, input, query } = parsed;
            if (Array.isArray(command) && command.every((part) => typeof part === 'string'))
                return redact(command.join(' '));
            if (typeof command === 'string')
                return redact(command);
            for (const value of [cmd, path, filePath, input, query])
                if (typeof value === 'string')
                    return redact(value);
        }
        return redactJsonEvidence(parsed, redact);
    }
    catch {
        // Not JSON: the bounded raw form is the evidence.
    }
    return redact(trimmed);
}
/** Codex framing that a user-role response item carries ahead of the first turn: context the provider adds, not conversation. */
const CODEX_PREAMBLE_PREFIXES = ['# AGENTS.md instructions', '<environment_context>'];
function isCodexPreamble(text) {
    const trimmed = text.trimStart();
    return CODEX_PREAMBLE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}
/** Split the text into its non-empty lines and parse each once. */
function readRolloutLines(text) {
    const rows = [];
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index].trim();
        if (line.length === 0)
            continue;
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            parsed = undefined;
        }
        rows.push({ number: index + 1, line, record: isRecord(parsed) && typeof parsed.type === 'string' ? parsed : undefined });
    }
    return rows;
}
/** A response item's conversation message, or undefined for a non-message item, another role, or a user preamble. */
function responseMessage(record) {
    const payload = record.payload;
    if (!isRecord(payload) || payload.type !== 'message')
        return undefined;
    const role = payload.role;
    if (role !== 'user' && role !== 'assistant')
        return undefined;
    const text = textFromContent(payload.content);
    if (role === 'user' && isCodexPreamble(text))
        return undefined;
    return { role, text };
}
/** The conversation message of a `user_message` or `agent_message` event, or undefined for another event type. */
function eventMessage(payload) {
    if (payload.type !== 'user_message' && payload.type !== 'agent_message')
        return undefined;
    return {
        role: payload.type === 'user_message' ? 'user' : 'assistant',
        text: typeof payload.message === 'string' ? payload.message : '',
    };
}
function messageKey(message) {
    return `${message.role}\u0000${message.text.trim()}`;
}
/**
 * Some Codex versions write each message twice, as a response item and as an event_msg mirror; a file can also mix
 * mirrored turns with turns recorded in only one family. Pair the i-th response item and the i-th event message that
 * share a role and trimmed text, and mark the later line of each pair as a duplicate. Keeping the earlier copy leaves
 * unmirrored turns from either family in place and keeps repeated identical turns in their original order.
 */
function duplicateMessageLines(rows) {
    const responseLines = new Map();
    const eventLines = new Map();
    const add = (lines, message, lineNumber) => {
        const key = messageKey(message);
        const list = lines.get(key);
        if (list)
            list.push(lineNumber);
        else
            lines.set(key, [lineNumber]);
    };
    for (const { number: lineNumber, record } of rows) {
        if (!record)
            continue;
        if (record.type === 'response_item') {
            const message = responseMessage(record);
            if (message)
                add(responseLines, message, lineNumber);
        }
        else if (record.type === 'event_msg' && isRecord(record.payload)) {
            const message = eventMessage(record.payload);
            if (message)
                add(eventLines, message, lineNumber);
        }
    }
    const duplicates = new Set();
    for (const [key, responses] of responseLines) {
        const events = eventLines.get(key);
        if (!events)
            continue;
        const paired = Math.min(responses.length, events.length);
        for (let i = 0; i < paired; i++) {
            duplicates.add(Math.max(responses[i], events[i]));
        }
    }
    return duplicates;
}
/** Parse a Codex rollout JSONL transcript. See `duplicateMessageLines` for how response items and event_msg mirrors are joined. */
export function parseCodexRollout(text) {
    const builder = new ConversationBuilder();
    let sourceSessionId;
    let title;
    let cwd;
    const rows = readRolloutLines(text);
    const duplicates = duplicateMessageLines(rows);
    for (const { number: recordNumber, line, record } of rows) {
        if (!record) {
            builder.quarantineRecord(recordNumber, line, 'invalid_json');
            continue;
        }
        switch (record.type) {
            case 'session_meta': {
                const payload = record.payload;
                if (!isRecord(payload)) {
                    builder.quarantineRecord(recordNumber, line, 'missing_fields');
                    break;
                }
                // Kept as written, like the Claude session id: see claude.ts.
                if (typeof payload.id === 'string')
                    sourceSessionId = payload.id;
                if (typeof payload.cwd === 'string')
                    cwd = builder.redact(payload.cwd);
                if (typeof payload.title === 'string' && payload.title.trim())
                    title = builder.redact(payload.title).trim();
                builder.mapped++;
                break;
            }
            case 'response_item': {
                const payload = record.payload;
                if (!isRecord(payload) || typeof payload.type !== 'string') {
                    builder.quarantineRecord(recordNumber, line, 'missing_fields');
                    break;
                }
                builder.mapped++;
                switch (payload.type) {
                    case 'message': {
                        // Developer and system prompts are provider framing, not conversation. A mirrored message is emitted once,
                        // and a response item with no event_msg counterpart still contributes its turn.
                        const message = responseMessage(record);
                        if (message && !duplicates.has(recordNumber))
                            builder.pushMessage(message.role, message.text);
                        break;
                    }
                    case 'reasoning':
                        // Model-internal reasoning is never imported.
                        break;
                    case 'function_call':
                    case 'custom_tool_call': {
                        const name = builder.redact(typeof payload.name === 'string' ? payload.name : 'tool');
                        const argsText = payload.type === 'function_call'
                            ? summarizeArguments(payload.arguments, (text) => builder.redact(text))
                            : builder.redact(String(payload.input ?? ''));
                        const summary = boundEvidence(argsText);
                        builder.addEvidence(summary ? `$ ${name} ${summary}` : `$ ${name}`);
                        break;
                    }
                    case 'function_call_output':
                    case 'custom_tool_call_output': {
                        const output = isRecord(payload.output)
                            ? redactJsonEvidence(payload.output, (text) => builder.redact(text))
                            : typeof payload.output === 'string'
                                ? builder.redact(payload.output)
                                : Array.isArray(payload.output)
                                    ? builder.redact(textFromContent(payload.output))
                                    : '';
                        const summary = boundEvidence(output);
                        if (summary)
                            builder.addEvidence(`→ ${summary}`);
                        break;
                    }
                    case 'local_shell_call': {
                        const action = isRecord(payload.action) ? payload.action : undefined;
                        const command = action && Array.isArray(action.command) ? action.command.join(' ') : '';
                        const summary = boundEvidence(builder.redact(command));
                        builder.addEvidence(summary ? `$ ${summary}` : '$ shell');
                        break;
                    }
                    case 'web_search_call':
                        builder.addEvidence('[web search]');
                        break;
                    case 'ghost_snapshot':
                    case 'compaction':
                        // Workspace snapshots and compaction state are provider bookkeeping, not conversation.
                        break;
                    default:
                        builder.mapped--;
                        builder.quarantineRecord(recordNumber, line, 'unknown_record');
                }
                break;
            }
            case 'event_msg': {
                const payload = record.payload;
                if (!isRecord(payload) || typeof payload.type !== 'string') {
                    builder.quarantineRecord(recordNumber, line, 'missing_fields');
                    break;
                }
                switch (payload.type) {
                    case 'user_message':
                    case 'agent_message': {
                        builder.mapped++;
                        const message = eventMessage(payload);
                        if (message && !duplicates.has(recordNumber))
                            builder.pushMessage(message.role, message.text);
                        break;
                    }
                    case 'agent_reasoning':
                    case 'agent_reasoning_delta':
                    case 'agent_reasoning_raw_content':
                    case 'agent_reasoning_raw_content_delta':
                    case 'agent_reasoning_section_break':
                    case 'token_count':
                    case 'task_started':
                    case 'task_complete':
                    case 'turn_aborted':
                    case 'context_compacted':
                    case 'exec_command_begin':
                    case 'exec_command_output_delta':
                    case 'exec_command_end':
                    case 'patch_apply_begin':
                    case 'patch_apply_end':
                    case 'mcp_tool_call_begin':
                    case 'mcp_tool_call_end':
                    case 'web_search_end':
                    case 'view_image_tool_call':
                    case 'turn_diff':
                    case 'plan_update':
                    case 'background_event':
                    case 'stream_error':
                        builder.mapped++;
                        break;
                    default:
                        builder.quarantineRecord(recordNumber, line, 'unknown_record');
                }
                break;
            }
            case 'turn_context':
            case 'world_state':
            case 'compacted':
                builder.mapped++;
                break;
            default:
                builder.quarantineRecord(recordNumber, line, 'unknown_record');
        }
    }
    return {
        conversation: {
            provider: 'codex',
            format: 'codex-rollout-jsonl',
            ...(sourceSessionId ? { sourceSessionId } : {}),
            ...(title ? { title } : {}),
            ...(cwd ? { cwd } : {}),
            messages: builder.finish(),
        },
        quarantine: builder.quarantine,
        quarantined: builder.quarantined,
        mapped: builder.mapped,
        redactions: builder.redactions,
    };
}
