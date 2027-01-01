#!/usr/bin/env node
import { Buffer } from 'node:buffer';

/**
 * PostToolUse Hook: Verification Reminder System (Node.js)
 * Monitors tool execution and provides contextual guidance
 * Cross-platform: Windows, macOS, Linux
 */

import process from 'node:process';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, appendFileSync, renameSync, unlinkSync } from 'fs';
import { basename, join, dirname, resolve } from 'path';
import { homedir, tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { choiceOf, scoreOf } from './lib/jev-answers.mjs';
import { encodeProjectPath } from './lib/encode-project-path.mjs';
import { downscaledCopyPath, downscaledSourceStateName, imageMaxPx, isDownscaleSource, takeDownscaledSource } from './lib/png-resize.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook, resolveTddRulesRoot } from './lib/state-root.mjs';
import { getGlobalOmcStatePath } from './lib/global-state-root.mjs';
import { isTddWriteCall, isTestCommand, readTddRules, recordTddBackgroundTest, recordTddFields, tddBackgroundOutputPathOfLaunch, tddBackgroundTaskIdOfLaunch, tddFieldsOfBackgroundRead, tddFieldsOfBash, tddFieldsOfBashWrite, tddFieldsOfTaskOutput, tddFieldsOfWrite, tddStateOn, tddTaskOutputFailed, tddTaskOutputStatus, tddTaskOutputTaskId, tddTaskOutputTerminal, tddTestNotRun, TDD_STATE_FILE, TDD_STATE_NAME } from './lib/tdd-guard.mjs';
import { readStdin } from './lib/stdin.mjs';
import { isBackgroundCall } from './lib/background-call.mjs';
import { commandAsWritten, unwrapSecretProxy } from './lib/secret-substitute.mjs';
import { resolveAutoCompactAnchor, resolveContextPercent } from './lib/context-usage.mjs';
import { BOUNDED_GIT_TIMEOUT_MS } from './lib/bounded-git-timeout.mjs';
import { recordJevApplied, recordJevShadow, setJevHookContext, setJevSessionId } from './lib/jev-shadow.mjs';
import { pruningExcerpt } from './lib/jev-private-paths.mjs';
import { atomicWriteFileSync } from './lib/atomic-write.mjs';
import { clearFailureSeriesOnSuccess } from './lib/jev-failure-series.mjs';
import { matchesOmcCliSubcommand } from './lib/omc-cli-match.mjs';
import { initializeRalphStateForSkill } from './lib/ralph-startup.mjs';
import { JEV_POINTS } from './lib/jev-points.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';
import { offRecordMarkedSync } from './lib/off-record-gate.mjs';
import { maskHighConfidenceSecrets } from './lib/jev-mask.mjs';
import { MASKED_WRITE_WARNING, NO_REPLACE, REDACT_BUDGET_MS, appendRedactRows, redactToolResponse, maskedValueOf, withheldToolResponse } from './lib/tool-output-redact.mjs';
import { INLINE_BODY_MAX_CHARS, compressToolOutput, indexOriginal, originalPath, storeOriginal } from './lib/tool-output-compress.mjs';
import { COMPRESS_MIN_SAVED_BYTES, COMPRESS_MIN_SAVED_RATIO, compressedMarker, isCompressedOutput } from './lib/tool-output-cut.mjs';
import { runCommandFilter } from './lib/command-filters/index.mjs';
import { applyCompressRules, claimCompressNotice, loadCompressRules, ruleFilePaths } from './lib/compress-rules.mjs';
import { blockedOutputHint } from './lib/page-recovery-hint.mjs';
import { acceptedTokensOf, autoCompactPercent, fitToBudget, pressureBudgetChars, pressureStaticChars, pressureTextCost, readAcceptedTokens, recordAcceptedTokens, withPressureLock } from './lib/pressure-output.mjs';
import { claimAdvisoryMark, hasSessionFlag, removeSessionMarks, setSessionFlag } from './lib/advisory-marks.mjs';
import { appendSavingsRows, savingsLogPath } from './lib/compress-savings-log.mjs';
import { computerUseEnabled, isComputerTool } from './lib/computer-use.mjs';
import { maskSecretLiterals, maskStoredSecretsWith } from './lib/secret-mask.mjs';
import { loadSecretLiterals, maskedCallData, maskStoredSecretsIn, maskStoredSecretsJson, withheldCallData, withheldResponse } from './lib/secret-literals.mjs';
import { observeComputerResult } from './computer-observe.mjs';
import { appendToolResponseProbe } from './lib/tool-response-probe.mjs';
import { toolPruneMode, toolPruneProjectKey } from './lib/toolprune.mjs';
import { claimForegroundNeed, needReminder, parseNeed, takeSubagentNeeds } from './lib/subagent-need.mjs';
import { contentRulesEnabled, openContentRules, postToolContentDecision, toolResponseTexts } from './lib/content-rules.mjs';
import { clearDeckEntry } from './lib/deck-events.mjs';
import { takePendingRecall } from './lib/recall-bridge.mjs';
import { prWatchInboxText, prWatchRecordOwnComments } from './lib/pr-watch-inbox.mjs';
import { historyPathOf } from './lib/transcript-reader.mjs';
import { advisorEnabled, markAdvisorDelivered, onMainToolCall, peekAdvisorNotes } from './lib/advisor.mjs';

const SKIP_HOOKS = (process.env.OMC_SKIP_HOOKS || '').split(',').map(s => s.trim());

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true). The module is loaded by main() only when the switch is on,
// so with the switch off the messages below are the ones this hook always produced.
let contextText = null;
const HOOK_DISABLED =
  process.env.DISABLE_OMC === '1' ||
  process.env.DISABLE_OMC === 'true' ||
  SKIP_HOOKS.includes('post-tool-use');

const DEFAULT_AGENT_OUTPUT_ANALYSIS_LIMIT = 12_000;
const DEFAULT_AGENT_OUTPUT_SUMMARY_LIMIT = 360;
const DEFAULT_PREEMPTIVE_COOLDOWN_MS = 60_000;

const CONTEXT_PRUNING_QUESTIONS = JEV_POINTS['context-pruning'].variants.script.questionSets[0];

const STALENESS_LABELS = Object.keys(CONTEXT_PRUNING_QUESTIONS.staleness.criteria);

/**
 * Staleness label from a Jev answer. Only a score answer counts; another
 * answer type yields no label, even when it carries a `choice`. A score answer
 * carries only `score` (0 = fresh ... 3 = stale), so it is rounded to the
 * nearest label; a score outside 0..3 or a non-number yields no label. A
 * string `choice` that names one of the labels (case-insensitively) wins.
 */
function stalenessLabelOf(answer) {
  if (answer?.type !== 'score') return undefined;
  const choice = choiceOf(answer);
  if (choice !== undefined && STALENESS_LABELS.includes(choice)) return choice;
  const score = scoreOf(answer, 0, STALENESS_LABELS.length - 1);
  return score === undefined ? undefined : STALENESS_LABELS[Math.round(score)];
}

function readPositiveIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return fallback;

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function readPercentThresholdEnv(name, fallback) {
  const raw = process.env[name];
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  // parseInt('1e2', 10) is 1 and parseInt('85.9', 10) is 85. Either spelling
  // moved the compaction warning to a percent the user did not set.
  if (!/^[+-]?\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

const AGENT_OUTPUT_ANALYSIS_LIMIT = readPositiveIntegerEnv(
  'OMC_AGENT_OUTPUT_ANALYSIS_LIMIT',
  DEFAULT_AGENT_OUTPUT_ANALYSIS_LIMIT,
);
const AGENT_OUTPUT_SUMMARY_LIMIT = readPositiveIntegerEnv(
  'OMC_AGENT_OUTPUT_SUMMARY_LIMIT',
  DEFAULT_AGENT_OUTPUT_SUMMARY_LIMIT,
);
const PREEMPTIVE_WARNING_THRESHOLD_PERCENT = readPercentThresholdEnv(
  'OMC_PREEMPTIVE_COMPACTION_WARNING_PERCENT',
  70,
);
const PREEMPTIVE_CRITICAL_THRESHOLD_PERCENT = readPercentThresholdEnv(
  'OMC_PREEMPTIVE_COMPACTION_CRITICAL_PERCENT',
  90,
);
// Unlike the two percent thresholds above, this value has no clamp downstream:
// `now - lastWarningTime >= NaN` is false, so a malformed override made the
// cooldown never expire and suppressed preemptive warnings for the session.
const PREEMPTIVE_COOLDOWN_MS = readPositiveIntegerEnv(
  'OMC_PREEMPTIVE_COMPACTION_COOLDOWN_MS',
  DEFAULT_PREEMPTIVE_COOLDOWN_MS,
);
const PREEMPTIVE_LARGE_OUTPUT_TOOLS = new Set(['read', 'grep', 'glob', 'bash', 'webfetch', 'task', 'agent', 'taskcreate', 'taskupdate', 'taskoutput']);
const QUIET_LEVEL = getQuietLevel();
const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
// The successful `omc ultragoal record-user-blocker` call, and the session mark it leaves for the AskUserQuestion guard
// (pre-tool-enforcer.mjs, OMC_ULTRAGOAL_ASK_GUARD=1). The mark is read and consumed there.
const ULTRAGOAL_RECORD_BLOCKER_PATTERN = /^ultragoal\s+record-user-blocker(?:\s|$)/;
const ULTRAGOAL_ASK_GUARD_MARK = 'ultragoal-ask-guard.json';

function getQuietLevel() {
  const parsed = Number.parseInt(process.env.OMC_QUIET || '0', 10);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, parsed);
}

/**
 * Resolve the .omc root directory for a given starting directory.
 *
 * Resolution order (mirrors src/lib/worktree-paths.ts getOmcRoot):
 *   1) OMC_STATE_DIR env — log a warning and fall through (full project-id
 *      derivation lives in the TS layer; .mjs scripts use resolveOmcStateRoot
 *      for the async TS-backed path when they need OMC_STATE_DIR honoring).
 *   2) Walk up from startDir looking for a .omc-workspace marker file.
 *      The first directory containing that file is the workspace anchor.
 *   3) git rev-parse --show-toplevel from startDir.
 *   4) Fallback to startDir itself.
 *
 * @param {string} startDir - Directory to resolve from (usually cwd from hook payload)
 * @returns {string} Absolute path to the .omc root directory
 */
function resolveOmcRoot(startDir) {
  const dir = startDir || process.cwd();

  // 1) OMC_STATE_DIR: full project-id derivation is TS-only; warn and fall through.
  if (process.env.OMC_STATE_DIR) {
    process.stderr.write(
      '[omc] OMC_STATE_DIR is set; resolveOmcRoot() falling through to workspace-marker ' +
      'resolution. Use resolveOmcStateRoot() for full OMC_STATE_DIR support.\n'
    );
  }

  // 2) Walk up looking for .omc-workspace marker
  try {
    let cursor = resolve(dir);
    const home = (() => { try { return resolve(homedir()); } catch { return null; } })();
    while (true) {
      if (existsSync(join(cursor, '.omc-workspace'))) {
        return join(cursor, '.omc');
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      if (home && cursor === home) break;
      cursor = parent;
    }
  } catch {
    // walk failed — continue to git fallback
  }

  // 3) git rev-parse --show-toplevel
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
    if (top) return join(top, '.omc');
  } catch {
    // not in a git repo — fall through
  }

  // 4) Fallback to startDir
  return join(dir, '.omc');
}

function clampPercent(percent, fallback) {
  if (!Number.isFinite(percent)) return fallback;
  return Math.min(100, Math.max(1, percent));
}

function getPreemptiveWarningThreshold() {
  return clampPercent(PREEMPTIVE_WARNING_THRESHOLD_PERCENT, 70);
}

function getPreemptiveCriticalThreshold() {
  return clampPercent(PREEMPTIVE_CRITICAL_THRESHOLD_PERCENT, 90);
}

// Get the directory of this script to resolve the dist module
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Try to import notepad functions (may fail if not built)
let addWorkingMemoryEntry = null;
let addPriorityNote = null;
if (!HOOK_DISABLED) {
  try {
    // Literal dist path, checked by scripts/plugin-shipping-surface.mjs.
    const notepadModule = await import(pathToFileURL(join(__dirname, '..', 'dist', 'hooks', 'notepad', 'index.js')).href);
    addWorkingMemoryEntry = notepadModule.addWorkingMemoryEntry;
    addPriorityNote = notepadModule.addPriorityNote;
  } catch {
    // Notepad module not available - remember tags will be silently ignored
  }
}

// Debug logging helper - gated behind OMC_DEBUG env var
const debugLog = (...args) => {
  if (process.env.OMC_DEBUG) console.error('[omc:debug:post-tool-verifier]', ...args);
};

// State file for session tracking
const cfgDir = getClaudeConfigDir();
const STATE_FILE = join(cfgDir, '.session-stats.json');
const MAX_SESSION_STATS = 100;

// Ensure state directory exists
if (!HOOK_DISABLED) {
  try {
    const stateDir = cfgDir;
    if (!existsSync(stateDir)) {
      mkdirSync(stateDir, { recursive: true });
    }
  } catch {}
}

// Maps keyed by ids from the hook payload (session ids, tool names) have no prototype, and an entry is read as an own key only:
// an id such as __proto__, constructor or toString is an entry of its own, and a write never changes Object.prototype.
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function plainMap(value) {
  return Object.assign(Object.create(null), isRecord(value) ? value : {});
}

// The statistics file is read and written by every PostToolUse call without a lock: counting may lose a count under parallel hooks.
// The once-per-session marks are separate files (scripts/lib/advisory-marks.mjs), so they do not depend on this file.

// Load session statistics
function loadStats() {
  try {
    if (existsSync(STATE_FILE)) {
      const stats = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
      const sessions = plainMap(stats.sessions);
      // An entry that is not an object stays as it is: updateStats starts that session afresh, as it did before.
      for (const id of Object.keys(sessions)) {
        if (isRecord(sessions[id])) sessions[id] = { ...sessions[id], tool_counts: plainMap(sessions[id].tool_counts) };
      }
      return { ...stats, sessions };
    }
  } catch (e) {
    debugLog('Failed to load stats:', e.message);
  }
  return { sessions: Object.create(null) };
}

// Save session statistics
function saveStats(stats) {
  const tmpFile = `${STATE_FILE}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmpFile, JSON.stringify(stats, null, 2));
    renameSync(tmpFile, STATE_FILE);
  } catch (e) {
    debugLog('Failed to save stats:', e.message);
    try { unlinkSync(tmpFile); } catch {}
  }
}

// Update stats for this session
function updateStats(toolName, sessionId, projectRoot, agentReminderMain = false) {
  const stats = loadStats();

  if (!Object.hasOwn(stats.sessions, sessionId) || !isRecord(stats.sessions[sessionId])) {
    stats.sessions[sessionId] = {
      tool_counts: Object.create(null),
      last_tool: '',
      total_calls: 0,
      started_at: Math.floor(Date.now() / 1000)
    };
  }

  const session = stats.sessions[sessionId];
  session.tool_counts[toolName] = (Object.hasOwn(session.tool_counts, toolName) ? session.tool_counts[toolName] : 0) + 1;
  session.last_tool = toolName;
  session.total_calls = (session.total_calls || 0) + 1;
  session.updated_at = Math.floor(Date.now() / 1000);
  // Set once: a later call that ran after a `cd` must not move the session to another project.
  if (!session.project && typeof projectRoot === 'string' && projectRoot.length > 0) session.project = projectRoot;
  // The agent reminder (OMC_AGENT_REMINDER=1) counts the main session's own searches; a subagent's calls are not counted.
  if (agentReminderMain && AGENT_REMINDER_SEARCH_TOOLS.has(toolName.toLowerCase())) {
    session.agent_reminder_searches = (session.agent_reminder_searches || 0) + 1;
  }

  const sessionEntries = Object.entries(stats.sessions);
  const dropped = [];
  if (sessionEntries.length > MAX_SESSION_STATS) {
    sessionEntries
      .filter(([id]) => id !== sessionId)
      .sort(([, left], [, right]) =>
        (right?.updated_at || right?.started_at || 0) - (left?.updated_at || left?.started_at || 0)
      )
      .slice(MAX_SESSION_STATS - 1)
      .forEach(([id]) => {
        delete stats.sessions[id];
        dropped.push(id);
      });
  }

  // The statistics go first: a marks directory removed before a failed save would leave the session counted with no marks.
  saveStats(stats);
  // A marks directory that survives this (a failed removal) is left to the age sweep at session start.
  for (const id of dropped) {
    try { removeSessionMarks(cfgDir, id); } catch { /* see above */ }
  }
  return session.tool_counts[toolName];
}

// Repeated successful-tool reminders are guidance for the first call, not once per call: a long session would add the same
// text on every Read/Edit. The first emission per session leaves a mark file (scripts/lib/advisory-marks.mjs); a subagent's mark
// is kept apart by its agent_id, so each of them is shown the reminder once. Without a session id nothing is recorded, so such
// a reminder is shown on every call: a record under a shared placeholder id would hide it from every later session without an id.
// A mark that cannot be written shows the reminder: it repeats rather than hiding a tool result.
function claimAdvisory(sessionId, key, agentId = '') {
  if (!key) return true;
  if (typeof sessionId !== 'string' || sessionId === '') return true;
  try {
    return claimAdvisoryMark(cfgDir, sessionId, agentId, key);
  } catch {
    return true;
  }
}

// Read bash history config (default: enabled)
function getBashHistoryConfig() {
  try {
    const configPath = join(cfgDir, '.omc-config.json');
    if (existsSync(configPath)) {
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      if (config.bashHistory === false) return false;
      if (typeof config.bashHistory === 'object' && config.bashHistory.enabled === false) return false;
    }
  } catch {}
  return true; // Default: enabled
}

// Append command to ~/.bash_history (Unix only - no bash_history on Windows)
function appendToBashHistory(command) {
  if (process.platform === 'win32') return;
  if (!command || typeof command !== 'string') return;

  // Clean command: trim, skip empty, skip if it's just whitespace
  const cleaned = command.trim();
  if (!cleaned) return;

  // Skip internal/meta commands that aren't useful in history
  if (cleaned.startsWith('#')) return;

  try {
    const historyPath = join(homedir(), '.bash_history');
    appendFileSync(historyPath, cleaned + '\n');
  } catch {
    // Silently fail - history is best-effort
  }
}

// Pattern to match Claude Code temp CWD permission errors (false positives on macOS)
// e.g. "zsh:1: permission denied: /var/folders/.../T/claude-abc123-cwd"
const CLAUDE_TEMP_CWD_PATTERN = /zsh:\d+: permission denied:.*\/T\/claude-[a-z0-9]+-cwd/gi;

// Strip Claude Code temp CWD noise before pattern matching
function stripClaudeTempCwdErrors(output) {
  return output.replace(CLAUDE_TEMP_CWD_PATTERN, '');
}

// Pattern matching Claude Code's "Error: Exit code N" prefix line
// Note: no /g flag — module-level regex with /g is stateful (.lastIndex persists across calls)
const CLAUDE_EXIT_CODE_PREFIX = /^Error: Exit code \d+\s*$/m;
// The line Claude Code puts before the output of a failed Bash call. Only this line marks a test run as red from the output: a
// passing run may print `exit code: 1` in a test name or a log line.
const CLAUDE_FAILED_EXIT_LINE = /^Error: Exit code [1-9]\d*\s*$/m;
const QUOTED_SPAN_PATTERN =
  /"[^"\n]{1,400}"|'[^'\n]{1,400}'|“[^”\n]{1,400}”|‘[^’\n]{1,400}’/g;
const NON_ACTIONABLE_ERROR_LINES = [
  /^\s*["']?severity["']?\s*[:=]\s*["']error["']?\s*[,}]?\s*$/i,
  /^\s*["']?totalErrors["']?\s*[:=]\s*0\b.*$/i,
  /^\s*totalErrors\s*[:=]\s*0\b.*$/i,
  /^\s*["']?error["']?\s*:\s*["'][^"']*["']\s*[,}]?\s*$/i,
  /^\s*return\s*\{[^\n]*\berror\s*:\s*["'][^"']*["'][^\n]*\}\s*;?$/i,
];

function stripQuotedSpans(output) {
  return output.replace(QUOTED_SPAN_PATTERN, ' ');
}

function isPytestRunOutput(output) {
  if (!output) return false;

  const cleaned = stripClaudeTempCwdErrors(output);
  const hasPytestHeader =
    /(^|\n)=+\s*test session starts\s*=+/i.test(cleaned) ||
    /(^|\n).*pytest-\d/i.test(cleaned) ||
    /(^|\n)collected\s+\d+\s+items?\b/i.test(cleaned);
  const hasPytestBody =
    /(^|\n)=+\s*short test summary info\s*=+/i.test(cleaned) ||
    /(^|\n)=+\s*failures\s*=+/i.test(cleaned) ||
    /(^|\n)(?:FAILED|ERROR)\s+.+::.+/m.test(cleaned) ||
    /(^|\n)\S+\.py::\S+\s+(?:PASSED|FAILED|ERROR)\b/m.test(cleaned);

  return hasPytestHeader && hasPytestBody;
}

function stripNonActionableErrorContext(output) {
  if (!output) return '';
  return output
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      return !NON_ACTIONABLE_ERROR_LINES.some((pattern) => pattern.test(trimmed));
    })
    .join('\n');
}

/**
 * Detect non-zero exit code with valid stdout (issue #960).
 * Returns true when output has Claude Code's "Error: Exit code N" prefix
 * AND substantial content that doesn't itself indicate real errors.
 * Example: `gh pr checks` exits 8 (pending) but outputs valid CI status.
 */
export function isNonZeroExitWithOutput(output) {
  if (!output) return false;
  const cleaned = stripNonActionableErrorContext(stripClaudeTempCwdErrors(output));

  // Must contain Claude Code's exit code prefix
  if (!CLAUDE_EXIT_CODE_PREFIX.test(cleaned)) return false;

  // Strip exit code prefix line(s) and check remaining content
  const remaining = cleaned.replace(CLAUDE_EXIT_CODE_PREFIX, '').trim();

  // Must have at least one non-empty line of real output
  const contentLines = remaining.split('\n').filter(l => l.trim().length > 0);
  if (contentLines.length === 0) return false;

  // If remaining content has its own error indicators, it's a real failure
  const contentErrorPatterns = [
    /error:/i,
    /failed/i,
    /cannot/i,
    /permission denied/i,
    /command not found/i,
    /no such file/i,
    /fatal:/i,
    /abort/i,
  ];

  return !contentErrorPatterns.some(p => p.test(stripQuotedSpans(remaining)));
}

// Detect failures in Bash output
export function detectBashFailure(output) {
  if (!output) return false;

  const cleaned = stripClaudeTempCwdErrors(output);

  if (isPytestRunOutput(cleaned)) {
    return false;
  }

  const explicitExitPatterns = [
    /(^|\n)Error: Exit code [1-9]\d*(\n|$)/i,
    /(^|\n).*\bexit code:\s*[1-9]\d*\b/i,
    /(^|\n).*\bexit status\s+[1-9]\d*\b/i,
  ];

  if (explicitExitPatterns.some(pattern => pattern.test(cleaned))) {
    return true;
  }

  const linePatterns = [
    /^error:\s+/i,
    /^(?:bash|zsh|sh): .*command not found/i,
    /^(?:bash|zsh|sh): .*no such file/i,
    /^(?:bash|zsh|sh): .*permission denied/i,
    /^(?:rm|cp|mv|cat|chmod|chown|git|node|npm|pnpm|yarn|python|python3|pip|pip3|cargo|go|rustc|docker|ffmpeg): .*permission denied/i,
    /^(?:rm|cp|mv|cat|git|node|npm|pnpm|yarn|python|python3|pip|pip3|cargo|go|rustc|docker|ffmpeg): .*no such file/i,
    /^fatal:\s+/i,
    /^abort(?:ed)?\b/i,
    /^(?:build|command|task|operation) failed\b/i,
  ];

  return cleaned
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .some(line => linePatterns.some(pattern => pattern.test(line)));
}

function tddResponseText(rawResponse, fallbackText) {
  if (typeof rawResponse === 'string') return rawResponse;
  if (!rawResponse || typeof rawResponse !== 'object' || Array.isArray(rawResponse)) return fallbackText;
  const parts = [];
  const visit = (value, depth = 0) => {
    if (typeof value === 'string') {
      if (value) parts.push(value);
      return;
    }
    if (!value || typeof value !== 'object' || depth > 5) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const key of ['stderr', 'error', 'stdout', 'output', 'text', 'message', 'result', 'content', 'file', 'files']) {
      if (!(key in value)) continue;
      const field = value[key];
      if (typeof field === 'string') {
        if (field) parts.push(field);
      } else if (field && typeof field === 'object') {
        visit(field, depth + 1);
      }
    }
  };
  visit(rawResponse);
  return parts.length > 0 ? parts.join('\n') : fallbackText;
}

// Result of a Bash (or background output-file Read) PostToolUse call for the TDD guard: structured Claude Code responses
// carry stdout, stderr and `interrupted`; a failed exit code is inside stderr rather than in one JSON-stringified line.
function tddBashOutcome(rawResponse, fallbackText) {
  const object = rawResponse && typeof rawResponse === 'object' && !Array.isArray(rawResponse) ? rawResponse : null;
  const text = tddResponseText(rawResponse, fallbackText);
  // Read tool output may prefix every line with its line number and an arrow; strip it only for failure matching.
  const failureText = text.replace(/^\s*\d+→/gm, '');
  if (!object) {
    return { interrupted: false, failed: isNonZeroExitWithOutput(failureText) || CLAUDE_FAILED_EXIT_LINE.test(failureText) || hasTestFailureSummary(failureText), text, authoritativeExit: false };
  }
  if (object.interrupted === true || object.is_interrupt === true) {
    return { interrupted: true, failed: false, text, authoritativeExit: false };
  }
  const rawCode = object.exitCode ?? object.exit_code ?? object.exit_status;
  const code = typeof rawCode === 'number' ? rawCode : typeof rawCode === 'string' && /^-?\d+$/.test(rawCode.trim()) ? Number(rawCode) : null;
  const authoritativeExit = code !== null;
  const failed = authoritativeExit
    ? code !== 0
    : object.is_error === true
      || object.isError === true
      || isNonZeroExitWithOutput(failureText)
      || CLAUDE_FAILED_EXIT_LINE.test(failureText)
      || hasTestFailureSummary(failureText)
      || /^(?:Error: )?Exit code [1-9]\d*\s*$/m.test(failureText);
  return { interrupted: false, failed, text, authoritativeExit };
}

// A failed test run, by its runner summary: Jest, Vitest, pytest, Go, TAP, Cargo, dotnet (`Failed!`) and Gradle or Maven (`BUILD FAILED`).
// The foreground result (tddBashOutcome) and the output file of a background run (tddBackgroundReadOutcome) share this list.
const TEST_FAILURE_SUMMARY_PATTERNS = [
  /\b(?:Test Files|Tests?|Spec Files|Test Suites?|Suites?)\s*:?\s*[1-9]\d*\s+failed\b/i,
  /\b[1-9]\d*\s+failed\b[^\n]*\bin\s+\d/i,
  /\b[1-9]\d*\s+errors?\b[^\n]*\bin\s+\d/i,
  /^\s*(?:FAIL|FAILED)\b/m,
  /^\s*not ok\b/m,
  /#\s+fail\s+[1-9]\d*\b/i,
  /\btest result:\s*failed\b/i,
  /\bFailed!(?=\s)/,
  /\bBUILD FAILED\b/,
  /^\s*test\s+.+\s+FAILED\s*$/m,
  /^--- FAIL:/m,
];

function hasTestFailureSummary(text) {
  return TEST_FAILURE_SUMMARY_PATTERNS.some((pattern) => pattern.test(text));
}
const TDD_BACKGROUND_READ_SUCCESS_PATTERNS = [
  /\b(?:Test Files|Tests?|Spec Files|Test Suites?|Suites?)\s*:?\s*\d+\s+passed\b/i,
  /\b\d+\s+(?:passed|passing)\s+in\b/i,
  /\b\d+\s+passing\b/i,
  /\bAll tests passed\b/i,
  /\bBUILD SUCCESS(?:FUL)?\b/,
  /\bPassed!(?=\s)/,
  /^(?:Error: )?Exit code:?\s*0\s*$/m,
];
// A Go `ok <package> <duration>` line is only a per-package summary; multi-package invocations may print it
// while other packages are still running, so tdd-guard decides from the tracked command whether it completes the run.
const TDD_BACKGROUND_GO_PACKAGE_SUCCESS = /^\s*ok\s+\S+\s+(?:\(cached\)|\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|s|m|h)(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|s|m|h))*)(?:\s+\[[^\]]*\])?\s*$/m;
const TDD_BACKGROUND_GO_PACKAGE_SUMMARY = /^\s*(?:ok|\?)\s+\S+/gm;
// Cargo prints one `test result: ok.` summary per test binary; integration/doc targets can still be running after the
// first library summary, so tdd-guard requires invocation completion before accepting these summaries.
const TDD_BACKGROUND_CARGO_SUCCESS = /^\s*test result:\s*ok\..*$/im;
const TDD_BACKGROUND_CARGO_SUMMARY = /^\s*test result:\s*ok\./gim;

// TAP streams individual `ok N - name` lines before the run ends; only a plan/tests footer plus a positive pass
// summary is whole-run completion evidence.
function hasTapSuccessSummary(text) {
  if (!/^\s*#\s*pass\s+[1-9]\d*\b/im.test(text)) return false;
  return /^\s*1\.\.\d+\s*$/m.test(text) || /^\s*#\s*tests?\s+\d+\b/im.test(text);
}

// `go test -json` converts the whole output to JSON events: a package-level Action pass/fail decides the outcome, and the
// number of finished packages (pass, or skip for a package without test files) feeds the multi-package completion rule.
function goJsonPackageEvents(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(trimmed); } catch { continue; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    if (typeof event.Action !== 'string' || typeof event.Package !== 'string') continue;
    if (typeof event.Test === 'string') continue;
    events.push({ action: event.Action, pkg: event.Package });
  }
  return events;
}

function tddBackgroundReadOutcome(rawResponse, fallbackText) {
  const outcome = tddBashOutcome(rawResponse, fallbackText);
  if (outcome.interrupted) return { ...outcome, failed: false, terminal: false };
  if (outcome.authoritativeExit) return { ...outcome, terminal: true };
  const failureText = outcome.text.replace(/^\s*\d+→/gm, '');
  // No test ran (missing script, no test files): the output file is final, but the run is neither red nor green.
  if (tddTestNotRun(failureText)) return { ...outcome, failed: false, terminal: false, goPackageSuccess: false, goPackageCount: 0, cargoResultSuccess: false, cargoResultCount: 0 };
  const jsonEvents = goJsonPackageEvents(failureText);
  if (jsonEvents.length > 0) {
    // `-json` is the only format present: decide from its events, never from text embedded in an Output field.
    if (jsonEvents.some((event) => event.action === 'fail')) return { ...outcome, failed: true, terminal: true };
    const finished = jsonEvents.filter((event) => event.action === 'pass' || event.action === 'skip').length;
    if (finished > 0) {
      return { ...outcome, failed: false, terminal: true, goPackageSuccess: true, goPackageCount: finished, cargoResultSuccess: false, cargoResultCount: 0 };
    }
    return { ...outcome, failed: false, terminal: false, goPackageSuccess: false, goPackageCount: 0, cargoResultSuccess: false, cargoResultCount: 0 };
  }
  if (outcome.failed || hasTestFailureSummary(failureText)) {
    return { ...outcome, failed: true, terminal: true };
  }
  if (TDD_BACKGROUND_READ_SUCCESS_PATTERNS.some((pattern) => pattern.test(failureText)) || hasTapSuccessSummary(failureText)) {
    return { ...outcome, failed: false, terminal: true, goPackageSuccess: false, goPackageCount: 0, cargoResultSuccess: false, cargoResultCount: 0 };
  }
  if (TDD_BACKGROUND_GO_PACKAGE_SUCCESS.test(failureText)) {
    const goPackageCount = (failureText.match(TDD_BACKGROUND_GO_PACKAGE_SUMMARY) ?? []).length;
    return { ...outcome, failed: false, terminal: true, goPackageSuccess: true, goPackageCount, cargoResultSuccess: false, cargoResultCount: 0 };
  }
  if (TDD_BACKGROUND_CARGO_SUCCESS.test(failureText)) {
    const cargoResultCount = (failureText.match(TDD_BACKGROUND_CARGO_SUMMARY) ?? []).length;
    return { ...outcome, failed: false, terminal: true, goPackageSuccess: false, goPackageCount: 0, cargoResultSuccess: true, cargoResultCount };
  }
  return { ...outcome, failed: false, terminal: false, goPackageSuccess: false, goPackageCount: 0, cargoResultSuccess: false, cargoResultCount: 0 };
}

// Completed background-task notifications are shipped inside the session transcript; parse their task ids when
// deciding whether a multi-package Go package summary is the final invocation-level result.
function completedBackgroundTaskIds(data, directory) {
  const transcriptPath = resolveTranscriptPath(data.transcript_path || data.transcriptPath, directory);
  if (!transcriptPath) return null;
  let text;
  try { text = readFileSync(transcriptPath, 'utf-8'); } catch { return null; }
  const ids = new Set();
  for (const match of text.matchAll(/<task-notification(?:\s[^>]*)?>[\s\S]*?<\/task-notification>/g)) {
    const body = match[0];
    const id = /<task[-_]id>\s*([^<\s]+)\s*<\/task[-_]id>/i.exec(body)?.[1];
    const status = /<status>\s*([^<\s]+)\s*<\/status>/i.exec(body)?.[1]?.toLowerCase();
    if (id && status === 'completed') ids.add(id);
  }
  return ids;
}

// A launch announcement may name only its output file; derive a stable mapping key from the output file name.
function taskIdFromBackgroundOutputPath(outputPath) {
  if (typeof outputPath !== 'string' || !outputPath.trim()) return null;
  const name = basename(outputPath.trim());
  if (!name) return null;
  return name.replace(/\.(?:output|out)$/i, '') || name;
}

// Detect whether a tool call was actually backgrounded.
//
// The PostToolUse payload carries the tool's own `tool_input`, and Bash/Task
// expose `run_in_background` — that flag, not the command output, is what
// determines background execution. Substring-matching words like "running" or
// "async" against arbitrary output misreports ordinary foreground calls
// (issue #3578).
export function isBackgroundToolInvocation(toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return false;
  return toolInput.run_in_background === true;
}

// Anchored fallback for the harness's own background-launch announcement.
// Deliberately case-sensitive and anchored to the start of the output: text
// that merely quotes the phrase elsewhere is not a launch (same rule as
// src/hud/transcript.ts). Only the Task family gets this fallback — Bash has
// no equivalent announcement, so it relies on the input flag alone.
export function detectAnnouncedBackgroundLaunch(output) {
  if (typeof output !== 'string') return false;
  return /^(?:Async agent launched|Background task (?:launched|resumed))\b/.test(output.trimStart());
}

function resolveTranscriptPath(transcriptPath, cwd) {
  if (!transcriptPath) return undefined;

  try {
    if (existsSync(transcriptPath)) return transcriptPath;
  } catch {}

  const worktreePattern = /--claude-worktrees-[^/\\]+/;
  if (worktreePattern.test(transcriptPath)) {
    const resolvedPath = transcriptPath.replace(worktreePattern, '');
    try {
      if (existsSync(resolvedPath)) return resolvedPath;
    } catch {}
  }

  const effectiveCwd = cwd || process.cwd();
  try {
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: effectiveCwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();

    const mainRepoRoot = dirname(resolve(effectiveCwd, gitCommonDir));
    const worktreeTop = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: effectiveCwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();

    if (mainRepoRoot !== worktreeTop) {
      const sessionFile = basename(transcriptPath);
      if (sessionFile) {
        const projectsDir = join(getClaudeConfigDir(), 'projects');
        if (existsSync(projectsDir)) {
          const encodedMain = encodeProjectPath(mainRepoRoot);
          const resolvedPath = join(projectsDir, encodedMain, sessionFile);
          if (existsSync(resolvedPath)) return resolvedPath;
        }
      }
    }
  } catch {}

  return transcriptPath;
}


function getPreemptiveCooldownFilePath(directory, sessionId) {
  const cooldownScope =
    sessionId && sessionId !== 'unknown'
      ? `${directory || process.cwd()}::${sessionId}`
      : directory || process.cwd();
  const hash = createHash('sha1').update(cooldownScope).digest('hex');
  const cooldownDir = join(tmpdir(), 'omc-preemptive-compaction');
  mkdirSync(cooldownDir, { recursive: true });
  return join(cooldownDir, `${hash}.json`);
}

function readPreemptiveCooldownState(directory, sessionId) {
  try {
    const filePath = getPreemptiveCooldownFilePath(directory, sessionId);
    if (!existsSync(filePath)) return null;
    const data = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (!data || typeof data !== 'object') return null;
    return {
      lastWarningTime:
        typeof data.lastWarningTime === 'number' ? data.lastWarningTime : 0,
      severity: data.severity === 'critical' ? 'critical' : 'warning',
    };
  } catch {
    return null;
  }
}

function writePreemptiveCooldownState(directory, sessionId, severity, now) {
  writeFileSync(
    getPreemptiveCooldownFilePath(directory, sessionId),
    JSON.stringify({ lastWarningTime: now, severity }),
    { mode: 0o600 },
  );
}

function shouldSuppressPreemptiveWarning(directory, sessionId, severity, now) {
  const cooldownState = readPreemptiveCooldownState(directory, sessionId);
  if (!cooldownState) return false;
  if (now - cooldownState.lastWarningTime >= PREEMPTIVE_COOLDOWN_MS) return false;
  return !(cooldownState.severity === 'warning' && severity === 'critical');
}

function buildPreemptiveContextMessage(percentUsed, severity) {
  if (severity === 'critical') {
    return `[OMC CRITICAL] Context at ${percentUsed}% (critical threshold: ${getPreemptiveCriticalThreshold()}%). Keep tool output minimal, avoid agent fan-out, and save work state to .omc/notepad.md or .omc/state. Keep working; do not stop or ask the user to run /compact.`;
  }

  return `[OMC WARNING] Context at ${percentUsed}% (warning threshold: ${getPreemptiveWarningThreshold()}%). Keep tool output small (read fragments, narrow searches) and save work state to .omc/notepad.md or .omc/state. Keep working; do not stop or ask the user to run /compact.`;
}

async function maybeBuildPreemptiveCompactionMessage(toolName, data, directory, rawData, literals) {
  if (!PREEMPTIVE_LARGE_OUTPUT_TOOLS.has(String(toolName || '').toLowerCase())) {
    return '';
  }

  const percentUsed = await resolveContextPercent(
    data,
    resolveTranscriptPath(data.transcript_path || data.transcriptPath, directory),
    directory,
  );

  const warningThreshold = getPreemptiveWarningThreshold();
  const criticalThreshold = getPreemptiveCriticalThreshold();
  // OMC_JEV_CRITICAL_THRESHOLD_ONLY=1: critical is reserved for the critical threshold, and the hook does not wait for Jev at or above it.
  // Off by default, which keeps the action as the severity.
  const criticalThresholdOnly = process.env.OMC_JEV_CRITICAL_THRESHOLD_ONLY === '1';

  if (percentUsed === null || percentUsed < warningThreshold) {
    return '';
  }

  let action = percentUsed >= criticalThreshold ? 'compact' : 'warn';
  const rawResponse = data.tool_response || data.toolOutput || '';
  const toolResponse = typeof rawResponse === 'string' ? rawResponse : JSON.stringify(rawResponse);
  // The text is the masked result, as the rest of the output is: its first line is the excerpt's text. The call is decided on as it ran
  // (rawData: its raw input and cwd), and the listed paths are hidden in the masked text with the list masked the same way (pruningExcerpt).
  const firstLine = toolResponse.split(/\r?\n/, 1)[0] || '';
  const rawInput = rawData.tool_input || rawData.toolInput || {};
  
  const jevResult = recordJevShadow({
    point: 'context-pruning',
    state: {
      action,
      context_percent: percentUsed,
      candidateCount: 1,
      candidates: [{
        tool: String(toolName || '').toLowerCase(),
        tokens: Math.ceil(toolResponse.length / 4),
        excerpt: pruningExcerpt(firstLine, { tool: toolName, input: rawInput, cwd: rawData.cwd ?? directory }, process.env, literals),
      }],
    },
    questions: CONTEXT_PRUNING_QUESTIONS,
    heuristic: action,
    permissionMode: data.permission_mode,
    // With OMC_JEV_CRITICAL_THRESHOLD_ONLY=1, at or above the critical threshold Jev cannot change the action, so the hook does not wait for it;
    // the call still runs in shadow mode and logs the comparison.
    waitForAnswer: !criticalThresholdOnly || percentUsed < criticalThreshold,
  });
  
  // In active mode, use Jev's action instead of heuristic, but only below the
  // critical threshold: at or above it the hook always emits the critical message.
  // OMC_JEV_APPLIED_LOG: the action Jev changed, written with the message it led to.
  let appliedPruning;
  if (jevResult && jevResult.mode === 'active' && jevResult.answer && percentUsed < criticalThreshold) {
    const label = stalenessLabelOf(jevResult.answer);
    const heuristicAction = action;
    // Map staleness to action: aging -> warn, stale -> compact. A fresh or recent answer keeps the heuristic action: it judges the
    // result that just came in, not how full the context is, so it never silences the warning.
    if (label === 'aging') {
      action = 'warn';
    } else if (label === 'stale') {
      action = 'compact';
    }
    // Otherwise keep the heuristic action
    if (action !== heuristicAction) {
      appliedPruning = { action: { from: heuristicAction, to: action }, staleness: label };
    }
  }

  // Build message based on the computed action
  const now = Date.now();
  const sessionId = data.session_id || data.sessionId || 'unknown';
  // With OMC_JEV_CRITICAL_THRESHOLD_ONLY=1 a Jev "stale" answer below the critical threshold stays a warning.
  const isCritical = criticalThresholdOnly ? percentUsed >= criticalThreshold : action === 'compact';
  const severity = isCritical ? 'critical' : 'warning';

  if (shouldSuppressPreemptiveWarning(directory, sessionId, severity, now)) {
    if (appliedPruning) recordJevApplied('context-pruning', { ...appliedPruning, message: 'suppressed' });
    return '';
  }

  writePreemptiveCooldownState(directory, sessionId, severity, now);
  if (appliedPruning) recordJevApplied('context-pruning', { ...appliedPruning, message: severity });
  return buildPreemptiveContextMessage(percentUsed, severity);
}

function getInvokedSkillName(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  const rawSkill =
    toolInput.skill ||
    toolInput.skill_name ||
    toolInput.skillName ||
    toolInput.command ||
    null;
  if (typeof rawSkill !== 'string' || !rawSkill.trim()) return null;
  const normalized = rawSkill.trim();
  return normalized.includes(':')
    ? normalized.split(':').at(-1).toLowerCase()
    : normalized.toLowerCase();
}

function getSkillInvocationArgs(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  const candidates = [
    toolInput.args,
    toolInput.arguments,
    toolInput.argument,
    toolInput.skill_args,
    toolInput.skillArgs,
    toolInput.prompt,
    toolInput.description,
    toolInput.input,
  ];
  return candidates.find(value => typeof value === 'string' && value.trim().length > 0)?.trim() || '';
}

function isConsensusPlanningSkillInvocation(skillName, toolInput) {
  if (!skillName) return false;
  if (skillName === 'ralplan') return true;
  if (skillName !== 'plan' && skillName !== 'omc-plan') return false;
  return getSkillInvocationArgs(toolInput).toLowerCase().includes('--consensus');
}

function getSkillActiveStatePaths(directory, sessionId) {
  const stateDir = join(resolveOmcRoot(directory), 'state');
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';
  return [
    safeSessionId ? join(stateDir, 'sessions', safeSessionId, 'skill-active-state.json') : null,
    join(stateDir, 'skill-active-state.json'),
  ].filter(Boolean);
}

function readSkillActiveState(directory, sessionId) {
  for (const statePath of getSkillActiveStatePaths(directory, sessionId)) {
    try {
      if (!existsSync(statePath)) continue;
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (state && typeof state === 'object') return state;
    } catch {
      // Ignore malformed or unreadable state; cleanup remains best-effort
    }
  }
  return null;
}

function clearSkillActiveState(directory, sessionId) {
  for (const statePath of getSkillActiveStatePaths(directory, sessionId)) {
    try {
      unlinkSync(statePath);
    } catch {
      // Best-effort cleanup; never fail the hook
    }
  }
}

function getRalplanStatePaths(directory, sessionId) {
  const stateDir = join(resolveOmcRoot(directory), 'state');
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';
  return [
    safeSessionId ? join(stateDir, 'sessions', safeSessionId, 'ralplan-state.json') : null,
    join(stateDir, 'ralplan-state.json'),
  ].filter(Boolean);
}

function deactivateRalplanState(directory, sessionId) {
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';
  const terminalPhases = new Set(['complete', 'completed', 'failed', 'cancelled', 'done']);
  const now = new Date().toISOString();

  for (const statePath of getRalplanStatePaths(directory, sessionId)) {
    try {
      if (!existsSync(statePath)) continue;
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (!state || typeof state !== 'object') continue;
      if (safeSessionId && typeof state.session_id === 'string' && state.session_id !== safeSessionId) {
        continue;
      }
      const currentPhase = typeof state.current_phase === 'string' ? state.current_phase : '';
      const nextPhase = terminalPhases.has(currentPhase.toLowerCase()) ? currentPhase : 'complete';
      writeFileSync(
        statePath,
        JSON.stringify(
          {
            ...state,
            active: false,
            current_phase: nextPhase,
            completed_at: typeof state.completed_at === 'string' ? state.completed_at : now,
            deactivated_reason:
              typeof state.deactivated_reason === 'string'
                ? state.deactivated_reason
                : 'skill_completed',
          },
          null,
          2,
        ),
      );
    } catch {
      // Best-effort cleanup; never fail the hook
    }
  }
}

export function summarizeAgentResult(output, maxChars = AGENT_OUTPUT_SUMMARY_LIMIT) {
  if (!output || typeof output !== 'string') return '';

  const normalized = output
    .replace(/\r/g, '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, 6)
    .join(' | ');

  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 20)).trimEnd()} … [truncated]`;
}

function isAgentDelegationTool(toolName) {
  return typeof toolName === 'string' && /^(?:task|agent)$/i.test(toolName);
}

function clipToolOutputForAnalysis(toolName, output) {
  if (typeof output !== 'string') return { clipped: '', wasTruncated: false };

  const isAgentResultTool = isAgentDelegationTool(toolName) || toolName === 'TaskCreate' || toolName === 'TaskUpdate' || toolName === 'TaskOutput';
  if (!isAgentResultTool || output.length <= AGENT_OUTPUT_ANALYSIS_LIMIT) {
    return { clipped: output, wasTruncated: false };
  }

  return {
    clipped: `${output.slice(0, AGENT_OUTPUT_ANALYSIS_LIMIT)}\n...[agent output truncated by OMC context guard]`,
    wasTruncated: true,
  };
}

// The text of a tool result that <remember> tags are read from: a string as it is; an object only through the text blocks of its
// content, never its prompt or other fields.
function agentResultText(response) {
  if (typeof response === 'string') return response;
  const blocks = isRecord(response) ? contentBlocks(response) : null;
  if (!blocks) return '';
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Agent output is untrusted text: a remember tag is stored with its source and a frame that says so.
function framedAgentText(text, source) {
  return `[untrusted agent output from ${source}]\n${text}`;
}

/**
 * Process <remember> tags from agent output
 * <remember>content</remember> -> Working Memory
 * <remember priority>content</remember> -> Priority Context: the framed note is appended under the user's text;
 * a note that does not fit the section limit goes to MANUAL, so no user text is replaced.
 */
function processRememberTags(output, directory, source) {
  if (!addWorkingMemoryEntry) {
    return; // Notepad module not available
  }
  // Without addPriorityNote (a module built before it) priority notes go to Working Memory instead of being lost.
  const addPriority = addPriorityNote ?? addWorkingMemoryEntry;

  if (!output || !directory) {
    return;
  }

  // Process priority remember tags first
  const priorityRegex = /<remember\s+priority>([\s\S]*?)<\/remember>/gi;
  let match;
  while ((match = priorityRegex.exec(output)) !== null) {
    const content = match[1].trim();
    if (content) {
      try {
        addPriority(directory, framedAgentText(content, source));
      } catch {}
    }
  }

  // Process regular remember tags
  const regularRegex = /<remember>([\s\S]*?)<\/remember>/gi;
  while ((match = regularRegex.exec(output)) !== null) {
    const content = match[1].trim();
    if (content) {
      try {
        addWorkingMemoryEntry(directory, framedAgentText(content, source));
      } catch {}
    }
  }
}

// Detect write failure
// Patterns are tightened to tool-level failure phrases to avoid false positives
// when edited file content contains error-handling code (issue #1005)
export function detectWriteFailure(output) {
  const cleaned = stripQuotedSpans(stripClaudeTempCwdErrors(output));
  const errorPatterns = [
    /\berror:/i,              // "error:" with word boundary — avoids "setError", "console.error"
    /\bfailed to\b/i,        // "failed to write" — avoids "failedOidc", UI strings
    /\bwrite failed\b/i,     // explicit write failure
    /\boperation failed\b/i, // explicit operation failure
    /permission denied/i,    // keep as-is (specific enough)
    /read-only/i,            // keep as-is
    /\bno such file\b/i,     // more specific than "not found"
    /\bdirectory not found\b/i,
  ];

  return errorPatterns.some(pattern => pattern.test(cleaned));
}

// Detect Claude Code's deterministic write/edit success markers so docs or
// serialized tool output containing diagnostic prose do not override success.
export function isClaudeCodeWriteSuccess(output) {
  if (!output) return false;

  const cleaned = stripClaudeTempCwdErrors(output);
  const successPatterns = [
    /(^|\n)The file has been updated successfully\.?(\n|$)/i,
    /(^|\n)The file .+ has been updated successfully\.?(\n|$)/i,
    /(^|\n)File (?:created|written|updated) successfully(?:\s+at:\s*.+)?\.?(\n|$)/i,
    /(^|\n).*file state is current in your context\b.*(\n|$)/i,
  ];

  return successPatterns.some(pattern => pattern.test(cleaned));
}

function extractTextFromKnownToolResponseField(value, depth = 0) {
  if (typeof value === 'string') return [value];
  if (!value || depth > 4) return [];

  if (Array.isArray(value)) {
    return value.flatMap(item => extractTextFromKnownToolResponseField(item, depth + 1));
  }

  if (typeof value !== 'object') return [];

  const textFields = ['text', 'message', 'result', 'output', 'stdout'];
  const texts = [];
  for (const field of textFields) {
    if (typeof value[field] === 'string') {
      texts.push(value[field]);
    }
  }

  if (
    'content' in value &&
    value.content &&
    (Array.isArray(value.content) || typeof value.content === 'object')
  ) {
    texts.push(...extractTextFromKnownToolResponseField(value.content, depth + 1));
  }

  return texts;
}

function isStructuredEnvelopePayloadField(fieldName) {
  return new Set([
    'content',
    'oldstring',
    'newstring',
    'originalfile',
    'structuredpatch',
    'patch',
    'diff',
    'lines',
    'line',
  ]).has(fieldName.toLowerCase());
}

function isStructuredEnvelopeStatusTextField(fieldName) {
  return new Set(['message', 'output', 'stdout', 'stderr', 'text', 'result'])
    .has(fieldName.toLowerCase());
}

function hasExplicitStructuredFailureIndicator(value, depth = 0, fieldName = '') {
  if (!value || typeof value === 'string' || depth > 4) return false;
  if (fieldName && isStructuredEnvelopePayloadField(fieldName)) return false;

  if (Array.isArray(value)) {
    return value.some(item => hasExplicitStructuredFailureIndicator(item, depth + 1, fieldName));
  }

  if (typeof value !== 'object') return false;

  for (const [key, fieldValue] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase();
    if (
      typeof fieldValue === 'string' &&
      isStructuredEnvelopeStatusTextField(key) &&
      detectWriteFailure(fieldValue)
    ) {
      return true;
    }

    if (
      (normalizedKey.includes('error') || normalizedKey.includes('fail')) &&
      fieldValue !== false &&
      fieldValue !== 0 &&
      fieldValue !== null &&
      fieldValue !== undefined &&
      !(typeof fieldValue === 'string' && fieldValue.trim() === '') &&
      !(Array.isArray(fieldValue) && fieldValue.length === 0)
    ) {
      return true;
    }

    if (hasExplicitStructuredFailureIndicator(fieldValue, depth + 1, key)) {
      return true;
    }
  }

  return false;
}

function hasEditEnvelopeSuccess(value, depth = 0) {
  if (!value || typeof value === 'string' || depth > 4) return false;

  if (Array.isArray(value)) {
    return value.some(item => hasEditEnvelopeSuccess(item, depth + 1));
  }

  if (typeof value !== 'object') return false;

  if (hasExplicitStructuredFailureIndicator(value, depth)) return false;

  if (typeof value.filePath === 'string' && Array.isArray(value.structuredPatch)) {
    return true;
  }

  return Object.values(value).some(item => hasEditEnvelopeSuccess(item, depth + 1));
}

function hasWriteEnvelopeSuccess(value, depth = 0) {
  if (!value || typeof value === 'string' || depth > 4) return false;

  if (Array.isArray(value)) {
    return value.some(item => hasWriteEnvelopeSuccess(item, depth + 1));
  }

  if (typeof value !== 'object') return false;

  if (hasExplicitStructuredFailureIndicator(value, depth)) return false;

  if (
    typeof value.filePath === 'string' &&
    (value.type === 'create' || value.type === 'update')
  ) {
    return true;
  }

  return Object.values(value).some(item => hasWriteEnvelopeSuccess(item, depth + 1));
}

function hasStructuredWriteSuccess(rawResponse, toolName = '') {
  if (!rawResponse || typeof rawResponse === 'string') return false;
  if (toolName === 'Edit' && hasEditEnvelopeSuccess(rawResponse)) return true;
  if (toolName === 'Write' && hasWriteEnvelopeSuccess(rawResponse)) return true;
  return extractTextFromKnownToolResponseField(rawResponse).some(isClaudeCodeWriteSuccess);
}

function hasStructuredWriteFailure(rawResponse) {
  if (!rawResponse || typeof rawResponse === 'string') return false;
  return hasExplicitStructuredFailureIndicator(rawResponse);
}

// Memory history (OMC_MEMORY_HISTORY=1, scripts/lib/memory-history.mjs): a call that can change Claude's memory files is recorded after it
// ran. A Write or Edit that the result reports as written, to a file directly in the memory directory, gives the text before the write (from
// the result) and the text after it (from the input); any other call is recorded as an uncertain change. The switch is read first, so with it
// off no file is loaded. Best-effort, and the detached child of a hook writes nothing.
const MEMORY_HISTORY_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'Bash', 'PowerShell']);
async function recordMemoryHistoryAfterTool({ directory, sessionId, toolName, toolInput, rawResponse, structuredWriteSuccess }) {
  if (process.env.OMC_MEMORY_HISTORY !== '1' || process.env.OMC_HOOK_BACKGROUND_CHILD === '1' || !MEMORY_HISTORY_TOOLS.has(toolName)) return;
  try {
    const { nativeMemoryDir } = await import(pathToFileURL(join(__dirname, 'lib', 'native-memory-dir.mjs')).href);
    const memoryDir = nativeMemoryDir(process.env.CLAUDE_PROJECT_DIR || directory);
    if (!memoryDir) return;
    const { recordMemoryChanges, textAfterWrite } = await import(pathToFileURL(join(__dirname, 'lib', 'memory-history.mjs')).href);
    const own = {};
    const filePath = typeof toolInput.file_path === 'string' ? resolve(toolInput.file_path) : '';
    if ((toolName === 'Write' || toolName === 'Edit') && structuredWriteSuccess && filePath && dirname(filePath) === resolve(memoryDir)) {
      const { textBeforeWrite } = await import(pathToFileURL(join(__dirname, 'lib', 'write-before.mjs')).href);
      const before = textBeforeWrite(rawResponse);
      if (before !== undefined) {
        // The text after comes from the input; without it the write is recorded as uncertain (the text before alone).
        const after = textAfterWrite(toolName, toolInput, before);
        own[basename(filePath)] = after === undefined ? before : { before, after };
      }
    }
    recordMemoryChanges({ memoryDir, sessionId, event: 'tool', own });
  } catch {
    // best-effort: never breaks the hook
  }
}

// Get agent completion summary from tracking state.
// Checks session-scoped path first (Wave A migration), falls back to legacy path.
// sessionId is extracted from the hook payload; when absent only the legacy path is tried.
function getAgentCompletionSummary(directory, quietLevel = QUIET_LEVEL, sessionId = '') {
  const stateDir = join(resolveOmcRoot(directory), 'state');
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';

  // Build candidate paths: session-scoped first, then legacy fallback
  const candidates = [
    safeSessionId ? join(stateDir, 'sessions', safeSessionId, 'subagent-tracking-state.json') : null,
    join(stateDir, 'subagent-tracking.json'),
  ].filter(Boolean);

  for (const trackingFile of candidates) {
    try {
      if (!existsSync(trackingFile)) continue;
      const data = JSON.parse(readFileSync(trackingFile, 'utf-8'));
      const agents = data.agents || [];
      const running = agents.filter(a => a.status === 'running');
      const completed = data.total_completed || 0;
      const failed = data.total_failed || 0;

      if (running.length === 0 && completed === 0 && failed === 0) return '';

      const parts = [];
      if (quietLevel < 2 && running.length > 0) {
        if (contextText) {
          // Names are identifiers: each is written exactly (escaped, not cleaned; a written form over 80 characters is replaced by
          // a notice). At most 10 are listed, the rest as "+N more".
          const names = running.map(a => contextText.escapeIdentifier(String(a.agent_type ?? '').replace('oh-my-claudecode:', ''), 80) || 'unknown');
          const shown = names.slice(0, 10);
          const more = names.length > shown.length ? `, +${names.length - shown.length} more` : '';
          parts.push(`Running: ${running.length} [${shown.join(', ')}${more}]`);
        } else {
          parts.push(`Running: ${running.length} [${running.map(a => String(a.agent_type ?? '').replace('oh-my-claudecode:', '') || 'unknown').join(', ')}]`);
        }
      }
      if (quietLevel < 2 && completed > 0) parts.push(`Completed: ${contextText ? contextText.cleanHostText(completed, 20) : completed}`);
      if (failed > 0) parts.push(`Failed: ${contextText ? contextText.cleanHostText(failed, 20) : failed}`);

      return parts.join(' | ');
    } catch {}
  }
  return '';
}

// OMC_AGENT_REMINDER=1 (off by default): a main-session search (Grep, Glob, WebFetch, WebSearch) that comes after more than
// AGENT_REMINDER_SEARCH_THRESHOLD searches in the session, with no Agent or Task call yet, shows once per session that a wider
// search can go to an agent. The threshold is the one read-extensive uses (toolCount > 10). The reminder never blocks.
const AGENT_REMINDER_SEARCH_TOOLS = new Set(['grep', 'glob', 'webfetch', 'websearch']);
const AGENT_REMINDER_SEARCH_THRESHOLD = 10;

// The main session's searches so far and whether it has delegated: the count is in the statistics, the delegation is a flag file that
// a parallel hook cannot overwrite.
function agentReminderCounts(sessionId) {
  const session = loadStats().sessions[sessionId];
  return {
    searches: isRecord(session) ? Number(session.agent_reminder_searches) || 0 : 0,
    delegated: hasSessionFlag(cfgDir, sessionId, 'delegated'),
  };
}

// Generate contextual message
function generateMessage(toolName, toolOutput, sessionId, toolCount, directory, options = {}) {
  const {
    wasTruncated = false,
    rawLength = 0,
    structuredWriteSuccess = false,
    structuredWriteFailure = false,
    toolInput = {},
    agentReminder = null,
  } = options;
  let message = '';
  let advisoryKey = '';
  const normalizedToolName = isAgentDelegationTool(toolName)
    ? `${toolName[0].toUpperCase()}${toolName.slice(1).toLowerCase()}`
    : (/^bash$/i.test(toolName) ? 'Bash' : toolName); // a lowercase "bash" name gets the same failure checks as "Bash"

  switch (normalizedToolName) {
    case 'Bash':
      if (isNonZeroExitWithOutput(toolOutput)) {
        // Non-zero exit with valid output — warning, not error (issue #960)
        const exitMatch = toolOutput.match(/Exit code (\d+)/);
        const code = exitMatch ? exitMatch[1] : 'non-zero';
        message = `Command exited with code ${code} but produced valid output. This may be expected behavior.`;
      } else if (detectBashFailure(toolOutput)) {
        message = 'Command failed. Please investigate the error and fix before continuing.';
      } else if (QUIET_LEVEL < 2 && isBackgroundToolInvocation(toolInput)) {
        message = 'Background operation detected. Remember to verify results before proceeding.';
        advisoryKey = 'bash-background';
      }
      break;

    case 'Task':
    case 'Agent':
    case 'TaskCreate':
    case 'TaskUpdate': {
      const agentSummary = getAgentCompletionSummary(directory, QUIET_LEVEL, sessionId);
      if (detectWriteFailure(toolOutput)) {
        message = 'Task delegation failed. Verify agent name and parameters.';
      } else if (
        QUIET_LEVEL < 2 &&
        (isBackgroundToolInvocation(toolInput) || detectAnnouncedBackgroundLaunch(toolOutput))
      ) {
        message = 'Background task launched. Check the results when it finishes; if the completion notification lists an output file, read it for details.';
        advisoryKey = 'agent-background';
      } else if (QUIET_LEVEL < 2 && toolCount > 5 && isAgentDelegationTool(toolName)) {
        message = `Multiple tasks delegated (${toolCount} total). Track their completion status.`;
        advisoryKey = 'agent-many';
      }
      if (wasTruncated) {
        const truncationNote = `Agent result stream clipped for context safety (${rawLength} chars). Synthesize only key outcomes in main session.`;
        message = message ? `${message} | ${truncationNote}` : truncationNote;
        advisoryKey = '';
      }
      if (agentSummary) {
        message = message ? `${message} | ${agentSummary}` : agentSummary;
        advisoryKey = '';
      }
      break;
    }

    case 'TaskOutput': {
      const summary = summarizeAgentResult(toolOutput);
      if (QUIET_LEVEL < 2 && summary) {
        message = contextText
          ? `TaskOutput summary:\n${contextText.untrustedEnvelope(summary, 'process-output')}`
          : `TaskOutput summary: ${summary}`;
      }
      if (wasTruncated) {
        const truncationNote = `TaskOutput clipped (${rawLength} chars). Continue with concise synthesis and defer full logs to files.`;
        message = message ? `${message} | ${truncationNote}` : truncationNote;
      }
      break;
    }

    case 'Edit':
      if (structuredWriteFailure || (!structuredWriteSuccess && !isClaudeCodeWriteSuccess(toolOutput) && detectWriteFailure(toolOutput))) {
        message = 'Edit operation failed. Verify file exists and content matches exactly.';
      } else if (QUIET_LEVEL === 0) {
        message = 'Code modified. Verify changes work as expected before marking complete.';
        advisoryKey = 'edit-verify';
      }
      break;

    case 'Write':
      if (structuredWriteFailure || (!structuredWriteSuccess && !isClaudeCodeWriteSuccess(toolOutput) && detectWriteFailure(toolOutput))) {
        message = 'Write operation failed. Check file permissions and directory existence.';
      } else if (QUIET_LEVEL === 0) {
        message = 'File written. Test the changes to ensure they work correctly.';
        advisoryKey = 'write-verify';
      }
      break;

    case 'TodoWrite':
      if (QUIET_LEVEL === 0 && /created|added/i.test(toolOutput)) {
        message = 'Todo list updated. Proceed with next task on the list.';
        advisoryKey = 'todo-updated';
      } else if (QUIET_LEVEL === 0 && /completed|done/i.test(toolOutput)) {
        message = 'Task marked complete. Continue with remaining todos.';
        advisoryKey = 'todo-completed';
      } else if (QUIET_LEVEL === 0 && /in_progress/i.test(toolOutput)) {
        message = 'Task marked in progress. Focus on completing this task.';
        advisoryKey = 'todo-in-progress';
      }
      break;

    case 'Read':
      if (QUIET_LEVEL === 0 && toolCount > 10) {
        message = `Extensive reading (${toolCount} files). Consider using Grep for pattern searches.`;
        advisoryKey = 'read-extensive';
      }
      break;

    case 'Grep':
      if (QUIET_LEVEL === 0 && /^0$|no matches/i.test(toolOutput)) {
        message = 'No matches found. Verify pattern syntax or try broader search.';
        advisoryKey = 'grep-no-matches';
      }
      break;

    case 'Glob':
      if (QUIET_LEVEL === 0 && (!toolOutput.trim() || /no files/i.test(toolOutput))) {
        message = 'No files matched pattern. Verify glob syntax and directory.';
        advisoryKey = 'glob-no-files';
      }
      break;
  }

  // The agent reminder only fills an empty message, so it never replaces another note of the same call.
  if (!message && agentReminder && QUIET_LEVEL === 0 && AGENT_REMINDER_SEARCH_TOOLS.has(toolName.toLowerCase())
    && !agentReminder.delegated && agentReminder.searches > AGENT_REMINDER_SEARCH_THRESHOLD) {
    message = 'A wider search can be delegated to an agent (the Agent tool), which keeps its results out of this session.';
    advisoryKey = 'agent-reminder';
  }

  return { message, advisoryKey };
}

function combineMessages(...messages) {
  return messages.filter(Boolean).join(' | ');
}

// The answer of the task list tool: updatedToolOutput replaces the output the model reads. This is the one place that picks the field.
function listReplyOutput(text) {
  return { updatedToolOutput: [{ type: 'text', text }] };
}

// The question of a foreground agent: the Agent result whose first text block starts with `NEED: ...`. A background
// launch has no report yet; its question comes with the SubagentStop of the agent.
function foregroundNeed(toolName, toolInput, rawResponse, literals) {
  if (!isAgentDelegationTool(toolName) || isBackgroundToolInvocation(toolInput)) return null;
  if (!isRecord(rawResponse) || rawResponse.status === 'async_launched') return null;
  if (typeof rawResponse.agentId !== 'string' || rawResponse.agentId === '') return null;
  const block = Array.isArray(rawResponse.content)
    ? rawResponse.content.find((item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
    : undefined;
  const need = parseNeed(block?.text, literals);
  return need ? { agentId: rawResponse.agentId, ...need } : null;
}

// The reminders of the agent questions (OMC_SUBAGENT_QUESTIONS=1), each reported once. A foreground agent's question is
// also recorded when the agent stops; this result reports it unless a hand-over of the main conversation already did. The questions of background
// agents that ended since the last PostToolUse of the main conversation are handed over here; a PostToolUse inside an
// agent leaves them for the parent.
async function subagentNeedMessage(toolName, toolInput, rawResponse, data, directory, maxChars = Infinity, literals = []) {
  // Best-effort, like the other opt-in steps: a failure here (for example an unresolvable state root) must not drop the
  // rest of the hook's output, the masked tool output above all.
  try {
    const sessionId = data.session_id || data.sessionId;
    const hasSession = typeof sessionId === 'string' && sessionId !== '';
    const inSubagent = Boolean(data.agent_id || data.agentId);
    let sessionDir;
    if (hasSession) {
      try {
        const { writePath } = await resolveSessionStatePathsForHook(directory, 'subagent-need', sessionId);
        sessionDir = dirname(writePath);
      } catch {
        // An invalid session id has no state directory; a foreground result can still report its own NEED.
      }
    }
    const reminders = [];
    let used = 0;
    const pushReminder = (reminder) => {
      const cost = reminder.length + (reminders.length > 0 ? 3 : 0);
      if (used + cost > maxChars) return false;
      reminders.push(reminder);
      used += cost;
      return true;
    };
    const foreground = foregroundNeed(toolName, toolInput, rawResponse, literals);
    if (!inSubagent && foreground) {
      const reminder = needReminder(foreground, literals);
      // Claim only what fits: an overflow question stays pending for a later PostToolUse instead of being lost.
      if (reminder.length <= maxChars && (!sessionDir || claimForegroundNeed(sessionDir, foreground.agentId))) {
        pushReminder(reminder);
      }
    }
    if (!inSubagent && sessionDir) {
      const remaining = maxChars === Infinity
        ? Infinity
        : Math.max(0, maxChars - used - (reminders.length > 0 ? 3 : 0));
      for (const need of takeSubagentNeeds(sessionDir, remaining, literals)) reminders.push(needReminder(need, literals));
    }
    return reminders.join(' | ');
  } catch {
    return '';
  }
}

// The questions of the agents (ask_later, OMC_WISHLIST=1). The call of ask_later gives its question its owner, the session and
// agent that made the call, which only the host reports. Then the answers due for this session or agent are handed over. Each is
// confirmed only after this hook wrote its output (writeHookOutput), so an answer whose hook died goes back to the pool. The module
// is loaded only with the switch on.
const ASK_TOOL_RE = /(?:^|__)ask_later$/;
let askModule = null;

function askIdOf(rawResponse) {
  const blocks = contentBlocks(rawResponse);
  const text = typeof rawResponse === 'string'
    ? rawResponse
    : (blocks?.find((item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string')?.text ?? '');
  try {
    const parsed = JSON.parse(text);
    return parsed?.status === 'accepted' && typeof parsed.ask_id === 'string' ? parsed.ask_id : null;
  } catch {
    return null;
  }
}

async function askMessage(toolName, rawResponse, data, directory) {
  try {
    const sessionId = data.session_id || data.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') return '';
    const agentId = data.agent_id || data.agentId || null;
    const wishlist = await import('./lib/wishlist.mjs');
    askModule = wishlist;
    const omcRoot = await resolveOmcStateRoot(wishlist.sharedProjectDir(directory));
    wishlist.reviveSession(omcRoot, sessionId);
    if (agentId) wishlist.reviveAgent(omcRoot, agentId);
    if (ASK_TOOL_RE.test(toolName)) {
      const askId = askIdOf(rawResponse);
      if (askId) wishlist.stampAskOwner(omcRoot, askId, { session_id: sessionId, agent_id: agentId });
    }
    return wishlist.takeAskAnswers(omcRoot, { sessionId, agentId }).map(wishlist.askAnswerText).join(' | ');
  } catch (error) {
    // Said, not silent: the answers stay in the pool and the next call takes them.
    return `OMC: the questions cannot be read or handed over (${error?.message ?? error}).`;
  }
}

// Writes the hook output. With the questions module loaded, the answers taken for it are confirmed once the bytes are written.
function writeHookOutput(text) {
  if (askModule === null) {
    console.log(text);
    return;
  }
  process.stdout.write(`${text}\n`, () => askModule.confirmAskClaims());
}

// The repeat and cycle warnings of tool-loop-warning.mjs, on with OMC_JEV_LOOP_WARNING=1 or OMC_LOOP_GUARD=warn|stop. Fail-open.
async function loopWarningText(data) {
  let hook = null;
  let config = null;
  try {
    // The module is loaded only when one of its switches is set, so the default path pays nothing.
    const env = process.env;
    if (!env.OMC_JEV_LOOP_WARNING && !['warn', 'stop'].includes(String(env.OMC_LOOP_GUARD ?? '').trim())) return '';
    hook = await import('./tool-loop-warning.mjs');
    config = hook.loopWarningConfig();
    if (!config.enabled) return '';
    const { warnings } = hook.processCall(data, config, await hook.resolveStatePath(config, data));
    return warnings.join('\n\n');
  } catch {
    // fail-open: no warning for this call; an error row in the journal when the module loaded and its config is known
    if (hook && config) hook.recordError(config, 'other', data);
    return '';
  }
}

// The stall warning of lib/stall-warning.mjs (OMC_STALL_WARNING=log|warn, off by default): a note for the model and a system message for
// the user, both null unless a streak of results that brought nothing new completes here. The module loads only with the switch set. Fail-open.
async function stallWarningOf(data, directory) {
  if (!['log', 'warn'].includes(String(process.env.OMC_STALL_WARNING ?? '').trim())) return null;
  try {
    const { evaluateStallWarning } = await import('./lib/stall-warning.mjs');
    return await evaluateStallWarning(data, directory);
  } catch {
    return null;
  }
}

const REDACT_FAILED_NOTICE = '[REDACT] masking failed';
const CUT_FAILED_NOTICE = '[OBSERVE] the element tree was not trimmed';

// Tools whose result OMC_COMPRESS_OUTPUT cuts by default. Only Bash: the shape of the other tools' results is not verified.
// OMC_COMPRESS_TOOLS adds names (an mcp__ tool only by that list).
const COMPRESS_DEFAULT_TOOLS = ['Bash'];

// The compression mode: `on` when OMC_COMPRESS_OUTPUT is unset or 1, `shadow` for `shadow`, null otherwise (0 switches all of it off).
function compressMode() {
  const value = process.env.OMC_COMPRESS_OUTPUT;
  if (value === undefined || value === '1') return 'on';
  return value === 'shadow' ? 'shadow' : null;
}

function compressTools() {
  const extra = (process.env.OMC_COMPRESS_TOOLS || '').split(',').map((name) => name.trim()).filter(Boolean);
  return new Set([...COMPRESS_DEFAULT_TOOLS, ...extra]);
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The text of a result and the key it sits under (null for a string result). Any other shape is unknown and is not cut.
function resultText(toolName, value) {
  if (typeof value === 'string') return { text: value, key: null };
  if (toolName === 'Bash' && isPlainObject(value) && typeof value.stdout === 'string') return { text: value.stdout, key: 'stdout' };
  return null;
}

// OMC_READ_SKELETON redirects a Read to a skeleton file in the state root (PreToolUse updatedInput), and PostToolUse gets that path. The
// skeleton's file name is a hash, so its first line is the only record of the file it shows (code-skeleton.mjs): the path relative to the
// working directory. Returns the input naming that file, else the input as it is.
const SKELETON_HEADER = /^(?:\/\/|#) skeleton of (.+); line numbers in markers refer to the original\r?$/;
function readInputBeforeSkeleton(toolInput, directory, omcRoot) {
  if (typeof toolInput?.file_path !== 'string') return toolInput;
  const file = resolve(directory, toolInput.file_path);
  if (dirname(file) !== resolve(omcRoot, 'state', 'skeleton')) return toolInput;
  try {
    const header = SKELETON_HEADER.exec(readFileSync(file, 'utf8').split('\n', 1)[0]);
    return header ? { ...toolInput, file_path: resolve(directory, header[1]) } : toolInput;
  } catch {
    return toolInput;
  }
}

// OMC_IMAGE_DOWNSCALE: a Read of a large PNG runs on its copy in <state>/images (PreToolUse updatedInput), and PostToolUse gets the copy's path.
// PreToolUse remembers the source path of each rewrite in a session state file (image-source-*-state.json), so a copy counts for the file
// that Read was made from. The source still has to be a downscale source of at most MAX_SOURCE_BYTES and still hash to the copy: a picture
// changed after the read does not count.
async function readInputBeforeImageCopy(toolInput, directory, omcRoot, sessionId, toolUseId) {
  if (typeof toolInput?.file_path !== 'string') return toolInput;
  const file = resolve(directory, toolInput.file_path);
  const stateDir = resolve(omcRoot, 'state');
  if (dirname(file) !== join(stateDir, 'images')) return toolInput;
  const { sessionScopedPath } = await resolveSessionStatePathsForHook(directory, downscaledSourceStateName(toolUseId || basename(file)), sessionId, { omcRoot });
  const source = takeDownscaledSource(sessionScopedPath, file);
  if (!source || !isDownscaleSource(source)) return toolInput;
  try {
    if (downscaledCopyPath(stateDir, readFileSync(source), imageMaxPx(process.env.OMC_IMAGE_MAX_PX)) === file) return { ...toolInput, file_path: source };
  } catch { /* a source that cannot be read is no source of this copy */ }
  return toolInput;
}

// The command of a Bash call, or null. The input is either the object of the call or its command text. A secret proxy wrapper is
// unwrapped to the command it runs, so the rules and the filter of that command apply.
function bashCommand(data) {
  const input = data.tool_input || data.toolInput || {};
  const command = typeof input === 'string' ? input : typeof input.command === 'string' ? input.command : null;
  return command === null ? null : unwrapSecretProxy(command);
}

// The text blocks of an MCP result: the array itself, or the `content` array of an object. Null for any other shape.
function contentBlocks(value) {
  if (Array.isArray(value)) return value;
  return isPlainObject(value) && Array.isArray(value.content) ? value.content : null;
}

/**
 * Cuts one text. The first matching rule of the rules file (scripts/lib/compress-rules.mjs, trusted project rules included) cuts
 * it first. A Bash result is cut only by the filter of its command (scripts/lib/command-filters/): an unknown command, a read or a
 * search keeps its result as it is. Any other tool (OMC_COMPRESS_TOOLS) is cut by the generic compressor. A cut body above
 * INLINE_BODY_MAX_CHARS is not used. Returns `{ text, saving }`, the cut text with its marker and the savings row, which names the rule and the filter in
 * `rule`, or null: for a text that already carries the marker, for a passthrough rule and when nothing cuts the text. In `on` mode
 * the masked original is stored; in `shadow` mode its path is named and nothing is written or indexed. Throws on a failure.
 */
function cutText(toolName, text, data, mode, stateRoot, rules) {
  if (isCompressedOutput(text)) return null;
  const session = data.session_id || data.sessionId || 'unknown';
  const shadow = mode === 'shadow';
  if (!shadow && !stateRoot) throw new Error('tool-result compression needs a state root');
  const before = Buffer.byteLength(text, 'utf8');
  const command = toolName === 'Bash' ? bashCommand(data) : null;
  let ruled = applyCompressRules(rules, { tool: toolName, command, text });
  if (ruled && ruled.passthrough) return null;
  // A rule cut meets the same floor as a filter (1 KiB and 20% saved); a smaller cut leaves the result as it was.
  if (ruled && (before - Buffer.byteLength(ruled.text, 'utf8') < COMPRESS_MIN_SAVED_BYTES
    || before - Buffer.byteLength(ruled.text, 'utf8') < before * COMPRESS_MIN_SAVED_RATIO)) ruled = null;
  const cutInput = ruled ? ruled.text : text;
  // With OMC_COMPRESS_OUTPUT unset only the default set of filters runs; `1` and `shadow` run every filter (shadow counts what `1` would cut).
  const filter = toolName === 'Bash' ? runCommandFilter(command, cutInput, { defaultOnly: process.env.OMC_COMPRESS_OUTPUT === undefined }) : null;
  // The generic compressor takes a rule-cut text as its input; its original is stored below, so it gets no store here.
  const result = toolName === 'Bash' ? null : compressToolOutput({
    toolName,
    text: cutInput,
    store: ruled ? null : { stateRoot: stateRoot ?? '', session, dryRun: shadow },
  });
  if (!filter && !result && !ruled) return null;
  const kind = result ? result.kind : filter ? 'filter' : 'rule';
  let out = result ? result.text : filter ? filter.text : ruled.text;
  // A body above the inline size is not used: Claude Code would cut it again (see INLINE_BODY_MAX_CHARS), so nothing is stored or counted.
  if (out.length > INLINE_BODY_MAX_CHARS) return null;
  // With OMC_OUTPUT_INDEX=1 the original is also indexed, so output_fetch can read it by the sha12 that the marker names.
  // Shadow mode indexes nothing and names the sha12 that the `on` mode would give, so its saving has the size of the `on` row.
  const indexOn = process.env.OMC_OUTPUT_INDEX === '1';
  const indexed = indexOn && !shadow
    ? indexOriginal(stateRoot, { session, agent: data.agent_id || data.agentId || null, toolName, text })
    : null;
  // A JSON result that the generic compressor cut (a table or a cut of items) carries its own marker, which names the original but
  // no sha; minified JSON carries none. The output_fetch line names the sha12 of such a cut when the index holds the original.
  // A filtered or rule-cut result gets neither from the generic compressor (its store is null), so the original is stored here and
  // the common marker added whatever the kind, as for any other kind.
  // Shadow mode names the path the original would have, so its saving has the size of the `on` mode row.
  if (filter || ruled || kind !== 'json') {
    const path = shadow ? originalPath(stateRoot ?? '', session, text) : storeOriginal(stateRoot, session, text).path;
    const sha12 = shadow && indexOn ? basename(path, '.txt') : indexed;
    const compressedBytes = Buffer.byteLength(out, 'utf8');
    const removedLines = Math.max(0, text.split('\n').length - out.split('\n').length);
    out = `${out}\n${compressedMarker({ originalBytes: before, compressedBytes, kind, path, sha12, removedLines })}`;
  } else {
    const sha12 = shadow && indexOn ? basename(originalPath(stateRoot ?? '', session, text), '.txt') : indexed;
    if (sha12 !== null && out.includes('\n[omc-compressed: ')) out = `${out}\n[omc-output: output_fetch {sha: ${sha12}} reads the original]`;
  }
  const saving = {
    ts: new Date().toISOString(),
    session,
    agent: data.agent_id || data.agentId || null,
    tool: toolName,
    kind,
    rule: [ruled && ruled.id, filter && filter.id].filter(Boolean).join('+') || null,
    before,
    after: Buffer.byteLength(out, 'utf8'),
    shadow,
  };
  return { text: out, saving };
}

/**
 * Cuts the text of a masked result. A string result or Bash stdout is cut as one text. An MCP result (`mcp__` name) is cut block by
 * block: each `{type:'text'}` block is cut on its own and the other blocks stay as they are. The replacement is then the block list,
 * the form the masking replacement already takes for an MCP `content` result (docs/HOOKS.md). The savings rows go to
 * `composed.savings`, and the replacement is set in `on` mode only. Throws on a failure; composeToolOutput keeps the result then.
 */
function compressResult(composed, toolName, value, data, mode, stateRoot, rules) {
  // Claude Code wrote this result to a file (persistedOutputPath): the file is the original, and the result is not cut.
  if (isPlainObject(value) && typeof value.persistedOutputPath === 'string') return;
  const shape = resultText(toolName, value);
  if (shape) {
    const cut = cutText(toolName, shape.text, data, mode, stateRoot, rules);
    if (!cut) return;
    if (mode !== 'shadow') composed.updatedToolOutput = shape.key === null ? cut.text : { ...value, [shape.key]: cut.text };
    composed.savings.push(cut.saving);
    return;
  }
  const blocks = toolName.startsWith('mcp__') ? contentBlocks(value) : null;
  if (!blocks) return;
  const savings = [];
  const cutBlocks = blocks.map((block) => {
    if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string') return block;
    const cut = cutText(toolName, block.text, data, mode, stateRoot, rules);
    if (!cut) return block;
    savings.push(cut.saving);
    return { ...block, text: cut.text };
  });
  if (savings.length === 0) return;
  if (mode !== 'shadow') composed.updatedToolOutput = cutBlocks;
  composed.savings.push(...savings);
}

/**
 * The pressure stage (OMC_PRESSURE_OUTPUT=1, after the cut): a Bash result longer than the budget that the free share of the context
 * window leaves is cut to it. The full text goes to the store of the compression and the cut keeps the head with a marker that
 * names that file. Every result the stage passes adds to the accepted count of the session. Only Bash results are cut, and only
 * their stdout: a stderr passes whole and is not counted. `maskedValue` is the masked result, stored as the original when no earlier
 * stage published a replacement, so the stored original holds only masked text. `deliveredValue` is the unchanged response that is
 * delivered when no earlier stage replaced it, so the budget and the accepted count follow what is actually delivered. Image-valued
 * results carry encoded image data and are left alone.
 */
function pressureStage(composed, data, pressure, stateRoot, maskedValue, deliveredValue) {
  const session = data.session_id || data.sessionId || 'unknown';
  const base = composed.updatedToolOutput !== undefined ? composed.updatedToolOutput : deliveredValue;
  const shape = resultText('Bash', base);
  // The original is the masked result before compression: the stored file and the marker name it; the cut applies to `base`.
  const original = resultText('Bash', maskedValue);
  if (!shape || !original) return;
  if ((isPlainObject(base) && base.isImage === true) || (isPlainObject(maskedValue) && maskedValue.isImage === true)) return;
  const { totalInputTokens, windowTokens } = pressure;
  // The count is read, used and written under the state lock; a result whose lock is not acquired passes as it was.
  withPressureLock(stateRoot, session, () => {
    const accepted = readAcceptedTokens(stateRoot, session, totalInputTokens);
    const budget = pressureBudgetChars({ totalInputTokens, windowTokens, autoCompactPct: autoCompactPercent(), acceptedTokens: accepted });
    let delivered = shape.text;
    if (budget < pressureStaticChars() && pressureTextCost(delivered) > budget) {
      const { path } = storeOriginal(stateRoot, session, original.text);
      const before = Buffer.byteLength(shape.text, 'utf8');
      // When no earlier stage replaced the result, the host response is what is delivered without this cut; the replacement
      // then comes from the masked result, so the stored original and the replacement agree and no raw text is published.
      const replaced = composed.updatedToolOutput !== undefined;
      const source = replaced ? shape : original;
      const replacementBase = replaced ? base : maskedValue;
      const text = fitToBudget(source.text, budget, path);
      composed.updatedToolOutput = source.key === null ? text : { ...replacementBase, [source.key]: text };
      delivered = text;
      composed.savings.push({
        ts: new Date().toISOString(),
        session,
        agent: data.agent_id || data.agentId || null,
        tool: 'Bash',
        kind: 'pressure',
        rule: 'pressure',
        before,
        after: Buffer.byteLength(text, 'utf8'),
        shadow: false,
      });
    }
    recordAcceptedTokens(stateRoot, session, totalInputTokens, accepted + acceptedTokensOf(delivered));
  });
}

/**
 * Composes what the hook returns beside its analysis, in a fixed order. (1) With OMC_REDACT_TOOL_OUTPUT=1, or with OMC_COMPRESS_OUTPUT on (unset counts as on) for a tool
 * that the compression or the element tree cut takes, or with OMC_PRESSURE_OUTPUT on a Bash result, the tool result is masked first, so a credential is masked before the element tree of a computer-use result is cut and before any compression. (2) With OMC_COMPUTER=1 the element tree
 * of that result is cut (computer-observe.mjs). (3) With OMC_COMPRESS_OUTPUT the masked result is cut (see compressResult); a computer-use
 * result is not cut again while OMC_COMPUTER=1, because a second cut could drop the focused rows. With OMC_PRESSURE_OUTPUT a Bash result is then cut
 * to the free share of the context window (see pressureStage). (4) The text of the
 * content rules (OMC_CONTENT_RULES) is added to the message; the rules read the original result, which the caller passes in
 * `contentRules` already matched. (5) The message, now with that text, is masked with the profile of
 * the result, and with the stored literals alone without OMC_REDACT_TOOL_OUTPUT=1. (6) The replacement of the tool result is present only when a cut changed something, or when the masking changed something and the replacement is masked: with the masking on, with a stored literal, or with OMC_COMPRESS_OUTPUT=1 for a tool the compression takes. A stored literal alone (the masking off, no OMC_COMPRESS_OUTPUT=1) builds the replacement from the literals only, so a credential pattern alone is not published. With OMC_COMPRESS_OUTPUT unset and the masking off, a result that no filter or rule shortens stays as the host sent it. A failure of the
 * element tree cut skips it, with a notice and a log row, and the result stays masked as in (1). A failed
 * compression keeps the result as it was, and a failed masking of the result skips the compression and sets no replacement. A failure of the content rules is
 * caught by the caller before this call, which skips them without a notice. A failure of the masking of the result replaces the
 * result with the notice, and a failure of the masking of the message replaces the message with it: no text is returned unmasked.
 * Returns `{ message, updatedToolOutput, rows, savings }`; `rows` are the redaction log rows and `savings` the savings log rows,
 * both written by the caller. A tool in NO_REPLACE keeps its result and gets a notice instead. `contentRules` is `{ text, commit }`
 * or null; commit runs once the text is part of the message. `stateRoot` is the OMC state root, needed by `on` mode. `pressure` is
 * the window anchor of OMC_PRESSURE_OUTPUT (see pressureStage); without it the result is not cut by pressure.
 * `literals` are the stored secret values (secret-mask.mjs): they are masked in the result and in the message whenever there are any,
 * with either switch off too, and a failed masking then withholds the text the same way as with the masking on. `secretStoreUnreadable` (the secret store cannot be read, so the stored literals are not known) skips the compression in both modes and the pressure cut: nothing is cut, stored or indexed, and the result keeps the credential-pattern masking.
 * A non-empty `withheld` notice replaces the whole result with it: nothing of the result is cut, compressed or stored.
 */
export function composeToolOutput(data, message = '', { budgetMs = REDACT_BUDGET_MS, contentRules = null, stateRoot = null, pressure = null, literals = [], secretStoreUnreadable = false, withheld = '' } = {}) {
  const text = contentRules?.text ? combineMessages(message, contentRules.text) : message;
  if (contentRules?.text) contentRules.commit();
  const composed = { message: text, updatedToolOutput: undefined, rows: [], savings: [] };
  const redactOn = process.env.OMC_REDACT_TOOL_OUTPUT === '1';
  const mode = compressMode();
  const toolName = data.tool_name || data.toolName || '';
  const rawResponse = data.tool_response || data.toolOutput || '';
  const pressureOn = process.env.OMC_PRESSURE_OUTPUT === '1' && pressure !== null && Boolean(stateRoot) && toolName === 'Bash'
    && !data.agent_id && !data.agentId;
  const notices = [];
  let ruleNotice = null;
  // Set for a computer-use result while OMC_COMPUTER=1, whatever the tree cut did: the compression leaves such a result alone,
  // because a second cut could drop the focused rows of its element tree.
  let treeHandled = false;
  // The cut of the element tree. A failure keeps the value as it is and adds a notice and a log row.
  const cut = (value) => {
    if (!computerUseEnabled() || !isComputerTool(toolName)) return { changed: false, value };
    treeHandled = true;
    try {
      return observeComputerResult(toolName, value);
    } catch {
      notices.push(CUT_FAILED_NOTICE);
      composed.rows.push({ tool_name: toolName, reason: 'cut-error' });
      return { changed: false, value };
    }
  };

  // Both switches off, no OMC_PRESSURE_OUTPUT on this result and no stored secret literal: the element tree is cut on the result as the
  // host sent it, as on dev.
  let masked = null;
  if (!redactOn && !mode && !pressureOn && literals.length === 0 && !withheld) {
    const observed = cut(rawResponse);
    if (observed.changed && !NO_REPLACE.has(toolName)) composed.updatedToolOutput = maskedValueOf(toolName, observed.value);
  }

  // With either switch, a stored secret literal, or OMC_PRESSURE_OUTPUT on a Bash result, the result is masked, and the cuts and the
  // replacement below use the masked value only. With the pressure cut or the compression alone the masking runs only for a tool that the compression or the element tree cut takes, and a
  // failed masking sets no replacement, so the result stays as the host sent it.
  if (withheld) {
    composed.updatedToolOutput = withheldResponse(rawResponse, withheld);
    composed.rows.push({ tool_name: toolName, reason: 'withheld' });
  } else if (redactOn || pressureOn || literals.length > 0 || (mode && (compressTools().has(toolName) || (computerUseEnabled() && isComputerTool(toolName))))) {
    // The stored secret literals are always masked in the replacement; the credential patterns only where their masking is wanted:
    // with OMC_REDACT_TOOL_OUTPUT=1, with OMC_PRESSURE_OUTPUT (the cut stores the original), for a tool on the compression list in either mode (shadow, and the unset default, mask what `1` would replace), or when the element tree cut of a computer-use tool reads the masked text (not when the literals alone replace the result of another tool).
    const listed = mode !== null && compressTools().has(toolName);
    // Only an explicit OMC_COMPRESS_OUTPUT=1 lets the masked text replace the result on its own. With the switch unset the compression
    // replaces a result only when it shortens it (compressResult), so a masking change alone is not published.
    const compressing = process.env.OMC_COMPRESS_OUTPUT === '1' && listed;
    const patterns = redactOn || pressureOn || listed || (mode !== null && computerUseEnabled() && isComputerTool(toolName));
    const maskRequired = redactOn || literals.length > 0;
    try {
      masked = redactToolResponse(toolName, rawResponse, { budgetMs, literals, patterns });
      if (redactOn && masked.changed && !NO_REPLACE.has(toolName)) notices.push(`[REDACT] Masked credential values (tokens, keys, passwords) in this output; to read it unmasked, start the session without OMC_REDACT_TOOL_OUTPUT=1. ${MASKED_WRITE_WARNING}`);
      if (maskRequired && NO_REPLACE.has(toolName)) {
        if (masked.changed) {
          notices.push(`[REDACT] ${toolName} output contains a credential pattern and could not be masked`);
          composed.rows.push({ tool_name: toolName, size: masked.chars, reason: 'no-replace' });
        }
      } else if (!NO_REPLACE.has(toolName)) {
        const observed = cut(masked.value);
        // Without the masking switch and without the compression of this tool (OMC_COMPRESS_OUTPUT=1), a stored literal alone builds the
        // replacement: a change of the credential patterns is then not published. The compression below still runs on the full masked text.
        const literalOnly = patterns && maskRequired && !redactOn && !compressing;
        const literal = literalOnly ? redactToolResponse(toolName, rawResponse, { budgetMs, literals, patterns: false }) : masked;
        // The masked value replaces the result when masking changed it and the replacement is masked (the masking on, a stored
        // secret literal, or the compression of this tool with OMC_COMPRESS_OUTPUT=1), or when the element tree cut changed it.
        const maskReplaces = maskRequired || compressing;
        const replaces = observed.changed || (literal.changed && maskReplaces);
        if (replaces) composed.updatedToolOutput = observed.changed ? observed.value : literal.value;
        // A withheld part is logged with the masking on, and also when it is in the replacement with the compression alone.
        if (masked.unscanned > 0 && (redactOn || replaces)) composed.rows.push({ tool_name: toolName, size: masked.unscanned, reason: 'budget' });
      }
    } catch {
      masked = null;
      if (maskRequired) {
        notices.push(REDACT_FAILED_NOTICE);
        composed.rows.push({ tool_name: toolName, reason: 'error' });
        // A tool in NO_REPLACE keeps its result (the host rejects a replacement of it); every other result is replaced by the notice.
        if (!NO_REPLACE.has(toolName)) composed.updatedToolOutput = withheldToolResponse(toolName, rawResponse, REDACT_FAILED_NOTICE);
      } else if (computerUseEnabled() && isComputerTool(toolName)) {
        // The element tree is cut from the masked text only: with the masking failed the tree is not cut, and the notice says so.
        notices.push(CUT_FAILED_NOTICE);
        composed.rows.push({ tool_name: toolName, reason: 'cut-error' });
      }
    }
  }

  // A masked text with withheld characters (masking ran out of time) is not cut: the cut would store it as the original.
  // Not while the secret store cannot be read: the original would keep the stored values unmasked, so nothing is cut, stored or indexed.
  if (mode && masked && masked.unscanned === 0 && !treeHandled && !NO_REPLACE.has(toolName) && compressTools().has(toolName) && !secretStoreUnreadable) {
    let rules = [];
    try {
      const loaded = loadCompressRules(ruleFilePaths({ stateRoot }));
      rules = loaded.rules;
      const session = data.session_id || data.sessionId || 'unknown';
      if (mode === 'on' && loaded.notices.length > 0 && stateRoot && claimCompressNotice(stateRoot, session)) ruleNotice = loaded.notices.join(' ');
    } catch {
      // fail-open: without the rules file the cut runs with the filters and the generic compressor only
    }
    try {
      compressResult(composed, toolName, masked.value, data, mode, stateRoot, rules);
    } catch {
      // fail-open: the result stays as it was, with the masking replacement if masking changed it
    }
  }

  // Not for a text with withheld characters, nor while the secret store cannot be read: this cut stores the original too.
  if (pressureOn && masked && masked.unscanned === 0 && !NO_REPLACE.has(toolName) && !secretStoreUnreadable) {
    try {
      pressureStage(composed, data, pressure, stateRoot, masked.value, rawResponse);
    } catch {
      // fail-open: the result stays as it was
    }
  }

  let maskedMessage = '';
  try {
    maskedMessage = redactOn
      ? maskStoredSecretsWith(text, literals, maskHighConfidenceSecrets)
      : maskSecretLiterals(text, literals);
  } catch {
    // The message is the notice alone: its text is not returned unmasked.
    if (!notices.includes(REDACT_FAILED_NOTICE)) notices.push(REDACT_FAILED_NOTICE);
  }
  composed.message = combineMessages(maskedMessage, ...notices);
  if (ruleNotice) composed.message = combineMessages(composed.message, ruleNotice);
  return composed;
}

// Opt-in structured result (OMC_AGENT_YIELD=1): after an Agent call that returned, the value its subagent yielded through agent_yield is
// added to the context of the parent, at most 4 KB, with the way to read the full value (agent_result with structured: true, OMC_AGENT_RESULT=1). The record is
// the one the PreToolUse hook wrote (scripts/lib/agent-yield.mjs). Undefined when the subagent yielded nothing or the switch is off.
const AGENT_YIELD_CONTEXT_MAX_BYTES = 4096;

// The keys whose value may be the task list as a JSON string (a model sends an array argument of an MCP tool as a string).
const LIST_JSON_FIELDS = new Set(['items', 'todos']);

// Masks the text fields of a task list call. Its keys, status and taskId are the list's own vocabulary, so a stored value that is part of
// one of them (such as "progress" in "in_progress") is left alone.
function maskListText(value, literals) {
  if (literals.length === 0) return value;
  if (Array.isArray(value)) return value.map(item => (typeof item === 'string' ? maskStoredSecretsIn(item, literals) : maskListText(item, literals)));
  if (value !== null && typeof value === 'object') {
    const textFields = new Set(['content', 'subject', 'description', 'note', 'phase', 'append', 'done', 'drop', 'start']);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, textFields.has(key) ? maskStoredSecretsIn(item, literals) : LIST_JSON_FIELDS.has(key) && typeof item === 'string' ? maskListJsonText(item, literals) : maskListText(item, literals)]));
  }
  return value;
}

// The items or todos of a call sent as a JSON string: the string is parsed, its text fields are masked and it is written back as JSON.
// A string that holds a JSON string is unwrapped again, so a list encoded twice is masked the same way; each unwrap shortens the text, so this ends.
// A string that parses to anything but an array is not a list: it is masked whole, as text.
function maskListJsonText(text, literals) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return maskStoredSecretsIn(text, literals);
  }
  if (typeof parsed === 'string') return JSON.stringify(maskListJsonText(parsed, literals));
  if (!Array.isArray(parsed)) return maskStoredSecretsIn(text, literals);
  return JSON.stringify(maskListText(parsed, literals));
}

async function agentYieldMessage(toolName, data, rawResponse, directory, secretLiterals) {
  if (process.env.OMC_AGENT_YIELD !== '1' || (toolName !== 'Agent' && toolName !== 'Task')) return undefined;
  const agentId = typeof rawResponse?.agentId === 'string' ? rawResponse.agentId : '';
  if (!agentId) return undefined;
  try {
    const { hookSessionId } = await import('./lib/agent-result-store.mjs');
    const { readYieldRecord, structuredOf, yieldRecordFile } = await import('./lib/agent-yield.mjs');
    const file = yieldRecordFile(await resolveOmcStateRoot(directory), hookSessionId(data), agentId);
    const structured = file === undefined ? undefined : structuredOf(readYieldRecord(file));
    if (structured === undefined) return undefined;
    // Masked before the cut, as the rest of the context is: with OMC_REDACT_TOOL_OUTPUT=1 the stored secrets are found on
    // each decoded string and key before serialization and the credential patterns on both those strings and the
    // serialized result, and the union is masked; with the masking off only the stored values are masked per string. A token cut in
    // half would not be masked.
    const json = process.env.OMC_REDACT_TOOL_OUTPUT === '1'
      ? maskStoredSecretsJson(structured, secretLiterals)
      : JSON.stringify(maskStoredSecretsIn(structured, secretLiterals));
    const truncated = Buffer.byteLength(json, 'utf8') > AGENT_YIELD_CONTEXT_MAX_BYTES;
    // The cut is by bytes; a character split by the cut decodes as U+FFFD at the end, and that is dropped.
    const value = truncated
      ? Buffer.from(json, 'utf8').subarray(0, AGENT_YIELD_CONTEXT_MAX_BYTES).toString('utf8').replace(/\uFFFD+$/, '')
      : json;
    // The full value is read back only through agent_result, which exists with OMC_AGENT_RESULT=1; without it the cut is final.
    const saved = process.env.OMC_AGENT_RESULT === '1'
      ? ` The full result is saved: read it with agent_result (id ${agentId}, structured: true).`
      : '';
    return `Structured result of agent ${agentId} (agent_yield): ${value}${truncated ? ' ...(cut)' : ''}${saved}`;
  } catch {
    return undefined;
  }
}

// Opt-in background limit (permissions.maxBackgroundTasks, OMC_MAX_BACKGROUND_TASKS; scripts/lib/background-limit.mjs). A background call's
// reservation becomes a running record when the host's response names its task, and is dropped otherwise. TaskStop, and a TaskOutput whose
// result is finished, drop the record of the task they name. Which calls count is decided by background-call.mjs. Fail-open.
async function settleBackgroundLimitPost(payload) {
  const toolName = payload.tool_name || payload.toolName || '';
  const toolInput = payload.tool_input || payload.toolInput || {};
  const response = payload.tool_response ?? payload.toolOutput;
  const launch = isBackgroundCall(toolName, toolInput, payload);
  const stops = /^taskstop$/i.test(toolName);
  const reads = /^taskoutput$/i.test(toolName);
  if ((!launch && !stops && !reads) || typeof payload.session_id !== 'string') return;
  try {
    const lib = await import(pathToFileURL(join(__dirname, 'lib', 'background-limit.mjs')).href);
    const directory = payload.cwd || payload.directory || process.cwd();
    if (lib.backgroundTaskLimit(directory, process.env) === null) return;
    const omcRoot = await resolveOmcStateRoot(directory);
    if (launch) {
      lib.settleBackgroundLaunch({
        omcRoot,
        sessionId: payload.session_id,
        toolName,
        toolUseId: typeof payload.tool_use_id === 'string' ? payload.tool_use_id : undefined,
        response,
      });
      return;
    }
    // The id a TaskStop or TaskOutput names: the same rule as the TaskOutput of the TDD guard. A TaskOutput poll counts as finished only with a
    // terminal status; a TaskStop always does.
    const taskId = tddTaskOutputTaskId(toolInput, response);
    const status = tddTaskOutputStatus(response);
    if (taskId && (stops || (status !== null && tddTaskOutputTerminal(status)))) {
      lib.releaseTaskRecord({ omcRoot, sessionId: payload.session_id, taskId });
    }
  } catch { /* fail-open: the record ends at the next Stop or its expiry */ }
}

// The check-queue slot of a Bash or Monitor call ends with the call (scripts/lib/check-queue.mjs). A background call keeps the slot for its own
// command. Without a tool ticket file the queue module is not loaded. Fail-open.
async function settleCheckQueueTicket(payload) {
  const toolName = payload.tool_name || payload.toolName || '';
  if (!/^(bash|monitor)$/i.test(toolName) || typeof payload.session_id !== 'string' || typeof payload.tool_use_id !== 'string') return;
  if (!hasToolTicketFile()) return;
  try {
    const toolInput = payload.tool_input || payload.toolInput || {};
    const response = payload.tool_response ?? payload.toolOutput;
    const background = /^monitor$/i.test(toolName) || isBackgroundCall(toolName, toolInput, payload) || typeof response?.backgroundTaskId === 'string';
    const lib = await import(pathToFileURL(join(__dirname, 'lib', 'check-queue.mjs')).href);
    lib.settleToolTicket({
      sessionId: payload.session_id,
      toolUseId: payload.tool_use_id,
      command: typeof toolInput.command === 'string' ? toolInput.command : '',
      background,
    });
  } catch { /* fail-open: the ticket ends with its session or after 30 minutes */ }
}

// Whether the check-queue directory holds a tool ticket file. Read before the queue module is loaded.
function hasToolTicketFile() {
  try {
    return readdirSync(getGlobalOmcStatePath('check-queue')).some((name) => name.startsWith('tool-'));
  } catch {
    return false;
  }
}

// The requires notice of a run that starts through the Skill tool (ralph, autopilot, team). It is shown once per session: keyword-detector
// records the notice it shows under the same name, so a run started by /team is not named again here. Without a valid session id the
// notice is shown and nothing is recorded. Returns '' when there is nothing to show. Never throws.
async function requirementsSkillNotice(directory, rawSessionId) {
  try {
    const { projectRequirementsNotice, noticeShown, recordNotice } = await import('./lib/project-requirements.mjs');
    const text = projectRequirementsNotice(directory, process.env, process.platform);
    if (!text) return '';
    if (typeof rawSessionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(rawSessionId)) return text;
    const { writePath } = await resolveSessionStatePathsForHook(directory, 'requirements-notice', rawSessionId);
    const now = Date.now();
    if (noticeShown(writePath, text, now)) return '';
    recordNotice(writePath, text, now);
    return text;
  } catch {
    return '';
  }
}

async function main() {
  if (HOOK_DISABLED) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  try {
    const input = await readStdin();
    const parsed = JSON.parse(input);
    // The stored secret literals (secret-mask.mjs). A sink that writes or sends call text gets maskedData, the call with the literals
    // masked; a sink that only matches a path, a command or a hook field reads data. When a value the command used cannot be read,
    // its output cannot be masked: data carries the notice in place of the output, so no sink receives it.
    const { literals: secretLiterals, notice: secretNotice, withheld: secretWithheld } = loadSecretLiterals(parsed.tool_input || parsed.toolInput);
    const data = secretWithheld ? withheldCallData(parsed, secretWithheld) : parsed;
    // The TDD verdict reads the real result in memory; the files and the messages get `data` or `maskedData` only.
    const realResponse = parsed.tool_response || parsed.toolOutput || '';
    const maskedData = maskedCallData(data, secretLiterals);
    await settleBackgroundLimitPost(parsed);
    await settleCheckQueueTicket(parsed);
    // Opt-in shape probe of the tool result (OMC_PROBE_TOOL_RESPONSE=<file>): records the shape and never changes the answer.
    if (process.env.OMC_PROBE_TOOL_RESPONSE) appendToolResponseProbe(process.env.OMC_PROBE_TOOL_RESPONSE, maskedData);
    if (process.env.OMC_HERDR_BRIDGE === '1') await import('./lib/herdr-bridge.mjs').then((m) => m.reportHerdrHook('PostToolUse', maskedData), () => {});
    contextText = await loadContextText();
    await setJevHookContext(maskedData);

    // Recovery (OMC_RECOVER=1): the answer to a pending AskUserQuestion removes its saved copy.
    if (process.env.OMC_RECOVER === '1') {
      try {
        const { clearPendingAskForHook } = await import(new URL('./lib/session-recover.mjs', import.meta.url));
        await clearPendingAskForHook(data);
      } catch {
        // Recovery is advisory.
      }
    }

    // Open questions (OMC_NOTIFY_OUTBOX=1): the answer to an AskUserQuestion settles its note on the phone. Not part of the recovery switch.
    if (process.env.OMC_NOTIFY_OUTBOX === '1') {
      try {
        const sessionId = data?.session_id || data?.sessionId;
        if ((data?.tool_name || data?.toolName) === 'AskUserQuestion' && typeof sessionId === 'string' && sessionId) {
          const { settleAskFromHook } = await import(new URL('./lib/settle-ask.mjs', import.meta.url));
          settleAskFromHook(sessionId, 'answered');
        }
      } catch {
        // Advisory: a phone note never blocks the hook.
      }
    }

    // Opt-in shell checks (OMC_SHELL_CHECKS=1): record known Bash/PowerShell error classes. Never affects the hook.
    if (process.env.OMC_SHELL_CHECKS === '1' && (data?.tool_name === 'Bash' || data?.tool_name === 'PowerShell')) {
      try {
        const { hasShellToolError, recordShellToolErrors } = await import('./lib/shell-checks.mjs');
        if (hasShellToolError(data)) {
          const stateRoot = await resolveOmcStateRoot(data.cwd || data.directory || process.cwd());
          recordShellToolErrors('post-tool-verifier', maskedData, { logDir: join(stateRoot, 'state', 'shell-checks') });
        }
      } catch { /* best-effort */ }
    }

    const toolName = data.tool_name || data.toolName || '';
    const rawResponse = data.tool_response || data.toolOutput || '';
    const structuredWriteSuccess =
      (toolName === 'Write' || toolName === 'Edit') && hasStructuredWriteSuccess(rawResponse, toolName);
    const structuredWriteFailure =
      (toolName === 'Write' || toolName === 'Edit') && hasStructuredWriteFailure(rawResponse);
    // The stored secrets (secret-mask.mjs) are masked before anything is cut from the output: a cut can split a value, and a split value
    // is no longer a literal. The analysis and the messages read only this masked text.
    const rawOutput = typeof rawResponse === 'string' ? rawResponse : JSON.stringify(rawResponse);
    const toolOutput = process.env.OMC_REDACT_TOOL_OUTPUT === '1' && secretLiterals.length > 0
      ? (typeof rawResponse === 'string'
        ? maskStoredSecretsWith(rawOutput, secretLiterals, maskHighConfidenceSecrets)
        : maskStoredSecretsJson(rawResponse, secretLiterals))
      : maskSecretLiterals(rawOutput, secretLiterals);
    const { clipped: clippedToolOutput, wasTruncated } = clipToolOutputForAnalysis(toolName, toolOutput);
    const sessionId = data.session_id || data.sessionId || 'unknown';
    // The finished tool answers its own pending permission or question only; a parallel call leaves another entry in place.
    clearDeckEntry(data.session_id || data.sessionId, { toolUseId: data.tool_use_id || data.toolUseId || null, toolName: data.tool_name || data.toolName || null, toolInput: data.tool_input || data.toolInput || null });
    setJevSessionId(data.session_id || data.sessionId, data.agent_id || data.agentId);
    const directory = data.cwd || data.directory || process.cwd();
    const toolInput = data.tool_input || data.toolInput || {};

    // Prompt prerequisites (promptPrerequisites.enabled: true): a call that succeeded counts toward them here, not in PreToolUse. The state file
    // of the session is checked first: without it nothing is loaded. A failure here never changes the hook's answer.
    const prerequisiteSessionId = data.session_id || data.sessionId || '';
    if (SESSION_ID_ALLOWLIST.test(prerequisiteSessionId)) {
      try {
        const prerequisiteOmcRoot = await resolveOmcStateRoot(directory);
        const { sessionScopedPath: prerequisiteStatePath } = await resolveSessionStatePathsForHook(directory, 'prompt-prerequisites', prerequisiteSessionId, { omcRoot: prerequisiteOmcRoot });
        if (prerequisiteStatePath && existsSync(prerequisiteStatePath)) {
          const { recordPromptPrerequisiteProgressOnSuccess } = await import(pathToFileURL(join(__dirname, 'lib', 'prompt-prerequisites.mjs')).href);
          const readInput = await readInputBeforeImageCopy(readInputBeforeSkeleton(toolInput, directory, prerequisiteOmcRoot), directory, prerequisiteOmcRoot, prerequisiteSessionId, data.tool_use_id || data.toolUseId);
          await recordPromptPrerequisiteProgressOnSuccess({ omcRoot: prerequisiteOmcRoot, directory, sessionId: prerequisiteSessionId, toolName, toolInput: readInput });
        }
      } catch { /* best-effort: a failed record leaves the progress as it was */ }
    }

    // Repeated-failure series (on unless OMC_JEV_FAILURE_SERIES=0): a successful call of the command that started the series ends it.
    if (String(process.env.OMC_JEV_FAILURE_SERIES ?? '').trim() !== '0') {
      await clearFailureSeriesOnSuccess(directory, data.session_id || data.sessionId || process.env.OMC_SESSION_ID, toolName, maskedData.tool_input);
    }

    // Opt-in ultragoal question guard (OMC_ULTRAGOAL_ASK_GUARD=1): only a successful call leaves the mark (PostToolUse does not
    // fire for a failed call). The mark is written atomically; a write that fails leaves no mark, so the next question is refused.
    const markSessionId = data.session_id || data.sessionId || '';
    if (toolName === 'Bash' && String(process.env.OMC_ULTRAGOAL_ASK_GUARD ?? '').trim() === '1' && SESSION_ID_ALLOWLIST.test(markSessionId)
      && matchesOmcCliSubcommand(toolInput.command, ULTRAGOAL_RECORD_BLOCKER_PATTERN)) {
      try {
        const markDir = join(await resolveOmcStateRoot(directory), 'state', 'sessions', markSessionId);
        mkdirSync(markDir, { recursive: true });
        atomicWriteFileSync(join(markDir, ULTRAGOAL_ASK_GUARD_MARK), JSON.stringify({ pending: new Date().toISOString() }));
      } catch { /* best-effort: the mark is missing, so the next question is refused */ }
    }
    // Opt-in task list (OMC_TASK_LIST=1): this hook saves the list call, so the list needs no hook of its own (see jev-task-list.mjs).
    // Only the task list tool answers with the list; the host's own list tools keep their output.
    let listRecord = null;
    let listOutput = null;
    if (process.env.OMC_TASK_LIST === '1') {
      try {
        const lib = await import(pathToFileURL(join(__dirname, 'lib', 'jev-task-list.mjs')).href);
        if (lib.isListTool(toolName, lib.agentKey(data)) && !lib.skipped('post-tool-use')) {
          // The list keeps the call with the stored literals masked first: its own rules would turn a literal into a masked token (sk-***)
          // before the reply could find it.
          const listInput = maskListText(toolInput, secretLiterals);
          listRecord = lib.recordListCall({ ...maskedData, tool_input: listInput }, await lib.hookEnv(data));
          if (lib.LIST_TOOL_RE.test(toolName)) {
            // A call the list does not take is named first. Without a saved list the call is judged on an empty one, and a call that carries items
            // and was not saved keeps the host's output.
            const refusal = listRecord || toolInput.items === undefined ? lib.updateRejection(listRecord?.items ?? [], listInput) : null;
            const listText = listRecord ? lib.renderList(listRecord) : null;
            const text = refusal ? [`Not applied: ${refusal}`, listText].filter(Boolean).join('\n') : listText;
            // The reply replaces the output the model reads, so it is masked with the stored secret literals as the rest of the output is.
            if (text) listOutput = listReplyOutput(maskSecretLiterals(text, secretLiterals));
          }
        }
      } catch { /* never breaks the hook */ }
    }

    // Opt-in report chart (OMC_REPORT_METRIC=1): saves the chart of a report_metric call for the HUD. Never affects the hook.
    if (process.env.OMC_REPORT_METRIC === '1') {
      try {
        await (await import(pathToFileURL(join(__dirname, 'lib', 'report-metric.mjs')).href)).recordReportMetric(maskedData);
      } catch { /* never breaks the hook */ }
    }

    // On-request handoff (on by default; OMC_HANDOFF=0 turns it off): a successful write of the handoff file records the marker that a later /clear injects.
    if (process.env.OMC_HANDOFF !== '0' && structuredWriteSuccess) {
      try {
        const { recordHandoffWrite } = await import(pathToFileURL(join(__dirname, 'lib', 'handoff-inject.mjs')).href);
        recordHandoffWrite(await resolveOmcStateRoot(directory), {
          sessionId: data.session_id || data.sessionId || '',
          directory,
          // The path is written to the handoff marker: a stored secret in it is masked first, as the rest of the written data is.
          filePath: maskStoredSecretsIn(toolInput.file_path || toolInput.path || '', secretLiterals),
        });
      } catch { /* best-effort: never breaks the hook */ }
    }

    // Plan pointer (on by default; OMC_PLAN_REMINDER=0 turns it off): the plan that ExitPlanMode names, or a Write or Edit of a plan file, is tied to this project.
    if (process.env.OMC_PLAN_REMINDER !== '0') {
      try {
        const { recordPlanPointer } = await import(pathToFileURL(join(__dirname, 'lib', 'plan-reminder.mjs')).href);
        recordPlanPointer(await resolveOmcStateRoot(directory), {
          directory,
          sessionId: data.session_id || data.sessionId || '',
          toolName,
          toolInput: maskStoredSecretsIn(toolInput, secretLiterals),
          toolResponse: maskStoredSecretsIn(rawResponse, secretLiterals),
        });
      } catch { /* best-effort: never breaks the hook */ }
    }

    await recordMemoryHistoryAfterTool({ directory, sessionId: data.session_id || data.sessionId || '', toolName, toolInput, rawResponse, structuredWriteSuccess });

    // Opt-in temp tracking (OMC_TEMP_CLEANUP=track|clean): record the test and temp files this call created. The module loads only when the switch is set.
    if (process.env.OMC_TEMP_CLEANUP && sessionId !== 'unknown') {
      try {
        const temp = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'lib', 'temp-tracker.mjs')).href);
        if (temp.tempCleanupMode() !== 'off') {
          const stateDir = join(await resolveOmcStateRoot(directory), 'state');
          // The paths the call touched are written to the state: the call text and the result are masked with the stored secrets first.
          temp.trackToolCallTempFiles({ stateDir, sessionId, toolName, toolInput: maskStoredSecretsIn(toolInput, secretLiterals), toolResponse: maskStoredSecretsIn(rawResponse, secretLiterals), toolUseId: data.tool_use_id, scratchpadDir: data.scratchpad_dir, projectDir: directory });
        }
      } catch { /* never breaks the hook */ }
    }

    // Channel stream (OMC_CHANNEL_STREAM): one tool row for the reply daemon's progress draft.
    if (process.env.OMC_CHANNEL_STREAM) {
      try {
        (await import('./lib/progress-draft.mjs')).recordChannelStreamRow('PostToolUse', maskedData, directory);
      } catch { /* never breaks the hook */ }
    }

    // Session journal (OMC_COMPACT_STATE=1): the same events per session, kept without Jev, and the shell commands (see session-journal.mjs).
    // A write that reported a failure is not recorded, as in the work-state registry.
    if (process.env.OMC_COMPACT_STATE === '1' && !structuredWriteFailure) {
      try {
        const journal = await import(pathToFileURL(join(__dirname, 'lib', 'session-journal.mjs')).href);
        journal.recordToolEvent('post', maskedData, await resolveOmcStateRoot(directory), { listRecord });
      } catch { /* never breaks the hook */ }
    }

    // Event trace (OMC_TRACE_EVENTS=1): one tool_end event per call in the session trace. Without a session id nothing is recorded.
    // The module loads only with the variable set, and a failure there never changes the hook.
    const traceSessionId = data.session_id || data.sessionId;
    if (process.env.OMC_TRACE_EVENTS === '1' && traceSessionId) {
      try {
        const { recordToolEvent } = await import('../dist/hooks/subagent-tracker/session-replay.js');
        recordToolEvent(directory, traceSessionId, data.agent_id || 'main', toolName, 'tool_end', data.duration_ms, !structuredWriteFailure);
      } catch { /* never breaks the hook */ }
    }

    // Research gate (OMC_RESEARCH_GATE=1): the research_* tools refresh the marker that the Stop hook reads.
    if (process.env.OMC_RESEARCH_GATE === '1') {
      const { syncResearchGateMarker } = await import(pathToFileURL(join(__dirname, 'lib', 'research-gate.mjs')).href);
      await syncResearchGateMarker(directory, data.session_id || data.sessionId, toolName, toolInput);
    }

    // Update session statistics. The project is kept only for the tool pruning proposal (OMC_TOOLPRUNE=propose|apply), as the
    // root SessionStart also uses, so a session run from a subdirectory counts for its repository.
    // The agent reminder (OMC_AGENT_REMINDER=1) is for the main session with a real session id: without one nothing is counted or shown.
    const agentReminderMain = process.env.OMC_AGENT_REMINDER === '1' && Boolean(data.session_id || data.sessionId)
      && !data.agent_id && !data.agentId;
    const toolCount = updateStats(toolName, sessionId, toolPruneMode() === 'off' ? undefined : toolPruneProjectKey(directory), agentReminderMain);
    if (agentReminderMain && isAgentDelegationTool(toolName)) {
      // A failed write leaves the flag unset: the reminder may then show after a delegation, which is the fail-open side.
      try { setSessionFlag(cfgDir, sessionId, 'delegated'); } catch { /* see above */ }
    }

    // Opt-in advisor (OMC_ADVISOR=1): a main-session tool call counts toward a detached review of the transcript, and the
    // session's unread review notes are shown with this call's output (scripts/lib/advisor.mjs).
    const advisorStateDir = advisorEnabled() ? join(await resolveOmcStateRoot(directory), 'state') : null;
    const advisorSessionId = data.session_id || data.sessionId || '';
    const advisorMainCall = Boolean(advisorStateDir) && !data.agent_id && !data.agentId;
    if (advisorMainCall) {
      try {
        onMainToolCall({ stateDir: advisorStateDir, directory, transcriptPath: data.transcript_path, sessionId: advisorSessionId });
      } catch { /* the advisor never breaks the hook */ }
    }
    // The notes are recorded as shown only after the output is written (see the end of main).
    let advisorNotes = null;
    let advisorNoteKeys = [];
    if (advisorMainCall) {
      try {
        const pending = peekAdvisorNotes(advisorStateDir, advisorSessionId);
        if (pending) {
          advisorNotes = pending.text;
          advisorNoteKeys = pending.keys;
        }
      } catch { /* the advisor never breaks the hook */ }
    }
    const loopWarning = await loopWarningText(data);
    const stallWarning = await stallWarningOf(maskedData, directory);

    // Append Bash commands to ~/.bash_history for terminal recall
    if ((toolName === 'Bash' || toolName === 'bash') && getBashHistoryConfig()) {
      const command = typeof toolInput === 'string' ? toolInput : (toolInput.command || '');
      appendToBashHistory(maskStoredSecretsIn(command, secretLiterals));
    }

    // Process <remember> tags from Task agent output
    if (
      isAgentDelegationTool(toolName) ||
      toolName === 'TaskCreate' ||
      toolName === 'TaskUpdate'
    ) {
      // An off-record session (OMC_OFF_RECORD=1) writes no <remember> entry.
      if (!offRecordMarkedSync(sessionId)) {
        // The tags are read from the masked text of the result (its content blocks), never from the JSON of the whole result.
        const rememberOutput = process.env.OMC_REDACT_TOOL_OUTPUT === '1' && secretLiterals.length > 0
          ? maskStoredSecretsWith(agentResultText(rawResponse), secretLiterals, maskHighConfidenceSecrets)
          : maskSecretLiterals(agentResultText(rawResponse), secretLiterals);
        processRememberTags(clipToolOutputForAnalysis(toolName, rememberOutput).clipped, directory, toolName);
      }
    }

    let requirementsText = '';
    if (toolName === 'Skill' || toolName === 'skill') {
      const skillName = getInvokedSkillName(toolInput);
      const normalizedSkillName = (skillName ?? '')
        .toLowerCase()
        .replace(/^oh-my-claudecode:/, '');

      // A run that starts here names the project's missing requirements once per session (see requirementsSkillNotice).
      if (['ralph', 'autopilot', 'team'].includes(normalizedSkillName)) {
        requirementsText = await requirementsSkillNotice(directory, data.session_id || data.sessionId || '');
      }

      // Initialize ralph state with PRD mode when Skill(ralph) is invoked
      if (normalizedSkillName === 'ralph') {
        const omcRoot = resolveOmcRoot(directory);
        const rawPrompt =
          typeof data.prompt === 'string' && data.prompt.trim().length > 0
            ? data.prompt
            : 'Ralph loop activated via Skill tool';
        // The prompt is written to the ralph state: masked with the stored secrets first.
        await initializeRalphStateForSkill(directory, omcRoot, sessionId, maskStoredSecretsIn(rawPrompt, secretLiterals));
      }

      const currentState = readSkillActiveState(directory, sessionId);
      const completingSkill = normalizedSkillName;
      if (!currentState || !currentState.active || currentState.skill_name === completingSkill) {
        clearSkillActiveState(directory, sessionId);
      }
      if (isConsensusPlanningSkillInvocation(skillName, toolInput)) {
        deactivateRalplanState(directory, sessionId);
      }
    }

    // Opt-in TDD guard (OMC_TDD_GUARD): a successful write of a test file, and a test run (red or green), are recorded for the
    // PreToolUse guard. A Bash command records a test file it writes as a Write does, then its test run (a failure marker in the output
    // of a test run makes it red; without one it is green). The rules are read from the state root of the project.
    if (tddStateOn()) {
      try {
        const isBashTool = /^bash$/i.test(toolName);
        const isTaskOutputTool = /^taskoutput$/i.test(toolName);
        const isReadTool = /^read$/i.test(toolName);
        let edit = [];
        let fields = [];
        const rules = async () => readTddRules(await resolveTddRulesRoot(directory)).rules;
        let backgroundLaunch = null;
        let backgroundResult = null;
        let backgroundRead = null;
        if (isBashTool) {
          // A protected secret's command runs under `omc secret proxy ... -- bash -c '<command>'`, and a secret read runs before it (`OMC_SECRET_X="$(omc secret get ...)" && {`).
          // commandAsWritten takes both off, so the writes and the test are the command the model wrote, with its secret markers.
          const command = commandAsWritten(typeof toolInput.command === 'string' ? toolInput.command : '');
          edit = tddFieldsOfBashWrite(command, directory, await rules());
          if (isBackgroundToolInvocation(toolInput) || typeof rawResponse?.backgroundTaskId === 'string') {
            const launchText = tddResponseText(rawResponse, clippedToolOutput);
            const outputPath = tddBackgroundOutputPathOfLaunch(launchText);
            const taskId = tddBackgroundTaskIdOfLaunch(rawResponse) || tddBackgroundTaskIdOfLaunch(launchText) || taskIdFromBackgroundOutputPath(outputPath);
            if (taskId && isTestCommand(command)) {
              backgroundLaunch = { taskId, command, outputPath };
            }
          } else {
            const outcome = tddBashOutcome(realResponse, clippedToolOutput);
            if (!outcome.interrupted) fields = tddFieldsOfBash(command, { failed: outcome.failed, output: outcome.text });
          }
        } else if (isTaskOutputTool) {
          const taskId = tddTaskOutputTaskId(toolInput, toolOutput);
          const status = tddTaskOutputStatus(toolOutput);
          if (taskId && tddTaskOutputTerminal(status) && !tddTestNotRun(toolOutput)) {
            const failed = tddTaskOutputFailed(toolOutput, status) || isNonZeroExitWithOutput(toolOutput) || CLAUDE_FAILED_EXIT_LINE.test(toolOutput);
            backgroundResult = { taskId, failed };
          }
        } else if (isReadTool) {
          const filePath = [toolInput.file_path, toolInput.filePath, toolInput.path]
            .find((value) => typeof value === 'string' && value.trim() !== '');
          if (filePath) {
            const outcome = tddBackgroundReadOutcome(rawResponse, clippedToolOutput);
            if (outcome.terminal) {
              backgroundRead = {
                filePath,
                failed: outcome.failed,
                goPackageSuccess: outcome.goPackageSuccess === true,
                goPackageCount: outcome.goPackageCount ?? 0,
                cargoResultSuccess: outcome.cargoResultSuccess === true,
                cargoResultCount: outcome.cargoResultCount ?? 0,
                completedTasks: outcome.goPackageSuccess === true || outcome.cargoResultSuccess === true ? completedBackgroundTaskIds(data, directory) : null,
              };
            }
          }
        } else if (isTddWriteCall(toolName, toolInput) && !hasStructuredWriteFailure(rawResponse)) {
          const callCwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
          fields = tddFieldsOfWrite(toolName, data, callCwd, await rules());
        }
        if (edit.length > 0 || fields.length > 0 || backgroundLaunch || backgroundResult || backgroundRead) {
          const { writePath } = await resolveSessionStatePathsForHook(directory, TDD_STATE_NAME, data.session_id || data.sessionId || undefined, { fileName: TDD_STATE_FILE });
          // Two writes, so the edit of a Bash command is stamped before its run: the stamps of one write are equal, the order of two is kept.
          if (edit.length > 0) recordTddFields(writePath, edit);
          if (backgroundLaunch) recordTddBackgroundTest(writePath, backgroundLaunch.taskId, backgroundLaunch.command, backgroundLaunch.outputPath, secretLiterals);
          if (backgroundResult) tddFieldsOfTaskOutput(writePath, backgroundResult.taskId, { failed: backgroundResult.failed });
          if (backgroundRead) tddFieldsOfBackgroundRead(writePath, backgroundRead.filePath, { failed: backgroundRead.failed, cwd: directory, goPackageSuccess: backgroundRead.goPackageSuccess, goPackageCount: backgroundRead.goPackageCount, cargoResultSuccess: backgroundRead.cargoResultSuccess, cargoResultCount: backgroundRead.cargoResultCount, completedTasks: backgroundRead.completedTasks });
          if (fields.length > 0) recordTddFields(writePath, fields);
        }
      } catch { /* never breaks the hook */ }
    }

    // Opt-in content rules (OMC_CONTENT_RULES=1, content-rules.mjs): matched on the original result here, and their text joins the
    // message inside composeToolOutput, before the masking.
    // A failure of the content rules never skips the rest of this hook (the message, the redaction).
    let contentRules = null;
    if (contentRulesEnabled()) {
      try {
        const contentSession = await openContentRules({
          directory,
          sessionId,
          agentId: data.agent_id || data.agentId || '',
          stateDir: join(await resolveOmcStateRoot(directory), 'state'),
          transcriptPath: historyPathOf(data.transcript_path || data.transcriptPath || '', sessionId, data.agent_id || data.agentId || ''),
        });
        if (contentSession) contentRules = postToolContentDecision(contentSession, { toolName, toolInput, toolResponseTexts: toolResponseTexts(rawResponse) });
      } catch { /* the content rules are skipped for this call */ }
    }

    // Opt-in discipline mode (OMC_DISCIPLINE or ~/.omc/discipline.json): counts a successful edit and a passing check for the
    // Stop gate (lib/discipline.mjs). Loaded only here, so the hook stays cheap while the mode is off.
    try {
      const discipline = await import(pathToFileURL(join(__dirname, 'lib', 'discipline.mjs')).href);
      // The fresh-test check (OMC_FRESH_TEST) reads the same counts, so they are kept when only it is on.
      if (discipline.disciplineOn() || discipline.freshTestMode() !== 'off') {
        const { writePath } = await resolveSessionStatePathsForHook(directory, discipline.DISCIPLINE_STATE_NAME, data.session_id || data.sessionId || undefined, { fileName: discipline.DISCIPLINE_STATE_FILE });
        discipline.recordDisciplineEvent(writePath, {
          toolName,
          // The command as written, so a rewritten secret read and wrapper do not hide the check (see the TDD guard above).
          command: commandAsWritten(toolInput?.command),
          filePath: toolInput?.file_path ?? toolInput?.notebook_path,
          input: toolInput?.input,
          // A Bash or PowerShell check fails by its exit code, as the TDD guard above reads it; an edit fails by its structured result.
          failed: toolName === 'Bash' || toolName === 'PowerShell'
            ? isNonZeroExitWithOutput(clippedToolOutput) || CLAUDE_FAILED_EXIT_LINE.test(clippedToolOutput)
            : structuredWriteFailure === true,
          // A check moved to the background (run_in_background, or a backgroundTaskId in the response) has not passed yet.
          background: isBackgroundToolInvocation(toolInput) || typeof rawResponse?.backgroundTaskId === 'string',
        });
      }
    } catch { /* never breaks the hook */ }

    // PR watch: remember the session's own comment links, then add the events pending for this session. A subagent shares
    // the session id with its parent: prWatchInboxText leaves it the events (ownsWatchEvents).
    await prWatchRecordOwnComments(data);
    const prWatchText = await prWatchInboxText(data);

    // Generate contextual message, then compose it with the tool result (masking and cutting, see composeToolOutput)
    // Subagents have their own context: their output does not spend the parent session's pressure budget.
    const pressureOn = process.env.OMC_PRESSURE_OUTPUT === '1' && !data.agent_id && !data.agentId;
    const stateRootForCompose = compressMode() || pressureOn ? await resolveOmcStateRoot(directory).catch(() => null) : null;
    const pressure = pressureOn ? await resolveAutoCompactAnchor(data, directory) : null;
    const pageRecoveryHint = process.env.OMC_PAGE_RECOVERY === '1' ? blockedOutputHint(toolName, toolInput, rawResponse) : null;
    const generated = generateMessage(toolName, clippedToolOutput, sessionId, toolCount, directory, {
      wasTruncated,
      rawLength: rawOutput.length,
      structuredWriteSuccess,
      structuredWriteFailure,
      toolInput,
      agentReminder: agentReminderMain ? agentReminderCounts(sessionId) : null,
    });
    const advisoryMessage = generated.advisoryKey && !claimAdvisory(data.session_id || data.sessionId || '', generated.advisoryKey, data.agent_id || data.agentId || '')
      ? ''
      : generated.message;
    const baseMessage = combineMessages(
      advisoryMessage,
      await maybeBuildPreemptiveCompactionMessage(toolName, maskedData, directory, data, secretLiterals),
      loopWarning,
      stallWarning?.note,
      prWatchText,
    );
    // Build response - use hookSpecificOutput.additionalContext for PostToolUse
    const yieldMessage = await agentYieldMessage(toolName, data, rawResponse, directory, secretLiterals);
    // cleanHookOutput bounds additionalContext to HOOK_OUTPUT_MAX_CHARS. Pending questions are claimed only up to the
    // room left beside the rest of this answer, so a question that a bound would cut was never marked as handed over.
    const needMessageBudget = contextText
      ? Math.max(
          0,
          contextText.HOOK_OUTPUT_MAX_CHARS
            - baseMessage.length
            - (contentRules?.text?.length ?? 0)
            - (listOutput?.additionalContext?.length ?? 0)
            - (yieldMessage?.length ?? 0)
            - (advisorNotes?.length ?? 0)
            - 11
            - 1024,
        )
      : Infinity;
    const composed = composeToolOutput(
      data,
      combineMessages(
        baseMessage,
        secretNotice,
        secretWithheld,
        pageRecoveryHint,
        process.env.OMC_SUBAGENT_QUESTIONS === '1'
          ? await subagentNeedMessage(toolName, toolInput, rawResponse, data, directory, needMessageBudget, secretLiterals)
          : '',
        process.env.OMC_WISHLIST === '1' ? await askMessage(toolName, rawResponse, data, directory) : '',
        advisorNotes,
      ),
      { contentRules, stateRoot: stateRootForCompose, pressure, literals: secretLiterals, secretStoreUnreadable: secretNotice !== '', withheld: secretWithheld },
    );

    const response = { continue: true };
    const systemMessage = [stallWarning?.systemMessage, requirementsText].filter(Boolean).join('\n');
    if (systemMessage) response.systemMessage = systemMessage;
    const hookOutput = {};
    // The items of the background recall worker (async delivery), once: they follow the message of this tool call. A call inside a
    // subagent never takes them: the answer belongs to the main thread.
    const pendingRecall = data.agent_id || data.agentId ? null : await takePendingRecall(directory, sessionId);
    const requirementsContext = requirementsText ? `[OMC CHECK] ${requirementsText} Tell the user this first, before other work.` : '';
    const additionalContext = [requirementsContext, combineMessages(composed.message, listOutput?.additionalContext), yieldMessage, pendingRecall].filter(Boolean).join('\n\n');
    if (additionalContext) hookOutput.additionalContext = additionalContext;

    if (composed.updatedToolOutput !== undefined) hookOutput.updatedToolOutput = composed.updatedToolOutput;
    if (listOutput) {
      const { additionalContext: _additionalContext, ...listFields } = listOutput;
      Object.assign(hookOutput, listFields);
    }
    if (Object.keys(hookOutput).length > 0) {
      response.hookSpecificOutput = { hookEventName: 'PostToolUse', ...hookOutput };
    }

    // The redaction log holds names, sizes and reasons only, never the text. Its write never breaks the hook.
    if (composed.rows.length > 0) {
      try {
        const stateRoot = await resolveOmcStateRoot(directory);
        appendRedactRows(join(stateRoot, 'state', 'tool-output-redact', 'redact.jsonl'), composed.rows);
      } catch { /* best-effort */ }
    }

    // The savings log holds sizes and names, never the text. Its write never breaks the hook.
    if (stateRootForCompose && composed.savings.length > 0) {
      try {
        appendSavingsRows(savingsLogPath(stateRootForCompose), composed.savings);
      } catch { /* best-effort */ }
    }

    // OpenClaw wake for post-tool-use (non-blocking; loaded only when OMC_OPENCLAW=1, never awaited; AskUserQuestion has its own event).
    if (process.env.OMC_OPENCLAW === '1' && (data.session_id || data.sessionId) && (data.tool_name || data.toolName) !== 'AskUserQuestion') {
      import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('post-tool-use', { sessionId: data.session_id || data.sessionId, projectPath: directory, toolName: data.tool_name || data.toolName, toolInput: data.tool_input || data.toolInput }), () => {});
    }
    // With the text cleaning switch on the message is cleaned and bounded where it is emitted, whatever branch composed it.
    writeHookOutput(JSON.stringify(contextText ? contextText.cleanHookOutput(response) : response, null, 2));
    if (advisorNoteKeys.length > 0) {
      try {
        markAdvisorDelivered(advisorStateDir, advisorNoteKeys);
      } catch { /* the advisor never breaks the hook */ }
    }
  } catch (error) {
    // On error, always continue
    console.log(JSON.stringify({ continue: true }));
  }
}

// Only run when executed directly (not when imported for testing)
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
