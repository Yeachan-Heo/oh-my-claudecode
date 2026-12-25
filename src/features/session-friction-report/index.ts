import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { basename, dirname, join, normalize, relative, resolve, sep } from 'path';
import { createInterface } from 'readline';
import { resolveToWorktreeRoot, validateSessionId, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { listJsonFiles, listSessionArtifacts, sessionIdentity, type SessionTarget } from '../session-artifacts.js';
import { getSessionFile, uniqueSortedTargets, type SessionFile } from '../session-targets.js';
import { redactImportedText } from '../session-import/redact.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { encodeProjectPath, isTruncatedProjectDirectory } from '../../utils/encode-project-path.js';
import { CLAUDE_DEFAULT_CONTEXT_LIMIT } from '../../hooks/preemptive-compaction/constants.js';
import type { SessionFrictionHygiene, SessionFrictionReport, SessionFrictionReportOptions, SessionFrictionSession, SessionFrictionSignal } from './types.js';

const DEFAULT_LIMIT = 10;
const LARGE_MESSAGE_BYTES = 32 * 1024;
const LARGE_LINE_BYTES = 16 * 1024;
const ERROR_RATE_WARN = 0.2;
const IDLE_GAP_WARN_MINUTES = 45;
const HOOK_CHAR_DENSITY_WARN = 0.25;
const HOOK_ATTACHMENT_TYPES = new Set(['hook_additional_context', 'hook_success']);
const IMMATERIAL_RESULT_CHARS = 16;
const ACTION_TARGET_CHARS = 60;
const REPEATED_ACTION_MIN = 3;
const REPEATED_ACTION_LIMIT = 5;
// Edits are the work itself; only the repetition of a command or a search is a friction signal.
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

interface MutableHygiene {
  records: number;
  lineBytes: number;
  hookRecords: number;
  hookBytes: number;
  toolResults: number;
  immaterialResults: number;
  toolUseIds: Set<string>;
  toolUsesWithoutId: number;
  toolResultIds: Set<string>;
  actionCounts: Map<string, { label: string; count: number }>;
}

interface MutableSessionStats {
  sessionId: string;
  projectPath?: string;
  sources: Set<string>;
  firstTimestamp?: string;
  lastTimestamp?: string;
  transcriptBytes: number;
  transcriptLines: number;
  userTurns: number;
  assistantTurns: number;
  toolCalls: number;
  toolResults: number;
  errorResults: number;
  maxLineBytes: number;
  largestMessageBytes: number;
  estimatedContextPercent: number | null;
  contextWindowTokens: number | null;
  inputTokens: number | null;
  maxIdleGapMinutes: number | null;
  replayEvents: number;
  replayAgentsSpawned: number;
  replayAgentsFailed: number;
  replayToolCalls: number;
  replayHooksFired: number;
  hygiene?: MutableHygiene;
}

function parseSinceSpec(since?: string): number | undefined {
  if (!since) return undefined;
  const trimmed = since.trim();
  if (!trimmed) return undefined;
  const durationMatch = trimmed.match(/^(\d+)\s*([mhdw])$/i);
  if (durationMatch) {
    const amount = Number.parseInt(durationMatch[1], 10);
    const unit = durationMatch[2].toLowerCase();
    const multiplierMap: Record<string, number> = {
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
      w: 604_800_000,
    };
    return Date.now() - amount * multiplierMap[unit];
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function getMainRepoRoot(projectRoot: string): string | null {
  try {
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
    const mainRepoRoot = dirname(resolve(projectRoot, gitCommonDir));
    return mainRepoRoot === projectRoot ? null : mainRepoRoot;
  } catch {
    return null;
  }
}

function getClaudeWorktreeParent(projectRoot: string): string | null {
  const marker = `${normalize('/.claude/worktrees/')}`;
  const normalizedRoot = normalize(projectRoot);
  const idx = normalizedRoot.indexOf(marker);
  return idx === -1 ? null : normalizedRoot.slice(0, idx) || null;
}

function isWithinProject(projectPath: string | undefined, projectRoots: string[]): boolean {
  if (!projectPath) return false;
  const normalizedProjectPath = normalize(resolve(projectPath)).replace(/\\/g, '/');
  return projectRoots.some((root) => {
    const normalizedRoot = normalize(resolve(root)).replace(/\\/g, '/');
    return normalizedProjectPath === normalizedRoot || normalizedProjectPath.startsWith(`${normalizedRoot}/`);
  });
}

function buildScopeMode(project: string | undefined): 'current' | 'project' | 'all' {
  if (!project || project === 'current') return 'current';
  if (project === 'all') return 'all';
  return 'project';
}

function matchesProjectFilter(projectPath: string | undefined, projectFilter: string | undefined): boolean {
  if (!projectFilter || projectFilter === 'all') return true;
  if (!projectPath) return false;
  return projectPath.toLowerCase().includes(projectFilter.toLowerCase());
}

function buildTargets(projectRoot: string, projectRoots: string[], scopeMode: 'current' | 'project' | 'all'): SessionTarget[] {
  const claudeDir = getClaudeConfigDir();
  const targets: SessionTarget[] = [];

  if (scopeMode === 'all' || scopeMode === 'project') {
    for (const filePath of listJsonFiles(join(claudeDir, 'projects'))) {
      targets.push({ filePath, sourceType: 'project-transcript' });
    }
    for (const filePath of listJsonFiles(join(claudeDir, 'transcripts'))) {
      targets.push({ filePath, sourceType: 'legacy-transcript' });
    }
  } else {
    for (const encodedRoot of new Set(projectRoots.map(encodeProjectPath))) {
      for (const filePath of listJsonFiles(join(claudeDir, 'projects', encodedRoot))) {
        targets.push({ filePath, sourceType: 'project-transcript' });
      }
    }

    for (const filePath of listJsonFiles(join(claudeDir, 'transcripts'))) {
      targets.push({ filePath, sourceType: 'legacy-transcript' });
    }
  }
  return targets.concat(listSessionArtifacts(projectRoot));
}

function byteLength(value: unknown): number {
  if (value === undefined || value === null) return 0;
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf-8');
}

function getMessageContent(record: Record<string, unknown>): unknown {
  const message = record.message;
  return message && typeof message === 'object' && !Array.isArray(message)
    ? (message as Record<string, unknown>).content
    : undefined;
}

function countToolUse(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((block) => block && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_use').length;
}

function countToolResult(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((block) => block && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_result').length;
}

function isErrorResult(record: Record<string, unknown>): boolean {
  if (record.is_error === true || record.isError === true) return true;
  const content = getMessageContent(record);
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && typeof block === 'object' && ((block as Record<string, unknown>).is_error === true || (block as Record<string, unknown>).isError === true));
}

function timestampOf(record: Record<string, unknown>): string | undefined {
  for (const key of ['timestamp', 'started_at', 'ended_at']) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function updateTimeRange(stats: MutableSessionStats, timestamp?: string): void {
  if (!timestamp || Number.isNaN(Date.parse(timestamp))) return;
  if (!stats.firstTimestamp || Date.parse(timestamp) < Date.parse(stats.firstTimestamp)) stats.firstTimestamp = timestamp;
  if (!stats.lastTimestamp || Date.parse(timestamp) > Date.parse(stats.lastTimestamp)) stats.lastTimestamp = timestamp;
}

function updateIdleGap(stats: MutableSessionStats, previousTimestamp: string | undefined, timestamp: string | undefined): void {
  if (!previousTimestamp || !timestamp) return;
  const previous = Date.parse(previousTimestamp);
  const current = Date.parse(timestamp);
  if (!Number.isFinite(previous) || !Number.isFinite(current) || current < previous) return;
  const gap = Math.round((current - previous) / 60_000);
  stats.maxIdleGapMinutes = Math.max(stats.maxIdleGapMinutes ?? 0, gap);
}

function getStats(map: Map<string, MutableSessionStats>, sessionId: string): MutableSessionStats {
  let stats = map.get(sessionId);
  if (!stats) {
    stats = {
      sessionId,
      sources: new Set(),
      transcriptBytes: 0,
      transcriptLines: 0,
      userTurns: 0,
      assistantTurns: 0,
      toolCalls: 0,
      toolResults: 0,
      errorResults: 0,
      maxLineBytes: 0,
      largestMessageBytes: 0,
      estimatedContextPercent: null,
      contextWindowTokens: null,
      inputTokens: null,
      maxIdleGapMinutes: null,
      replayEvents: 0,
      replayAgentsSpawned: 0,
      replayAgentsFailed: 0,
      replayToolCalls: 0,
      replayHooksFired: 0,
    };
    map.set(sessionId, stats);
  }
  return stats;
}

function updateContextEstimate(stats: MutableSessionStats, record: Record<string, unknown>, sidechain: boolean): void {
  // Subagents share the parent's sessionId but have their own context windows.
  if (sidechain || record.isSidechain === true) return;

  // Try top-level input_tokens and context_window first (legacy format)
  let inputValue = typeof record.input_tokens === 'number' ? record.input_tokens : null;
  let windowValue = typeof record.context_window === 'number' ? record.context_window : null;

  // If top-level tokens not found, read from message.usage (Claude Code format).
  if (inputValue === null) {
    const message = record.message;
    if (message !== null && typeof message === 'object' && message !== undefined) {
      const usage = (message as Record<string, unknown>).usage;
      if (usage !== null && typeof usage === 'object' && usage !== undefined) {
        // With an advisor call the top-level fields are the sum of several model iterations, so the window is that of the last
        // `message` iteration (as tools/diagnostics/compaction_window_drops.py reads it); otherwise the top-level fields.
        const iterations = (usage as Record<string, unknown>).iterations;
        const lastMessage = Array.isArray(iterations)
          ? iterations.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && (item as Record<string, unknown>).type === 'message').at(-1)
          : undefined;
        const usageRecord = lastMessage ?? (usage as Record<string, unknown>);
        const parts = [usageRecord.input_tokens, usageRecord.cache_read_input_tokens, usageRecord.cache_creation_input_tokens]
          .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
        // A usage block without any input count (e.g. output_tokens only) says nothing about the context.
        // A window of 0 is no measurement either (compaction_window_drops.py skips such a call): it must not replace the last estimate.
        const window = parts.reduce((sum, value) => sum + value, 0);
        if (window > 0) inputValue = window;
      }
    }
  }

  // Use CLAUDE_DEFAULT_CONTEXT_LIMIT as the window if not provided
  if (windowValue === null) {
    windowValue = CLAUDE_DEFAULT_CONTEXT_LIMIT;
  }

  if (inputValue !== null && windowValue !== null) {
    stats.inputTokens = inputValue;
    stats.contextWindowTokens = windowValue;
    // Above the assumed window the real window is unknown (a 1M session without the env flag): no estimate,
    // and an earlier record's percent must not stand for the latest one.
    stats.estimatedContextPercent = inputValue <= windowValue ? Math.round((inputValue / windowValue) * 100) : null;
  }
}

function newHygiene(): MutableHygiene {
  return {
    records: 0,
    lineBytes: 0,
    hookRecords: 0,
    hookBytes: 0,
    toolResults: 0,
    immaterialResults: 0,
    toolUseIds: new Set(),
    toolUsesWithoutId: 0,
    toolResultIds: new Set(),
    actionCounts: new Map(),
  };
}

function isHookAttachment(record: Record<string, unknown>): boolean {
  if (record.type !== 'attachment' || !record.attachment || typeof record.attachment !== 'object') return false;
  const type = (record.attachment as Record<string, unknown>).type;
  return typeof type === 'string' && HOOK_ATTACHMENT_TYPES.has(type);
}

// The repetition key is the hash of the full target and its scope, so long commands with a common prefix stay apart. The label
// is the target as it is printed: redacted first (a token in a command must not reach the report), then cut.
function actionOf(block: Record<string, unknown>): { key: string; label: string } | undefined {
  const input = block.input;
  if (typeof block.name !== 'string' || EDIT_TOOLS.has(block.name) || !input || typeof input !== 'object') return undefined;
  const fields = input as Record<string, unknown>;
  const target = [fields.command, fields.file_path, fields.pattern].find((value): value is string => typeof value === 'string');
  if (target === undefined) return undefined;
  const scope = typeof fields.path === 'string' ? fields.path : '';
  const key = createHash('sha256').update(JSON.stringify([block.name, target, scope])).digest('hex');
  const shown = redactImportedText(scope === '' ? target : `${target} in ${scope}`).value.slice(0, ACTION_TARGET_CHARS);
  return { key, label: `${block.name}:${shown}` };
}

function toolResultText(block: Record<string, unknown>): string {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const text = part && typeof part === 'object' ? (part as Record<string, unknown>).text : undefined;
      return typeof text === 'string' ? text : '';
    })
    .join('');
}

function countHygieneBlocks(record: Record<string, unknown>, counters: MutableHygiene): void {
  const content = getMessageContent(record);
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const entry = block as Record<string, unknown>;
    if (entry.type === 'tool_use') {
      if (typeof entry.id === 'string') counters.toolUseIds.add(entry.id);
      else counters.toolUsesWithoutId += 1;
      const action = actionOf(entry);
      if (action === undefined) continue;
      const seen = counters.actionCounts.get(action.key);
      if (seen) seen.count += 1;
      else counters.actionCounts.set(action.key, { label: action.label, count: 1 });
    } else if (entry.type === 'tool_result') {
      counters.toolResults += 1;
      if (typeof entry.tool_use_id === 'string') counters.toolResultIds.add(entry.tool_use_id);
      // Each result is judged by its own flag: a failed sibling in the same record does not make this one material.
      const failed = entry.is_error === true || entry.isError === true;
      if (!failed && toolResultText(entry).trim().length <= IMMATERIAL_RESULT_CHARS) counters.immaterialResults += 1;
    }
  }
}

function recordHygiene(stats: MutableSessionStats, record: Record<string, unknown>, lineBytes: number): void {
  if (!stats.hygiene) stats.hygiene = newHygiene();
  const counters = stats.hygiene;
  counters.records += 1;
  counters.lineBytes += lineBytes;
  if (isHookAttachment(record)) {
    counters.hookRecords += 1;
    counters.hookBytes += lineBytes;
  }
  countHygieneBlocks(record, counters);
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function computeHygiene(counters: MutableHygiene): SessionFrictionHygiene {
  let toolUsesWithResult = 0;
  for (const id of counters.toolUseIds) {
    if (counters.toolResultIds.has(id)) toolUsesWithResult += 1;
  }
  const repeatedActionLabels = Array.from(counters.actionCounts.values(), ({ label, count }) => ({ label, count }))
    .filter((entry) => entry.count >= REPEATED_ACTION_MIN)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, REPEATED_ACTION_LIMIT);
  return {
    records: counters.records,
    hookRecords: counters.hookRecords,
    hookBytes: counters.hookBytes,
    transcriptLineBytes: counters.lineBytes,
    hookEventDensity: ratio(counters.hookRecords, counters.records),
    hookCharDensity: ratio(counters.hookBytes, counters.lineBytes),
    toolResults: counters.toolResults,
    immaterialResults: counters.immaterialResults,
    immaterialDensity: ratio(counters.immaterialResults, counters.toolResults),
    repeatedActionLabels,
    toolUses: counters.toolUseIds.size,
    toolUsesWithoutId: counters.toolUsesWithoutId,
    toolUsesWithResult,
    attributionCoverage: ratio(toolUsesWithResult, counters.toolUseIds.size),
  };
}

function addSignal(signals: SessionFrictionSignal[], severity: SessionFrictionSignal['severity'], code: string, message: string, evidence: SessionFrictionSignal['evidence']): void {
  signals.push({ severity, code, message, evidence });
}

function computeSignals(
  stats: MutableSessionStats,
  hygiene?: SessionFrictionHygiene,
): { score: number; signals: SessionFrictionSignal[] } {
  const signals: SessionFrictionSignal[] = [];
  let score = 0;

  if ((stats.estimatedContextPercent ?? 0) >= 90) {
    score += 35;
    addSignal(signals, 'critical', 'context-critical', 'Estimated context usage is at or above 90%.', { estimatedContextPercent: stats.estimatedContextPercent });
  } else if ((stats.estimatedContextPercent ?? 0) >= 75) {
    score += 20;
    addSignal(signals, 'warn', 'context-high', 'Estimated context usage is above the normal guard threshold.', { estimatedContextPercent: stats.estimatedContextPercent });
  }

  if (stats.largestMessageBytes >= LARGE_MESSAGE_BYTES) {
    score += 15;
    addSignal(signals, 'warn', 'large-message', 'A very large transcript message was observed by size only.', { largestMessageBytes: stats.largestMessageBytes });
  }

  if (stats.maxLineBytes >= LARGE_LINE_BYTES) {
    score += 10;
    addSignal(signals, 'warn', 'large-jsonl-line', 'A large transcript JSONL line may indicate pasted logs or bulky tool output.', { maxLineBytes: stats.maxLineBytes });
  }

  if (stats.toolResults > 0 && stats.errorResults / stats.toolResults >= ERROR_RATE_WARN) {
    score += 20;
    addSignal(signals, 'warn', 'tool-error-rate', 'Tool-result error rate is high enough to create retry friction.', { errorResults: stats.errorResults, toolResults: stats.toolResults });
  }

  if ((stats.maxIdleGapMinutes ?? 0) >= IDLE_GAP_WARN_MINUTES) {
    score += 10;
    addSignal(signals, 'info', 'long-idle-gap', 'A long idle gap may make the session harder to resume.', { maxIdleGapMinutes: stats.maxIdleGapMinutes });
  }

  if (stats.replayAgentsFailed > 0) {
    score += 15;
    addSignal(signals, 'warn', 'agent-failures', 'Replay logs include failed agent completions.', { replayAgentsFailed: stats.replayAgentsFailed });
  }

  if (stats.replayHooksFired > 30) {
    score += 5;
    addSignal(signals, 'info', 'hook-noise', 'Replay logs show frequent hook activity.', { replayHooksFired: stats.replayHooksFired });
  }

  if (hygiene && (hygiene.hookCharDensity ?? 0) > HOOK_CHAR_DENSITY_WARN) {
    addSignal(signals, 'warn', 'hook-context-density', 'Hook-injected context is a large share of the transcript bytes.', { hookCharDensity: hygiene.hookCharDensity });
  }

  if (signals.length === 0) {
    addSignal(signals, 'info', 'no-obvious-friction', 'No obvious friction signal was detected from local metadata.', { transcriptBytes: stats.transcriptBytes, toolCalls: stats.toolCalls });
  }

  return { score: Math.min(100, score), signals };
}

interface ScanFilters {
  sessionId?: string;
  sinceEpoch?: number;
  projectFilter?: string;
  projectRoots?: string[];
  hygiene?: boolean;
}

function recordSession(
  target: SessionTarget,
  record: Record<string, unknown>,
  sessions: Map<string, MutableSessionStats>,
  filters: ScanFilters,
  fileMtime: number,
) {
  const identity = sessionIdentity(target, record);
  if (!identity) return null;
  const { sessionId, projectPath } = identity;
  if (filters.sessionId && sessionId !== filters.sessionId) return null;
  const artifact = target.sourceType === 'omc-session-replay' || target.sourceType === 'omc-session-summary';
  if (filters.projectRoots && (projectPath || artifact) && !isWithinProject(projectPath, filters.projectRoots)) return null;
  if (!matchesProjectFilter(projectPath, filters.projectFilter)) return null;
  const timestamp = timestampOf(record);
  const entryEpoch = timestamp ? Date.parse(timestamp) : fileMtime;
  if (filters.sinceEpoch && Number.isFinite(entryEpoch) && entryEpoch < filters.sinceEpoch) return null;

  const stats = getStats(sessions, sessionId);
  stats.sources.add(target.sourceType);
  if (projectPath && (record.cwd || !stats.projectPath)) stats.projectPath = projectPath;
  updateTimeRange(stats, timestamp);
  return { stats, timestamp };
}

function isIncidentalTranscript(target: SessionFile, projectFilter?: string): boolean {
  if (!projectFilter) return false;
  if (target.sourceType === 'legacy-transcript') return true;
  if (target.sourceType !== 'project-transcript') return false;

  // Before open, the encoded project directory is the only available identity.
  const projects = join(getClaudeConfigDir(), 'projects');
  const [directory] = relative(projects, target.filePath).split(sep);
  // The requested name may be in the omitted suffix.
  if (isTruncatedProjectDirectory(directory)) return false;
  return !matchesProjectFilter(directory, encodeProjectPath(projectFilter));
}

async function scanJsonlTarget(target: SessionFile, sessions: Map<string, MutableSessionStats>, filters: ScanFilters): Promise<void> {
  const sidechainFile = basename(dirname(target.filePath)) === 'subagents';
  const input = createReadStream(target.filePath, { encoding: 'utf-8' });
  const reader = createInterface({ input, crlfDelay: Infinity });
  const lastTimestamps = new Map<string, string>();
  let matched = false;

  try {
    for await (const rawLine of reader) {
      if (!rawLine.trim()) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(rawLine) as Record<string, unknown>;
      } catch {
        continue;
      }

      const session = recordSession(target, record, sessions, filters, target.mtimeMs);
      if (!session) continue;
      matched = true;
      const { stats, timestamp } = session;
      updateIdleGap(stats, lastTimestamps.get(stats.sessionId), timestamp);
      if (timestamp) lastTimestamps.set(stats.sessionId, timestamp);

      const lineBytes = Buffer.byteLength(rawLine, 'utf-8');
      stats.transcriptBytes += lineBytes + 1;
      stats.transcriptLines += 1;
      stats.maxLineBytes = Math.max(stats.maxLineBytes, lineBytes);
      if (filters.hygiene && (target.sourceType === 'project-transcript' || target.sourceType === 'legacy-transcript')) {
        recordHygiene(stats, record, lineBytes);
      }
      stats.largestMessageBytes = Math.max(stats.largestMessageBytes, byteLength(getMessageContent(record)));

      const role = typeof (record.message as Record<string, unknown> | undefined)?.role === 'string'
        ? (record.message as Record<string, unknown>).role
        : typeof record.type === 'string'
          ? record.type
          : undefined;
      if (role === 'user') stats.userTurns += 1;
      if (role === 'assistant') stats.assistantTurns += 1;

      const content = getMessageContent(record);
      stats.toolCalls += countToolUse(content);
      stats.toolResults += countToolResult(content);
      if (isErrorResult(record)) stats.errorResults += 1;
      updateContextEstimate(stats, record, sidechainFile);

      if (target.sourceType === 'omc-session-replay') {
        stats.replayEvents += 1;
        if (record.event === 'agent_start') stats.replayAgentsSpawned += 1;
        if (record.event === 'agent_stop' && record.success === false) stats.replayAgentsFailed += 1;
        if (record.event === 'tool_end') stats.replayToolCalls += 1;
        if (record.event === 'hook_fire') stats.replayHooksFired += 1;
      }
    }
  } catch (error) {
    // Never return partial results for a known match or mask processing errors.
    if (error !== input.errored || matched || !isIncidentalTranscript(target, filters.projectFilter)) throw error;
  } finally {
    reader.close();
  }
}

async function scanJsonTarget(target: SessionTarget | SessionFile, sessions: Map<string, MutableSessionStats>, filters: ScanFilters): Promise<void> {
  let record: Record<string, unknown>;
  try {
    const { readFile } = await import('fs/promises');
    record = JSON.parse(await readFile(target.filePath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return;
  }
  const file = getSessionFile(target);
  const session = recordSession(target, record, sessions, filters, file.mtimeMs);
  if (!session) return;
  session.stats.transcriptBytes += file.size;
  session.stats.transcriptLines += 1;
}

export async function generateSessionFrictionReport(rawOptions: SessionFrictionReportOptions = {}): Promise<SessionFrictionReport> {
  const { report } = await generateSessionFrictionReportWithMatchCount(rawOptions);
  return report;
}

export async function generateSessionFrictionReportWithMatchCount(
  rawOptions: SessionFrictionReportOptions,
): Promise<{ report: SessionFrictionReport; matchingSessions: number }> {
  if (rawOptions.sessionId) validateSessionId(rawOptions.sessionId);
  const limit = Math.max(1, rawOptions.limit ?? DEFAULT_LIMIT);
  const sinceEpoch = parseSinceSpec(rawOptions.since);
  const workingDirectory = validateWorkingDirectory(rawOptions.workingDirectory);
  const currentProjectRoot = resolveToWorktreeRoot(workingDirectory);
  const scopeMode = buildScopeMode(rawOptions.project);
  const literalWorkingDirectory = rawOptions.workingDirectory ? resolve(rawOptions.workingDirectory) : workingDirectory;
  const projectRoots = [currentProjectRoot, literalWorkingDirectory]
    .concat(getMainRepoRoot(currentProjectRoot) ?? [])
    .concat(getClaudeWorktreeParent(currentProjectRoot) ?? [])
    .filter((value, index, arr): value is string => Boolean(value) && arr.indexOf(value) === index);
  const targets = buildTargets(currentProjectRoot, projectRoots, scopeMode);
  const sessions = new Map<string, MutableSessionStats>();

  const hygieneOn = rawOptions.hygiene === true || process.env.OMC_FRICTION_HYGIENE === '1';
  const filters = {
    sessionId: rawOptions.sessionId,
    sinceEpoch,
    projectFilter: scopeMode === 'project' ? rawOptions.project : undefined,
    projectRoots: scopeMode === 'current' ? projectRoots : undefined,
    hygiene: hygieneOn,
  };

  // A lone JSON file needs no sorting. Only read metadata after parsing succeeds.
  if (targets.length === 1 && targets[0].filePath.endsWith('.json')) {
    await scanJsonTarget(targets[0], sessions, filters);
  } else {
    for (const target of uniqueSortedTargets(targets)) {
      if (target.filePath.endsWith('.json')) {
        await scanJsonTarget(target, sessions, filters);
      } else {
        await scanJsonlTarget(target, sessions, filters);
      }
    }
  }

  const matchingSessions = sessions.size;
  const sessionReports: SessionFrictionSession[] = Array.from(sessions.values()).map((stats) => {
    // With no token data, estimatedContextPercent remains null (no fallback to bytes)
    const { hygiene: counters, ...session } = stats;
    const hygiene = counters ? computeHygiene(counters) : undefined;
    const { score, signals } = computeSignals(session, hygiene);
    return {
      ...session,
      sources: Array.from(stats.sources).sort(),
      frictionScore: score,
      signals,
      ...(hygiene ? { hygiene } : {}),
    };
  }).sort((a, b) => {
    if (a.frictionScore !== b.frictionScore) return b.frictionScore - a.frictionScore;
    const aTime = a.lastTimestamp ? Date.parse(a.lastTimestamp) : 0;
    const bTime = b.lastTimestamp ? Date.parse(b.lastTimestamp) : 0;
    return bTime - aTime;
  }).slice(0, limit);

  const criticalSignals = sessionReports.reduce((count, session) => count + session.signals.filter((signal) => signal.severity === 'critical').length, 0);
  const warningSignals = sessionReports.reduce((count, session) => count + session.signals.filter((signal) => signal.severity === 'warn').length, 0);

  const report: SessionFrictionReport = {
    generatedAt: new Date().toISOString(),
    scope: {
      mode: scopeMode,
      project: rawOptions.project,
      workingDirectory: currentProjectRoot,
      since: rawOptions.since,
    },
    privacy: {
      localOnly: true,
      // Hygiene labels quote the start of a tool command, path or pattern after redaction, which does not remove every secret.
      rawContentIncluded: hygieneOn,
      summary: hygieneOn
        ? 'Report uses local transcript/session metadata. With hygiene on, repeated-action labels quote the start of tool commands, paths or patterns after redaction, which does not guarantee that secrets are removed.'
        : 'Report uses local transcript/session metadata only and does not include raw prompt, response, or tool-result content.',
    },
    totals: {
      sessions: sessionReports.length,
      transcriptBytes: sessionReports.reduce((sum, session) => sum + session.transcriptBytes, 0),
      transcriptLines: sessionReports.reduce((sum, session) => sum + session.transcriptLines, 0),
      toolCalls: sessionReports.reduce((sum, session) => sum + session.toolCalls + session.replayToolCalls, 0),
      errorResults: sessionReports.reduce((sum, session) => sum + session.errorResults + session.replayAgentsFailed, 0),
      criticalSignals,
      warningSignals,
    },
    sessions: sessionReports,
  };
  return { report, matchingSessions };
}

export type {
  SessionFrictionHygiene,
  SessionFrictionReport,
  SessionFrictionReportOptions,
  SessionFrictionSession,
  SessionFrictionSignal,
} from './types.js';
