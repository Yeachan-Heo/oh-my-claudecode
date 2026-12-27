/**
 * Session Replay Module
 *
 * Records agent lifecycle events as JSONL for timeline visualization
 * and post-session bottleneck analysis.
 *
 * Events are appended to: .omc/state/agent-replay-{sessionId}.jsonl
 */

import { existsSync, appendFileSync, readFileSync, mkdirSync, statSync, openSync, readSync, closeSync } from 'fs';
import { join } from 'path';
import { getOmcRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';

// ============================================================================
// Types
// ============================================================================

export type ReplayEventType =
  | 'agent_start' | 'agent_stop' | 'tool_start' | 'tool_end'
  | 'file_touch' | 'intervention' | 'error'
  | 'hook_fire' | 'hook_result'
  | 'keyword_detected' | 'skill_activated' | 'skill_invoked'
  | 'mode_change' | 'tool_error';

export interface ReplayEvent {
  /** Seconds since session start */
  t: number;
  /** Session epoch in ms; written on the first event of a replay file only */
  epoch_ms?: number;
  /** Agent ID (short) */
  agent: string;
  /** Agent type (without prefix) */
  agent_type?: string;
  /** Event type */
  event: ReplayEventType;
  /** Event-specific data */
  tool?: string;
  file?: string;
  duration_ms?: number;
  task?: string;
  success?: boolean;
  reason?: string;
  synthetic?: boolean;
  telemetry_status?: "unmatched_stop";
  parent_mode?: string;
  model?: string;
  /** Agent-tool description (unnamed-agent address fallback, #3665). */
  description?: string;
  /** Agent-tool explicit name (authoritative address). */
  name?: string;
  /** Bounded dirty-worktree evidence recorded on abnormal termination (#3663). */
  dirty_worktree?: {
    tracked: number;
    untracked: number;
    ignored: number;
    worktree_root: string;
    truncated: boolean;
  };
  /** Token usage of a stopped agent, from its transcript. */
  tokens?: ReplayTokens;
  /** Set when the token total is above OMC_SUBAGENT_TOKEN_LIMIT. */
  token_limit_exceeded?: boolean;
  /** Hook name (e.g., "keyword-detector") */
  hook?: string;
  /** Claude Code event (e.g., "UserPromptSubmit") */
  hook_event?: string;
  /** Detected keyword */
  keyword?: string;
  /** Activated skill name */
  skill_name?: string;
  /** Skill source */
  skill_source?: string;
  /** Previous mode */
  mode_from?: string;
  /** New mode */
  mode_to?: string;
  /** Whether context was injected */
  context_injected?: boolean;
  /** Injected context size (bytes) */
  context_length?: number;
  /** Class of a failed tool call (tool_error events, scripts/lib/tool-error-class.mjs) */
  error_class?: string;
  /** Subclass of a Bash or PowerShell error from shell-checks (tool_error events) */
  shell_class?: string;
  /** Masked, one-line excerpt of the error text (tool_error events) */
  error_excerpt?: string;
}

export interface AgentBreakdown {
  type: string;
  count: number;
  total_ms: number;
  avg_ms: number;
  models: string[];
}

export interface ReplaySummary {
  session_id: string;
  duration_seconds: number;
  total_events: number;
  agents_spawned: number;
  agents_completed: number;
  agents_failed: number;
  agents_untracked_stops?: number;
  /** Number of agent stops that left a dirty worktree behind (#3663). */
  dirty_worktrees?: number;
  /** Token total of each agent stop that has a transcript total. */
  agent_tokens?: Array<{
    agent: string;
    agent_type: string;
    total_tokens: number;
    partial?: boolean;
    token_limit_exceeded?: boolean;
  }>;
  tool_summary: Record<string, { count: number; total_ms: number; avg_ms: number; max_ms: number }>;
  bottlenecks: Array<{ tool: string; agent: string; avg_ms: number }>;
  timeline_range: { start: number; end: number };
  files_touched: string[];
  hooks_fired?: number;
  keywords_detected?: string[];
  skills_activated?: string[];
  skills_invoked?: string[];
  mode_transitions?: Array<{ from: string; to: string; at: number }>;
  agent_breakdown?: AgentBreakdown[];
  cycle_count?: number;
  cycle_pattern?: string;
  /** Failed tool calls of the session (tool_error events), counted per class and per tool. */
  tool_errors?: {
    total: number;
    by_class: Record<string, number>;
    by_tool: Record<string, number>;
  };
}

// ============================================================================
// Constants
// ============================================================================

const REPLAY_PREFIX = 'agent-replay-';
const MAX_REPLAY_SIZE_BYTES = 5 * 1024 * 1024; // 5MB per session

// Session epoch cache (per session, per process). Hooks run in separate processes,
// so the replay file itself is the durable source (see readSessionEpoch).
const sessionStartTimes = new Map<string, number>();

// ============================================================================
// Core Functions
// ============================================================================

/**
 * Name of a session's replay log. The id is sanitized to prevent path traversal.
 */
export function replayFileName(sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${REPLAY_PREFIX}${safeId}.jsonl`;
}

/**
 * Get the replay file path for a session
 */
export function getReplayFilePath(directory: string, sessionId: string): string {
  const stateDir = join(getOmcRoot(resolveSessionStateAnchor(directory)), 'state');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  return join(stateDir, replayFileName(sessionId));
}

/**
 * Read the session epoch (ms) that the first event of a replay file carries
 */
function readSessionEpoch(filePath: string): number | undefined {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(64);
      const bytes = readSync(fd, head, 0, head.length, 0);
      const match = /^\{"epoch_ms":(\d+)/.exec(head.toString('utf-8', 0, bytes));
      return match ? Number(match[1]) : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Get the session epoch (ms): cached in this process, else read from the replay file
 */
function getSessionStartTime(sessionId: string, filePath: string): number {
  let start = sessionStartTimes.get(sessionId);
  if (start === undefined) {
    start = readSessionEpoch(filePath) ?? Date.now();
    sessionStartTimes.set(sessionId, start);
  }
  return start;
}

/**
 * Append a replay event to the JSONL file
 */
export function appendReplayEvent(
  directory: string,
  sessionId: string,
  event: Omit<ReplayEvent, 't'>
): void {
  try {
    const filePath = getReplayFilePath(directory, sessionId);
    const isFirstEvent = !existsSync(filePath);

    // Check file size limit
    if (!isFirstEvent) {
      try {
        const stats = statSync(filePath);
        if (stats.size > MAX_REPLAY_SIZE_BYTES) return;
      } catch { /* continue */ }
    }

    // The first event of a file records the session epoch for later hook processes
    const epochMs = isFirstEvent ? Date.now() : getSessionStartTime(sessionId, filePath);
    if (isFirstEvent) sessionStartTimes.set(sessionId, epochMs);

    const replayEvent: ReplayEvent = {
      ...(isFirstEvent ? { epoch_ms: epochMs } : {}),
      t: Math.round((Date.now() - epochMs) / 100) / 10, // 0.1s precision
      ...event,
    };

    appendFileSync(filePath, JSON.stringify(replayEvent) + '\n', 'utf-8');
  } catch {
    // Never fail the hook on replay errors
  }
}

// ============================================================================
// Event Helpers
// ============================================================================

/**
 * Record agent start event
 */
export function recordAgentStart(
  directory: string,
  sessionId: string,
  agentId: string,
  agentType: string,
  task?: string,
  parentMode?: string,
  model?: string,
  description?: string,
  name?: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: agentId.substring(0, 7),
    agent_type: agentType.replace('oh-my-claudecode:', ''),
    event: 'agent_start',
    task: task?.substring(0, 100),
    parent_mode: parentMode,
    model,
    description: description?.substring(0, 200),
    name,
  });
}

export interface ReplayTokens {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  /** Sum of the four buckets. */
  total_tokens: number;
  /** The total is a lower bound. */
  partial?: boolean;
}

export interface AgentStopReplayMetadata {
  synthetic?: boolean;
  telemetry_status?: "unmatched_stop";
  reason?: string;
  /** Bounded dirty-worktree evidence (issue #3663). */
  dirty_worktree?: {
    tracked: number;
    untracked: number;
    ignored: number;
    worktree_root: string;
    truncated: boolean;
  };
  tokens?: ReplayTokens;
  token_limit_exceeded?: boolean;
}

/**
 * Record agent stop event
 */
export function recordAgentStop(
  directory: string,
  sessionId: string,
  agentId: string,
  agentType: string,
  success: boolean,
  durationMs?: number,
  metadata?: AgentStopReplayMetadata
): void {
  appendReplayEvent(directory, sessionId, {
    agent: agentId.substring(0, 7),
    agent_type: agentType.replace('oh-my-claudecode:', ''),
    event: 'agent_stop',
    success,
    duration_ms: durationMs,
    synthetic: metadata?.synthetic,
    telemetry_status: metadata?.telemetry_status,
    reason: metadata?.reason,
    dirty_worktree: metadata?.dirty_worktree,
    tokens: metadata?.tokens,
    token_limit_exceeded: metadata?.token_limit_exceeded,
  });
}

/**
 * Record tool execution event
 */
export function recordToolEvent(
  directory: string,
  sessionId: string,
  agentId: string,
  toolName: string,
  eventType: 'tool_start' | 'tool_end',
  durationMs?: number,
  success?: boolean
): void {
  appendReplayEvent(directory, sessionId, {
    agent: agentId.substring(0, 7),
    event: eventType,
    tool: toolName,
    duration_ms: durationMs,
    success,
  });
}

/**
 * Record file touch event
 */
export function recordFileTouch(
  directory: string,
  sessionId: string,
  agentId: string,
  filePath: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: agentId.substring(0, 7),
    event: 'file_touch',
    file: filePath.substring(0, 200),
  });
}

/**
 * Record intervention event
 */
export function recordIntervention(
  directory: string,
  sessionId: string,
  agentId: string,
  reason: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: agentId.substring(0, 7),
    event: 'intervention',
    reason,
  });
}

// ============================================================================
// Analysis Functions
// ============================================================================

/**
 * Read all events from a replay file
 */
export function readReplayEvents(directory: string, sessionId: string): ReplayEvent[] {
  const filePath = getReplayFilePath(directory, sessionId);
  if (!existsSync(filePath)) return [];

  try {
    const content = readFileSync(filePath, 'utf-8');
    return content
      .split('\n')
      .filter(line => line.trim())
      .map(line => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((e): e is ReplayEvent => e !== null);
  } catch {
    return [];
  }
}

/**
 * Detect repeating cycles in an agent type sequence.
 * E.g., [planner, critic, planner, critic] → 2 cycles of "planner/critic"
 * Tries pattern lengths from 2 up to half the sequence length.
 * Opt-in OMC_REPLAY_CYCLE_RECENT_200=1: search only the last 200 entries and try every start
 * offset. Every offset costs O(n^3) in total, so the window keeps a long session from stalling the hook.
 * Default: only patterns that start at the first entry, over the whole sequence (as on dev).
 */
export function detectCycles(fullSequence: string[]): { cycles: number; pattern: string } {
  const recent = process.env.OMC_REPLAY_CYCLE_RECENT_200 === '1';
  const sequence = recent ? fullSequence.slice(-200) : fullSequence;
  if (sequence.length < 2) return { cycles: 0, pattern: '' };

  // Try pattern lengths from 2 to half the sequence
  for (let patLen = 2; patLen <= Math.floor(sequence.length / 2); patLen++) {
    const lastStart = recent ? sequence.length - 2 * patLen : 0;
    for (let start = 0; start <= lastStart; start++) {
      const candidate = sequence.slice(start, start + patLen);
      let fullCycles = 0;

      for (let i = start; i + patLen <= sequence.length; i += patLen) {
        const chunk = sequence.slice(i, i + patLen);
        if (chunk.every((v, idx) => v === candidate[idx])) {
          fullCycles++;
        } else {
          break;
        }
      }

      if (fullCycles >= 2) {
        return {
          cycles: fullCycles,
          pattern: candidate.join('/'),
        };
      }
    }
  }

  return { cycles: 0, pattern: '' };
}

/**
 * Generate a summary of a replay session for bottleneck analysis
 */
export function getReplaySummary(directory: string, sessionId: string): ReplaySummary {
  const events = readReplayEvents(directory, sessionId);

  const summary: ReplaySummary = {
    session_id: sessionId,
    duration_seconds: 0,
    total_events: events.length,
    agents_spawned: 0,
    agents_completed: 0,
    agents_failed: 0,
    tool_summary: Object.create(null),
    bottlenecks: [],
    timeline_range: { start: 0, end: 0 },
    files_touched: [],
  };

  if (events.length === 0) return summary;

  summary.timeline_range.start = events[0].t;
  summary.timeline_range.end = events[events.length - 1].t;
  summary.duration_seconds = summary.timeline_range.end - summary.timeline_range.start;

  const filesSet = new Set<string>();
  // Null-prototype maps: tool and class names come from the replay file and may be e.g. "constructor"
  const toolErrors = {
    total: 0,
    by_class: Object.create(null) as Record<string, number>,
    by_tool: Object.create(null) as Record<string, number>,
  };
  const agentToolTimings = new Map<string, Map<string, number[]>>();
  // Track agent types for breakdown and cycle detection
  const agentTypeStats = new Map<string, { count: number; total_ms: number; models: Set<string> }>();
  const agentTypeSequence: string[] = [];

  for (const event of events) {
    switch (event.event) {
      case 'agent_start':
        summary.agents_spawned++;
        if (event.agent_type) {
          const type = event.agent_type;
          if (!agentTypeStats.has(type)) {
            agentTypeStats.set(type, { count: 0, total_ms: 0, models: new Set() });
          }
          agentTypeStats.get(type)!.count++;
          if (event.model) agentTypeStats.get(type)!.models.add(event.model);
          agentTypeSequence.push(type);
        }
        break;
      case 'agent_stop':
        // B2 (#3663): a dirty worktree implies an abnormal stop by
        // construction (dirty evidence is only attached to abnormal
        // terminations), so a synthetic/unmatched stop carrying dirty
        // evidence must still count toward dirty_worktrees even though it is
        // excluded from completed/failed counters.
        if (event.dirty_worktree) {
          summary.dirty_worktrees = (summary.dirty_worktrees || 0) + 1;
        }
        if (event.tokens) {
          (summary.agent_tokens ??= []).push({
            agent: event.agent,
            agent_type: event.agent_type || "unknown",
            total_tokens: event.tokens.total_tokens,
            ...(event.tokens.partial ? { partial: true } : {}),
            ...(event.token_limit_exceeded ? { token_limit_exceeded: true } : {}),
          });
        }
        if (event.synthetic || event.telemetry_status === 'unmatched_stop') {
          summary.agents_untracked_stops = (summary.agents_untracked_stops || 0) + 1;
          break;
        }
        if (event.success) summary.agents_completed++;
        else summary.agents_failed++;
        if (event.agent_type && event.duration_ms) {
          const stats = agentTypeStats.get(event.agent_type);
          if (stats) stats.total_ms += event.duration_ms;
        }
        break;
      case 'tool_end':
        if (event.tool) {
          if (!summary.tool_summary[event.tool]) {
            summary.tool_summary[event.tool] = { count: 0, total_ms: 0, avg_ms: 0, max_ms: 0 };
          }
          const ts = summary.tool_summary[event.tool];
          ts.count++;
          if (typeof event.duration_ms === 'number') {
            ts.total_ms += event.duration_ms;
            ts.max_ms = Math.max(ts.max_ms, event.duration_ms);
            ts.avg_ms = Math.round(ts.total_ms / ts.count);
          }

          // Track per-agent tool timings for bottleneck analysis
          if (event.agent && typeof event.duration_ms === 'number') {
            if (!agentToolTimings.has(event.agent)) {
              agentToolTimings.set(event.agent, new Map());
            }
            const agentTools = agentToolTimings.get(event.agent)!;
            if (!agentTools.has(event.tool)) {
              agentTools.set(event.tool, []);
            }
            agentTools.get(event.tool)!.push(event.duration_ms);
          }
        }
        break;
      case 'file_touch':
        if (event.file) filesSet.add(event.file);
        break;
      case 'tool_error':
        toolErrors.total++;
        if (event.error_class) toolErrors.by_class[event.error_class] = (toolErrors.by_class[event.error_class] ?? 0) + 1;
        if (event.tool) toolErrors.by_tool[event.tool] = (toolErrors.by_tool[event.tool] ?? 0) + 1;
        break;
      case 'hook_fire':
        if (!summary.hooks_fired) summary.hooks_fired = 0;
        summary.hooks_fired++;
        break;
      case 'keyword_detected':
        if (!summary.keywords_detected) summary.keywords_detected = [];
        if (event.keyword && !summary.keywords_detected.includes(event.keyword)) {
          summary.keywords_detected.push(event.keyword);
        }
        break;
      case 'skill_activated':
        if (!summary.skills_activated) summary.skills_activated = [];
        if (event.skill_name && !summary.skills_activated.includes(event.skill_name)) {
          summary.skills_activated.push(event.skill_name);
        }
        break;
      case 'skill_invoked':
        if (!summary.skills_invoked) summary.skills_invoked = [];
        if (event.skill_name && !summary.skills_invoked.includes(event.skill_name)) {
          summary.skills_invoked.push(event.skill_name);
        }
        break;
      case 'mode_change':
        if (!summary.mode_transitions) summary.mode_transitions = [];
        if (event.mode_from !== undefined && event.mode_to !== undefined) {
          summary.mode_transitions.push({ from: event.mode_from, to: event.mode_to, at: event.t });
        }
        break;
    }
  }

  summary.files_touched = Array.from(filesSet);
  if (toolErrors.total > 0) summary.tool_errors = toolErrors;

  // Build agent breakdown
  if (agentTypeStats.size > 0) {
    summary.agent_breakdown = [];
    for (const [type, stats] of agentTypeStats) {
      summary.agent_breakdown.push({
        type,
        count: stats.count,
        total_ms: stats.total_ms,
        avg_ms: stats.count > 0 ? Math.round(stats.total_ms / stats.count) : 0,
        models: Array.from(stats.models),
      });
    }
    // Sort by count descending
    summary.agent_breakdown.sort((a, b) => b.count - a.count);
  }

  // Detect cycles: alternating agent type patterns (e.g., planner→critic→planner→critic = 2 cycles)
  if (agentTypeSequence.length >= 2) {
    const { cycles, pattern } = detectCycles(agentTypeSequence);
    if (cycles > 0) {
      summary.cycle_count = cycles;
      summary.cycle_pattern = pattern;
    }
  }

  // Find bottlenecks (tool+agent combos with highest avg time, min 2 calls)
  for (const [agent, tools] of agentToolTimings) {
    for (const [tool, durations] of tools) {
      if (durations.length >= 2) {
        const avg = Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
        if (avg > 1000) { // Only flag tools averaging >1s
          summary.bottlenecks.push({ tool, agent, avg_ms: avg });
        }
      }
    }
  }

  // Sort bottlenecks by avg_ms descending
  summary.bottlenecks.sort((a, b) => b.avg_ms - a.avg_ms);

  return summary;
}

/**
 * Reset session start time cache (for testing)
 */
export function resetSessionStartTimes(): void {
  sessionStartTimes.clear();
}
