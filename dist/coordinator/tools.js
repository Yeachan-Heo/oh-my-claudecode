import { readHostAgents } from './agents.js';
import { startSession, stopSession } from './start.js';
import { readEvents, watchEvents } from './events.js';
import { readTail, readTurn, registerSession, sendPrompt, waitTurn } from './turns.js';
import { decidePermission, listPermissionRequests, listQuestions, submitAnswer } from './gates.js';
import { readArtifacts, reportStatus } from './artifacts.js';
import { delegateExecute, delegatePlan } from './delegate.js';
import { isCoordinatorKey } from '../../scripts/lib/coordinator-events.mjs';
import { CoordinatorError, failResult, failureFrom, okResult } from './envelope.js';
import { findEntry, readRegistry } from './registry.js';
const WAIT_DEFAULT_MS = 300_000;
const WAIT_MAX_MS = 3_600_000;
const SESSION_PROP = { type: 'string', description: 'Session: the registry key, the short id, or the full session id' };
const starterOf = (env) => env.OMC_JEV_SESSION_STARTER?.trim() || 'claude';
function requireString(args, name) {
    const value = args[name];
    if (typeof value !== 'string' || value.trim() === '')
        throw new CoordinatorError(`${name}_required`, `${name} is required`);
    return value;
}
function numberArg(args, name, fallback, max) {
    const value = args[name];
    if (value === undefined)
        return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        throw new CoordinatorError(`${name}_invalid`, `${name} must be a number of 0 or more`);
    return Math.min(Math.floor(value), max);
}
/** The event-log key of a session: its registry key, or a key the caller names that the registry does not hold (a hook's key). */
function sessionKeyOf(session) {
    const entry = findEntry(readRegistry(), session);
    if (entry)
        return entry.key;
    if (isCoordinatorKey(session))
        return session;
    throw new CoordinatorError('session_not_found', `no registered session ${session}`);
}
function findHostRow(rows, session) {
    return rows.find((row) => row.id === session || row.sessionId === session);
}
function registeredFlag(entries, row) {
    return findEntry(entries, String(row.id ?? '')) !== undefined || (row.sessionId !== undefined && findEntry(entries, String(row.sessionId)) !== undefined);
}
const SPECS = {
    list_sessions: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_list_sessions',
            description: 'List the sessions the host reports (claude agents --json). `registered` tells whether the coordinator knows the session.',
            inputSchema: { type: 'object', properties: {} },
        },
        handler: (_args, env) => {
            const rows = readHostAgents(starterOf(env), env);
            const entries = readRegistry();
            return { sessions: rows.map((row) => ({ ...row, registered: registeredFlag(entries, row) })) };
        },
    },
    read_status: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_read_status',
            description: 'Read one session: its host row and whether the coordinator knows it.',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP }, required: ['session'] },
        },
        handler: (args, env) => {
            const session = requireString(args, 'session');
            // The registry key of a started session is a random key, not the host id: the registry entry maps it to the host row.
            const entry = findEntry(readRegistry(), session);
            const rows = readHostAgents(starterOf(env), env);
            const row = entry
                ? rows.find((item) => (entry.id !== null && item.id === entry.id) || (entry.sessionId !== null && item.sessionId === entry.sessionId))
                : findHostRow(rows, session);
            if (!row)
                throw new CoordinatorError('session_not_found', `no session ${session} on the host`);
            const entries = readRegistry();
            return { session: { ...row, registered: registeredFlag(entries, row) } };
        },
    },
    start_session: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_start_session',
            description: 'Start a background session in a directory under OMC_COORDINATOR_MCP_ROOTS. Needs a prompt; the permission mode is one of default, acceptEdits, plan, auto, dontAsk.',
            inputSchema: {
                type: 'object',
                properties: {
                    cwd: { type: 'string', description: 'Absolute directory under an allowed root' },
                    prompt: { type: 'string', description: 'The first prompt (required)' },
                    name: { type: 'string', description: 'Session name' },
                    model: { type: 'string', description: 'Model for the session' },
                    profile: { type: 'string', description: 'Named model profile (sets OMC_MODEL_PROFILE and its main model)' },
                    permission_mode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'] },
                    deny_instead_of_prompting: { type: 'boolean', description: 'Deny permission prompts instead of waiting for a decision' },
                    idempotency_key: { type: 'string', description: 'A repeated call with this key returns the same session' },
                    worktree: { description: 'true for a generated git worktree, or the worktree name' },
                },
                required: ['cwd', 'prompt'],
            },
        },
        handler: (args, env) => {
            if (typeof args.prompt === 'string' && /^[/!]/.test(args.prompt.trimStart())) {
                throw new CoordinatorError('prompt_not_allowed', 'a prompt that starts with / or ! is a command of the host, not a message: it is not started');
            }
            return startSession(args, env);
        },
    },
    stop_session: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_stop_session',
            description: 'Stop a registered session (claude stop <short id>).',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP }, required: ['session'] },
        },
        handler: (args, env) => stopSession(requireString(args, 'session'), env),
    },
    read_events: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_read_events',
            description: 'Read the event log of a session after a sequence number (seq is the row number).',
            inputSchema: {
                type: 'object',
                properties: {
                    session: SESSION_PROP,
                    after_seq: { type: 'number', description: 'Rows after this sequence number (default 0)' },
                    limit: { type: 'number', description: 'At most this many rows (default 100, max 500)' },
                },
                required: ['session'],
            },
        },
        handler: (args) => {
            const key = sessionKeyOf(requireString(args, 'session'));
            return { events: readEvents(key, numberArg(args, 'after_seq', 0, Number.MAX_SAFE_INTEGER), numberArg(args, 'limit', 100, 500)) };
        },
    },
    watch_events: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_watch_events',
            description: 'Wait for the first event after a sequence number; returns at once with rows, or with timed_out after timeout_ms.',
            inputSchema: {
                type: 'object',
                properties: {
                    session: SESSION_PROP,
                    after_seq: { type: 'number', description: 'Wait for rows after this sequence number (default 0)' },
                    timeout_ms: { type: 'number', description: 'Wait at most this long (default 30000, max 3600000)' },
                },
                required: ['session'],
            },
        },
        handler: (args) => {
            const key = sessionKeyOf(requireString(args, 'session'));
            return watchEvents(key, numberArg(args, 'after_seq', 0, Number.MAX_SAFE_INTEGER), numberArg(args, 'timeout_ms', 30_000, 3_600_000));
        },
    },
    send_prompt: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_send_prompt',
            description: 'Send a prompt to an idle session (state done). A prompt starting with / or ! is refused. Returns after_seq: pass it to wait_turn as after_seq.',
            inputSchema: {
                type: 'object',
                properties: {
                    session: SESSION_PROP,
                    prompt: { type: 'string', description: 'The message (not a host command)' },
                    on_fork: { type: 'string', enum: ['adopt', 'stop'], description: 'When the host continues as a copy: adopt the copy (default) or stop it and fail' },
                },
                required: ['session', 'prompt'],
            },
        },
        handler: (args, env) => sendPrompt(args, env),
    },
    wait_turn: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_wait_turn',
            description: 'Wait for the end of a turn after after_seq: completed (turn_completed and state done), blocked (state blocked), or timed_out.',
            inputSchema: {
                type: 'object',
                properties: {
                    session: SESSION_PROP,
                    after_seq: { type: 'number', description: 'The after_seq from send_prompt or delegate' },
                    timeout_ms: { type: 'number', description: 'Wait at most this long (default 300000, max 3600000)' },
                },
                required: ['session'],
            },
        },
        handler: (args, env) => waitTurn(args, env, numberArg(args, 'after_seq', 0, Number.MAX_SAFE_INTEGER), numberArg(args, 'timeout_ms', WAIT_DEFAULT_MS, WAIT_MAX_MS)),
    },
    read_turn: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_read_turn',
            description: 'Read the text of a completed turn by its turn_id.',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP, turn_id: { type: 'number' } }, required: ['session', 'turn_id'] },
        },
        handler: (args) => readTurn(args),
    },
    read_tail: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_read_tail',
            description: 'Read the last lines of the session log (claude logs), secrets masked, at most 64 KiB.',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP, lines: { type: 'number', description: 'Last lines to return (default 50)' } }, required: ['session'] },
        },
        handler: (args, env) => readTail(args, env),
    },
    register_session: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_register_session',
            description: 'Add a session that is already on the host to the registry, by its session id. Needs coordinator.enabled. Such a session has no approval gates.',
            inputSchema: { type: 'object', properties: { session_id: { type: 'string', description: 'The full session id from claude agents --json' } }, required: ['session_id'] },
        },
        handler: (args, env) => registerSession(args, env),
    },
    list_questions: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_list_questions',
            description: 'List the questions a session asked (AskUserQuestion) that no one has answered yet.',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP }, required: ['session'] },
        },
        handler: (args) => listQuestions(requireString(args, 'session')),
    },
    submit_answer: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_submit_answer',
            description: 'Answer an open question: answers maps each question text to a label from its option list. Answered once; a late answer is question_expired.',
            inputSchema: {
                type: 'object',
                properties: {
                    question_id: { type: 'string' },
                    answers: { type: 'object', description: 'Question text to label (an array for multi-select questions)' },
                },
                required: ['question_id', 'answers'],
            },
        },
        handler: (args) => submitAnswer(args),
    },
    list_permission_requests: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_list_permission_requests',
            description: 'List the permission requests of a session that are still open (the tool input is masked).',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP }, required: ['session'] },
        },
        handler: (args) => listPermissionRequests(requireString(args, 'session')),
    },
    decide_permission: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_decide_permission',
            description: 'Allow or deny an open permission request; deny may carry a message for the host. Decided once; a late decision is permission_expired.',
            inputSchema: {
                type: 'object',
                properties: {
                    request_id: { type: 'string' },
                    decision: { type: 'string', enum: ['allow', 'deny'] },
                    message: { type: 'string', description: 'Why it was denied (deny only)' },
                },
                required: ['request_id', 'decision'],
            },
        },
        handler: (args) => decidePermission(args),
    },
    read_artifacts: {
        kind: 'read',
        definition: {
            name: 'omc_coordinator_read_artifacts',
            description: 'List the artifacts and plans of a session (no path), or read one file under artifacts or plans (path, relative, at most 256 KiB).',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP, path: { type: 'string', description: 'For example plans/plan.md' } }, required: ['session'] },
        },
        handler: (args) => readArtifacts(requireString(args, 'session'), typeof args.path === 'string' ? args.path : undefined),
    },
    report_status: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_report_status',
            description: 'Write a status note from the controller into the session event log.',
            inputSchema: { type: 'object', properties: { session: SESSION_PROP, note: { type: 'string' } }, required: ['session', 'note'] },
        },
        handler: (args) => reportStatus(requireString(args, 'session'), args.note),
    },
    delegate_plan: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_delegate_plan',
            description: 'Start a session that plans a task with the ralplan command (its first prompt is /oh-my-claudecode:ralplan <task>).',
            inputSchema: {
                type: 'object',
                properties: {
                    cwd: { type: 'string', description: 'Absolute directory under an allowed root' },
                    task: { type: 'string', description: 'What to plan' },
                    permission_mode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'] },
                },
                required: ['cwd', 'task'],
            },
        },
        handler: (args, env) => delegatePlan(args, env),
    },
    delegate_execute: {
        kind: 'change',
        definition: {
            name: 'omc_coordinator_delegate_execute',
            description: 'Start a session that carries out a plan file (relative to its artifacts or plans directory).',
            inputSchema: {
                type: 'object',
                properties: {
                    cwd: { type: 'string', description: 'Absolute directory under an allowed root' },
                    plan_path: { type: 'string', description: 'For example plans/cache.md' },
                    permission_mode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'] },
                },
                required: ['cwd', 'plan_path'],
            },
        },
        handler: (args, env) => delegateExecute(args, env),
    },
};
/** Short names of the tools whose effect changes state; they need OMC_COORDINATOR_MCP_MUTATIONS=1. */
export const CHANGE_TOOL_NAMES = [
    'start_session',
    'stop_session',
    'send_prompt',
    'submit_answer',
    'decide_permission',
    'report_status',
    'register_session',
    'delegate_plan',
    'delegate_execute',
];
const toolName = (key) => SPECS[key]?.definition.name ?? key;
/** The tools to list. Change tools are listed only with mutations enabled. */
export function coordinatorToolDefinitions({ mutations }) {
    return Object.values(SPECS)
        .filter((spec) => spec.kind === 'read' || mutations)
        .map((spec) => spec.definition);
}
/** Runs one tool by its short name (list_sessions) or its listed name (omc_coordinator_list_sessions). Never throws. */
export async function callCoordinatorTool(name, args = {}, options = {}) {
    const env = options.env ?? process.env;
    const key = Object.keys(SPECS).find((candidate) => candidate === name || toolName(candidate) === name)
        ?? CHANGE_TOOL_NAMES.find((candidate) => candidate === name || `omc_coordinator_${candidate}` === name);
    const operation = key ?? name;
    const mutations = options.mutations ?? env.OMC_COORDINATOR_MCP_MUTATIONS === '1';
    if (key && CHANGE_TOOL_NAMES.includes(key) && !mutations) {
        return failResult(operation, 'mutations_disabled', 'this tool changes state; set OMC_COORDINATOR_MCP_MUTATIONS=1 to use it');
    }
    const spec = SPECS[key ?? ''];
    if (!spec)
        return failResult(operation, 'unknown_tool', `unknown tool ${name}`);
    try {
        return okResult(operation, await spec.handler(args, env));
    }
    catch (error) {
        return failureFrom(operation, error);
    }
}
