/**
 * Trace Tools - MCP tools for viewing agent flow traces
 *
 * Provides trace_timeline and trace_summary tools for the /trace feature.
 * Reads session replay JSONL files and formats them for display.
 */
import { z } from 'zod';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { readReplayEvents, getReplaySummary, } from '../hooks/subagent-tracker/session-replay.js';
import { readHookTimingEvents } from '../hooks/subagent-tracker/hook-timing-events.js';
import { validateWorkingDirectory, getOmcRoot, } from '../lib/worktree-paths.js';
import { sessionSearchTool } from './session-history-tools.js';
// ============================================================================
// Helpers
// ============================================================================
const REPLAY_PREFIX = 'agent-replay-';
/** Empty result of both tools when no session has a trace file */
const NO_TRACE_SESSIONS_TEXT = 'No trace sessions found. Agent and skill events are recorded automatically during agent execution. Hook and tool events need OMC_TRACE_EVENTS=1 set before the session starts.';
/** Added to an empty result when the session has no hook events */
const NO_HOOK_EVENTS_HINT = 'No hook events were recorded in this session; recording needs OMC_TRACE_EVENTS=1 set before the session starts.';
/**
 * Find the latest session ID from replay files
 */
function findLatestSessionId(directory) {
    const stateDir = join(getOmcRoot(directory), 'state');
    try {
        const files = readdirSync(stateDir)
            .filter(f => f.startsWith(REPLAY_PREFIX) && f.endsWith('.jsonl'))
            .map(f => ({
            name: f,
            sessionId: f.slice(REPLAY_PREFIX.length, -'.jsonl'.length),
            mtime: statSync(join(stateDir, f)).mtimeMs,
        }))
            .sort((a, b) => b.mtime - a.mtime);
        return files.length > 0 ? files[0].sessionId : null;
    }
    catch {
        return null;
    }
}
/**
 * Format event type for display
 */
function formatEventType(event) {
    const map = {
        agent_start: 'AGENT',
        agent_stop: 'AGENT',
        tool_start: 'TOOL',
        tool_end: 'TOOL',
        file_touch: 'FILE',
        intervention: 'INTERVENE',
        error: 'ERROR',
        hook_fire: 'HOOK',
        hook_result: 'HOOK',
        keyword_detected: 'KEYWORD',
        skill_activated: 'SKILL',
        skill_invoked: 'SKILL',
        mode_change: 'MODE',
        tool_error: 'ERROR',
    };
    return (map[event] || event.toUpperCase()).padEnd(9);
}
/**
 * Format a single event into a timeline line
 */
function formatTimelineEvent(event) {
    const time = `${event.t.toFixed(1)}s`.padStart(7);
    const type = formatEventType(event.event);
    let detail = '';
    switch (event.event) {
        case 'agent_start':
            detail = `[${event.agent}] ${event.agent_type || 'unknown'} started`;
            if (event.task)
                detail += ` "${event.task}"`;
            if (event.model)
                detail += ` (${event.model})`;
            break;
        case 'agent_stop':
            if (event.synthetic || event.telemetry_status === 'unmatched_stop') {
                detail = `[${event.agent}] ${event.agent_type || 'untracked-native-fork'} UNTRACKED_STOP`;
                if (event.reason)
                    detail += ` - ${event.reason}`;
            }
            else {
                detail = `[${event.agent}] ${event.agent_type || 'unknown'} ${event.success ? 'completed' : 'FAILED'}`;
                if (event.duration_ms)
                    detail += ` (${(event.duration_ms / 1000).toFixed(1)}s)`;
            }
            break;
        case 'tool_start':
            detail = `[${event.agent}] ${event.tool} started`;
            break;
        case 'tool_end':
            detail = `[${event.agent}] ${event.tool}`;
            if (event.duration_ms)
                detail += ` (${event.duration_ms}ms)`;
            if (event.success === false)
                detail += ' FAILED';
            break;
        case 'file_touch':
            detail = `[${event.agent}] ${event.file}`;
            break;
        case 'intervention':
            detail = `[${event.agent}] ${event.reason}`;
            break;
        case 'error':
            detail = `[${event.agent}] ${event.reason || 'unknown error'}`;
            break;
        case 'hook_fire':
            detail = `${event.hook} fired (${event.hook_event})`;
            break;
        case 'hook_result': {
            detail = `${event.hook} result`;
            const hookParts = [];
            if (event.duration_ms)
                hookParts.push(`${event.duration_ms}ms`);
            if (event.context_injected)
                hookParts.push(`context: ${event.context_length || '?'}B`);
            if (hookParts.length)
                detail += ` (${hookParts.join(', ')})`;
            if (event.success === false)
                detail += ' FAILED';
            break;
        }
        case 'keyword_detected':
            detail = `"${event.keyword}" detected`;
            break;
        case 'skill_activated':
            detail = `${event.skill_name} activated (${event.skill_source})`;
            break;
        case 'skill_invoked':
            detail = `${event.skill_name} invoked (via Skill tool)`;
            break;
        case 'mode_change':
            detail = `${event.mode_from} -> ${event.mode_to}`;
            break;
        case 'tool_error':
            detail = `[${event.agent}] ${event.tool} ${event.error_class}${event.shell_class ? ` (${event.shell_class})` : ''}: ${event.error_excerpt ?? ''}`;
            break;
        default:
            detail = JSON.stringify(event);
    }
    return `${time}  ${type} ${detail}`;
}
/**
 * Filter events by category
 */
function filterEvents(events, filter) {
    if (filter === 'all')
        return events;
    const filterMap = {
        all: [],
        hooks: ['hook_fire', 'hook_result'],
        skills: ['skill_activated', 'skill_invoked'],
        agents: ['agent_start', 'agent_stop'],
        keywords: ['keyword_detected'],
        tools: ['tool_start', 'tool_end'],
        modes: ['mode_change'],
        errors: ['tool_error'],
    };
    const allowed = filterMap[filter];
    if (!allowed)
        return events;
    return events.filter(e => allowed.includes(e.event));
}
// ============================================================================
// Execution Flow Builder
// ============================================================================
/**
 * Build a narrative execution flow from key events (skip tool_start/tool_end noise)
 */
function buildExecutionFlow(events) {
    const flow = [];
    const KEY_EVENTS = new Set([
        'keyword_detected', 'skill_activated', 'skill_invoked',
        'mode_change', 'agent_start', 'agent_stop',
    ]);
    for (const event of events) {
        if (!KEY_EVENTS.has(event.event))
            continue;
        switch (event.event) {
            case 'keyword_detected':
                flow.push(`Keyword "${event.keyword}" detected`);
                break;
            case 'skill_activated':
                flow.push(`${event.skill_name} skill activated (${event.skill_source})`);
                break;
            case 'skill_invoked':
                flow.push(`${event.skill_name} invoked (via Skill tool)`);
                break;
            case 'mode_change':
                flow.push(`Mode: ${event.mode_from} -> ${event.mode_to}`);
                break;
            case 'agent_start': {
                const type = event.agent_type || 'unknown';
                const model = event.model ? `, ${event.model}` : '';
                flow.push(`${type} agent spawned (${event.agent}${model})`);
                break;
            }
            case 'agent_stop': {
                const type = event.agent_type || 'unknown';
                if (event.synthetic || event.telemetry_status === 'unmatched_stop') {
                    flow.push(`${type} agent stop was untracked (${event.agent})`);
                    break;
                }
                const status = event.success ? 'completed' : 'FAILED';
                const dur = event.duration_ms ? ` ${(event.duration_ms / 1000).toFixed(1)}s` : '';
                flow.push(`${type} agent ${status} (${event.agent}${dur})`);
                break;
            }
        }
    }
    return flow;
}
/**
 * Hook timing rows that the timeline shows. 'all' keeps only failed or slow runs; 'hooks' keeps every run,
 * the newest TIMELINE_HOOK_LIMIT of them unless `last` is set. Other filters show none of them.
 */
const TIMELINE_HOOK_LIMIT = 200;
const SLOW_HOOK_MS = 1000;
function timelineHookRuns(hookRuns, filter, hasLast) {
    if (filter === 'all')
        return hookRuns.filter(e => e.success === false || (e.duration_ms ?? 0) >= SLOW_HOOK_MS);
    if (filter === 'hooks')
        return hasLast ? hookRuns : hookRuns.slice(-TIMELINE_HOOK_LIMIT);
    return [];
}
/**
 * Hook timing rows as a Markdown table, most total time first
 */
function hookTimingTable(hookRuns) {
    const stats = new Map();
    for (const run of hookRuns) {
        const name = (run.hook ?? 'unknown').replace(/\|/g, '\\|');
        const ms = run.duration_ms ?? 0;
        const s = stats.get(name) ?? { runs: 0, total: 0, max: 0, failed: 0 };
        s.runs++;
        s.total += ms;
        s.max = Math.max(s.max, ms);
        if (run.success === false)
            s.failed++;
        stats.set(name, s);
    }
    const lines = [
        '| Hook | Runs | Avg (ms) | Max (ms) | Failed |',
        '|------|------|----------|----------|--------|',
    ];
    const rows = [...stats].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]));
    for (const [name, s] of rows) {
        lines.push(`| ${name} | ${s.runs} | ${Math.round(s.total / s.runs)} | ${s.max} | ${s.failed} |`);
    }
    return lines;
}
/**
 * Start time (epoch ms) of a session, from the first replay event
 */
function replayEpochMs(replayEvents) {
    return replayEvents[0]?.epoch_ms;
}
// ============================================================================
// trace_timeline - Chronological event timeline
// ============================================================================
export const traceTimelineTool = {
    name: 'trace_timeline',
    description: 'Show chronological agent flow trace timeline. Displays keywords, skills, agents, and modes in time order. Hook runs and tool calls appear only when OMC_TRACE_EVENTS=1 is set before the session starts; tool errors need OMC_TOOL_ERROR_TRACE=1. Use filter to show specific event types. For details of the current session, use Claude Code\'s /debug.',
    schema: {
        sessionId: z.string().optional().describe('Session ID (auto-detects latest if omitted)'),
        filter: z.enum(['all', 'hooks', 'skills', 'agents', 'keywords', 'tools', 'modes', 'errors']).optional().describe('Filter to show specific event types (default: all)'),
        last: z.number().optional().describe('Limit to last N events'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        const { sessionId: requestedSessionId, filter = 'all', last, workingDirectory } = args;
        try {
            const root = validateWorkingDirectory(workingDirectory);
            const sessionId = requestedSessionId || findLatestSessionId(root);
            if (!sessionId) {
                return {
                    content: [{
                            type: 'text',
                            text: `## Agent Flow Trace\n\n${NO_TRACE_SESSIONS_TEXT}`
                        }]
                };
            }
            const replayEvents = readReplayEvents(root, sessionId);
            const hookRuns = readHookTimingEvents(sessionId, replayEpochMs(replayEvents));
            if (replayEvents.length === 0 && hookRuns.length === 0) {
                return {
                    content: [{
                            type: 'text',
                            text: `## Agent Flow Trace (session: ${sessionId})\n\nNo events recorded for this session.\n\n${NO_HOOK_EVENTS_HINT}`
                        }]
                };
            }
            // Without hook rows the replay order stays exactly as recorded
            const hookTimeline = timelineHookRuns(hookRuns, filter, Boolean(last && last > 0));
            let events = hookTimeline.length === 0
                ? replayEvents
                : [...replayEvents, ...hookTimeline].sort((a, b) => a.t - b.t);
            // Apply filter
            events = filterEvents(events, filter);
            // Apply last limit
            if (last && last > 0 && events.length > last) {
                events = events.slice(-last);
            }
            const duration = events.length > 0
                ? (events[events.length - 1].t - events[0].t).toFixed(1)
                : '0.0';
            const lines = [
                `## Agent Flow Trace (session: ${sessionId})`,
                `Duration: ${duration}s | Events: ${events.length}${filter !== 'all' ? ` | Filter: ${filter}` : ''}`,
                '',
            ];
            if (events.length === 0 && filter === 'hooks') {
                lines.push(NO_HOOK_EVENTS_HINT);
            }
            for (const event of events) {
                lines.push(formatTimelineEvent(event));
            }
            return {
                content: [{
                        type: 'text',
                        text: lines.join('\n')
                    }]
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error reading trace: ${error instanceof Error ? error.message : String(error)}`
                    }]
            };
        }
    }
};
// ============================================================================
// trace_summary - Aggregate statistics
// ============================================================================
export const traceSummaryTool = {
    name: 'trace_summary',
    description: 'Show aggregate statistics for an agent flow trace session. Includes keyword frequencies, skill activations, and mode transitions. Hook stats and tool performance appear only when OMC_TRACE_EVENTS=1 is set before the session starts; tool errors need OMC_TOOL_ERROR_TRACE=1. For details of the current session, use Claude Code\'s /debug.',
    schema: {
        sessionId: z.string().optional().describe('Session ID (auto-detects latest if omitted)'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        const { sessionId: requestedSessionId, workingDirectory } = args;
        try {
            const root = validateWorkingDirectory(workingDirectory);
            const sessionId = requestedSessionId || findLatestSessionId(root);
            if (!sessionId) {
                return {
                    content: [{
                            type: 'text',
                            text: `## Trace Summary\n\n${NO_TRACE_SESSIONS_TEXT}`
                        }]
                };
            }
            const summary = getReplaySummary(root, sessionId);
            const replayEvents = readReplayEvents(root, sessionId);
            // All hook rows count here, not only those the timeline shows
            const hookRuns = readHookTimingEvents(sessionId, replayEpochMs(replayEvents));
            if (summary.total_events === 0 && hookRuns.length === 0) {
                return {
                    content: [{
                            type: 'text',
                            text: `## Trace Summary (session: ${sessionId})\n\nNo events recorded.\n\n${NO_HOOK_EVENTS_HINT}`
                        }]
                };
            }
            const lines = [
                `## Trace Summary (session: ${sessionId})`,
                '',
                `### Overview`,
                `- **Duration:** ${summary.duration_seconds.toFixed(1)}s`,
                `- **Total Events:** ${summary.total_events + hookRuns.length}`,
                `- **Agents:** ${summary.agents_spawned} spawned, ${summary.agents_completed} completed, ${summary.agents_failed} failed${summary.agents_untracked_stops ? `, ${summary.agents_untracked_stops} untracked stop(s)` : ''}`,
                ...(summary.dirty_worktrees
                    ? [`- **Dirty worktrees on stop:** ${summary.dirty_worktrees} agent(s) terminated leaving uncommitted work (issue #3663) — preserve before reset/cleanup; see subagent-tracking state`]
                    : []),
                ...(summary.agent_tokens ?? []).map((tokens) => `- **Tokens:** ${tokens.agent_type} ${tokens.agent}: ${tokens.total_tokens} tokens${tokens.partial ? ' (partial)' : ''}${tokens.token_limit_exceeded ? ' — over OMC_SUBAGENT_TOKEN_LIMIT' : ''}`),
                '',
            ];
            // Agent Activity breakdown
            if (summary.agent_breakdown && summary.agent_breakdown.length > 0) {
                lines.push(`### Agent Activity`);
                lines.push('| Agent | Invocations | Total Time | Model | Avg Duration |');
                lines.push('|-------|-------------|------------|-------|--------------|');
                for (const ab of summary.agent_breakdown) {
                    const totalSec = ab.total_ms > 0 ? `${(ab.total_ms / 1000).toFixed(1)}s` : '-';
                    const avgSec = ab.avg_ms > 0 ? `${(ab.avg_ms / 1000).toFixed(1)}s` : '-';
                    const models = ab.models.length > 0 ? ab.models.join(', ') : '-';
                    lines.push(`| ${ab.type} | ${ab.count} | ${totalSec} | ${models} | ${avgSec} |`);
                }
                if (summary.cycle_count && summary.cycle_pattern) {
                    lines.push(`> ${summary.cycle_count} ${summary.cycle_pattern} cycle(s) detected`);
                }
                lines.push('');
            }
            // Skills Invoked (via Skill tool)
            if (summary.skills_invoked && summary.skills_invoked.length > 0) {
                lines.push(`### Skills Invoked`);
                for (const skill of summary.skills_invoked) {
                    lines.push(`- ${skill}`);
                }
                lines.push('');
            }
            // Skills Activated (via keyword/learned)
            if (summary.skills_activated && summary.skills_activated.length > 0) {
                lines.push(`### Skills Activated`);
                for (const skill of summary.skills_activated) {
                    lines.push(`- ${skill}`);
                }
                lines.push('');
            }
            // Hook stats: hook timing rows when there are any, else the replay hook_fire count
            const hooksFired = hookRuns.length > 0 ? hookRuns.length : summary.hooks_fired;
            if (hooksFired) {
                lines.push(`### Hooks`);
                lines.push(`- **Hooks fired:** ${hooksFired}`);
                if (hookRuns.length > 0) {
                    lines.push(...hookTimingTable(hookRuns));
                }
                lines.push('');
            }
            // Keywords
            if (summary.keywords_detected && summary.keywords_detected.length > 0) {
                lines.push(`### Keywords Detected`);
                for (const kw of summary.keywords_detected) {
                    lines.push(`- ${kw}`);
                }
                lines.push('');
            }
            // Mode transitions
            if (summary.mode_transitions && summary.mode_transitions.length > 0) {
                lines.push(`### Mode Transitions`);
                for (const t of summary.mode_transitions) {
                    lines.push(`- ${t.from} -> ${t.to} (at ${t.at.toFixed(1)}s)`);
                }
                lines.push('');
            }
            // Execution Flow (chronological narrative from events)
            const flowEvents = buildExecutionFlow(replayEvents);
            if (flowEvents.length > 0) {
                lines.push(`### Execution Flow`);
                for (let i = 0; i < flowEvents.length; i++) {
                    lines.push(`${i + 1}. ${flowEvents[i]}`);
                }
                lines.push('');
            }
            // Failed tool calls (tool_error events, OMC_TOOL_ERROR_TRACE=1)
            if (summary.tool_errors) {
                const counts = (record) => Object.entries(record).map(([name, count]) => `${name}: ${count}`).join(', ');
                lines.push(`### Tool Errors`);
                lines.push(`- **Total:** ${summary.tool_errors.total}`);
                lines.push(`- **By class:** ${counts(summary.tool_errors.by_class)}`);
                lines.push(`- **By tool:** ${counts(summary.tool_errors.by_tool)}`);
                lines.push('');
            }
            // Tool summary
            const toolEntries = Object.entries(summary.tool_summary);
            if (toolEntries.length > 0) {
                lines.push(`### Tool Performance`);
                lines.push('| Tool | Calls | Avg (ms) | Max (ms) | Total (ms) |');
                lines.push('|------|-------|----------|----------|------------|');
                for (const [tool, stats] of toolEntries.sort((a, b) => b[1].total_ms - a[1].total_ms)) {
                    lines.push(`| ${tool} | ${stats.count} | ${stats.avg_ms} | ${stats.max_ms} | ${stats.total_ms} |`);
                }
                lines.push('');
            }
            // Bottlenecks
            if (summary.bottlenecks.length > 0) {
                lines.push(`### Bottlenecks (>1s avg)`);
                for (const b of summary.bottlenecks) {
                    lines.push(`- **${b.tool}** by agent \`${b.agent}\`: avg ${b.avg_ms}ms`);
                }
                lines.push('');
            }
            // Files touched
            if (summary.files_touched.length > 0) {
                lines.push(`### Files Touched (${summary.files_touched.length})`);
                for (const f of summary.files_touched.slice(0, 20)) {
                    lines.push(`- ${f}`);
                }
                if (summary.files_touched.length > 20) {
                    lines.push(`- ... and ${summary.files_touched.length - 20} more`);
                }
            }
            return {
                content: [{
                        type: 'text',
                        text: lines.join('\n')
                    }]
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error generating summary: ${error instanceof Error ? error.message : String(error)}`
                    }]
            };
        }
    }
};
/**
 * All trace tools for registration
 */
export const traceTools = [traceTimelineTool, traceSummaryTool, sessionSearchTool];
