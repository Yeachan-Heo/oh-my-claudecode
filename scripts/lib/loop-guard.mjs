// Loop guard for PreToolUse (opt-in OMC_LOOP_GUARD=warn|stop, off by default; loaded lazily by pre-tool-enforcer.mjs).
// OMC_LOOP_GUARD_AGENTS=type=mode[:warnAt[:stopAt]],... sets the mode and the counts for one agent type (agent_type of the hook
// input), see resolveGuardSettings.
//
// Per session and agent, and per prompt id: the count of identical consecutive calls (tool name and input, the same
// signature as tool-loop-warning.mjs). A new prompt id starts over. The call that reaches the warn count gets a note.
// In stop mode the call that reaches the stop count is refused, and the refusal ends the turn (continue:false). A failure
// series that ends in stop mode marks its call as stopped (markLoopGuardStopped): that call is refused until the prompt
// changes or a write tool (Edit, Write, MultiEdit, NotebookEdit) goes through. Without a prompt id no mark is stored, since
// the mark could then never end. A read streak and an edit spiral only add notes.
//
// The count idea and the turn stop come from openclaw docs/tools/loop-detection.md (MIT): the count compares the call, not
// its result, so failed calls count too. The read streak comes from qwen-code docs/design/tool-exploration-convergence.md
// (Apache-2.0); the edit spiral from TokenEconomizer loopguard (MIT). The texts and the code are our own.
//
// State: <state root>/state/sessions/<session>/loop-guard-<main or agent id>.json, written under a lock file. Only
// digests, counters and the file paths of the edit spiral are kept; no tool input or output.

import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { withStateFileLockAtPathSync } from './state-lock.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';
import { JUDGE_BUDGET_MS, judgeRule } from './content-rule-judge.mjs';
import { callSignature, isExempt, loopWarningConfig } from '../tool-loop-warning.mjs';
import { reportStuckHint } from './report-stuck-hint.mjs';

const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/; // the pattern of the canonical session path helper
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Host names of the OMC lsp and ast-grep search tools (MCP server t of the plugin).
const OMC_READ_TOOL_PREFIX = 'mcp__plugin_oh-my-claudecode_t__lsp_';
const OMC_READ_TOOL_SUFFIX = '__ast_grep_search';
const DEFAULT_WARN_AT = 3;
const DEFAULT_STOP_AT = 20;
const DEFAULT_READ_STREAK_AT = 100;
const DEFAULT_SPIRAL_EDITS = 8;
const LOCK_ATTEMPTS = 50;
const LOCK_BUSY_MS = 600;
const LOCK_PROBE_MS = 900;
const LOCK_TOTAL_MS = 1800;
// A Bash command that checks the work: a run of these resets the edit spiral.
const VERIFY_COMMAND = /\b(?:test|vitest|pytest|tsc|eslint)\b|\bcargo test\b|\bgo test\b/;
// The spiral judge (the content-rule-judge point): an answer of 'stuck' or 'progress' changes the note wording only.
const SPIRAL_CLASSIFIER = {
  verdict: {
    type: 'choice',
    question: 'Are the edits to this file stuck, repeating fixes that do not converge, or making progress?',
    choices: ['stuck', 'progress'],
  },
};
const AGENT_OVERRIDE_MODES = new Set(['off', 'warn', 'stop']);
const POSITIVE_INTEGER = /^[1-9]\d*$/;
const JOURNAL_EVENT_INVALID_AGENTS = 'invalid-agent-override';
const JOURNAL_VALUE_MAX = 200;

/** The mode of the guard: 'warn' or 'stop' when set to that value, else 'off'. */
export function loopGuardMode(env = process.env) {
  const value = String(env.OMC_LOOP_GUARD ?? '').trim();
  return value === 'warn' || value === 'stop' ? value : 'off';
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** The thresholds of the guard; a value that is not a positive integer keeps its default (0 disables the read streak). */
export function loopGuardConfig(env = process.env) {
  return {
    mode: loopGuardMode(env),
    warnAt: positiveInt(env.OMC_LOOP_GUARD_WARN_AT, DEFAULT_WARN_AT),
    stopAt: positiveInt(env.OMC_LOOP_GUARD_STOP_AT, DEFAULT_STOP_AT),
    readStreakAt: nonNegativeInt(env.OMC_LOOP_GUARD_READ_STREAK, DEFAULT_READ_STREAK_AT),
    spiralEdits: positiveInt(env.OMC_LOOP_GUARD_SPIRAL_EDITS, DEFAULT_SPIRAL_EDITS),
  };
}

/**
 * OMC_LOOP_GUARD_AGENTS: comma-separated `type=mode[:warnAt[:stopAt]]` entries, the type matched exactly. Returns a Map from
 * type to { mode, warnAt, stopAt } (a count that is not given is undefined), or null when the list is malformed. An empty
 * list is an empty Map. A malformed list is ignored as a whole, never per entry. In stop mode the refusal drops the notes, so a
 * warn count that is not below the effective stop count can never show a note: such an entry is malformed too.
 */
function parseAgentOverrides(value, env) {
  const text = String(value ?? '').trim();
  const entries = new Map();
  if (!text) return entries;
  const global = loopGuardConfig(env);
  for (const segment of text.split(',')) {
    const entry = segment.trim();
    const eq = entry.indexOf('=');
    if (eq <= 0) return null;
    const type = entry.slice(0, eq);
    if (/\s/.test(type) || entries.has(type)) return null;
    const [mode, ...counts] = entry.slice(eq + 1).split(':');
    if (!AGENT_OVERRIDE_MODES.has(mode) || counts.length > 2) return null;
    if (!counts.every((count) => POSITIVE_INTEGER.test(count))) return null;
    const warnAt = counts[0] === undefined ? undefined : Number(counts[0]);
    const stopAt = counts[1] === undefined ? undefined : Number(counts[1]);
    if (mode === 'stop' && (warnAt ?? global.warnAt) >= (stopAt ?? global.stopAt)) return null;
    entries.set(type, { mode, warnAt, stopAt });
  }
  return entries;
}

/**
 * The settings of the guard for one agent type (hook input agent_type): the OMC_LOOP_GUARD_AGENTS entry for that exact type
 * sets its mode and the counts it gives, the rest comes from the global switches. Without an entry, the global settings.
 */
export function resolveGuardSettings(agentType, env = process.env) {
  const global = loopGuardConfig(env);
  const entry = typeof agentType === 'string' && agentType ? parseAgentOverrides(env.OMC_LOOP_GUARD_AGENTS, env)?.get(agentType) : undefined;
  if (!entry) return global;
  return {
    ...global,
    mode: entry.mode,
    warnAt: entry.warnAt ?? global.warnAt,
    stopAt: entry.stopAt ?? global.stopAt,
  };
}

/**
 * One row in the guard journal (<state root>/state/loop-guard/loop-guard.jsonl) for a malformed OMC_LOOP_GUARD_AGENTS value.
 * A value is journaled once: a later call with the same value adds no row. A row that cannot be written leaves no marker,
 * so a later call writes it. Fail-open.
 */
async function journalInvalidAgents(value, directory) {
  try {
    const text = value.slice(0, JOURNAL_VALUE_MAX);
    const path = join(await resolveOmcStateRoot(directory), 'state', 'loop-guard', 'loop-guard.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    // One marker per value: the exclusive create lets one of two concurrent hooks write, and no call reads the journal.
    const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
    const marker = join(dirname(path), `invalid-agents-${digest}`);
    writeFileSync(marker, '', { flag: 'wx' });
    try {
      appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), event: JOURNAL_EVENT_INVALID_AGENTS, value: text })}\n`, 'utf8');
    } catch {
      rmSync(marker, { force: true });
    }
  } catch {
    // the journal never breaks the hook
  }
}

const isReadCall = (tool) => READ_TOOLS.has(tool)
  || tool.startsWith(OMC_READ_TOOL_PREFIX)
  || tool.endsWith(OMC_READ_TOOL_SUFFIX);

function filePathOf(input) {
  const path = input && typeof input === 'object' ? (input.file_path ?? input.notebook_path) : undefined;
  return typeof path === 'string' ? path : '';
}

function freshState(promptId) {
  return { promptId, lastSig: '', count: 0, stoppedSig: '', readStreak: 0, edits: {}, spiralNoted: {} };
}

function readState(path, promptId) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return freshState(promptId);
  }
  if (!raw || typeof raw !== 'object' || raw.promptId !== promptId) return freshState(promptId);
  const text = (value) => (typeof value === 'string' ? value : '');
  const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0);
  const edits = {};
  if (raw.edits && typeof raw.edits === 'object') {
    for (const [file, value] of Object.entries(raw.edits)) {
      if (count(value) > 0) edits[file] = value;
    }
  }
  const noted = {};
  if (raw.spiralNoted && typeof raw.spiralNoted === 'object') {
    for (const [file, value] of Object.entries(raw.spiralNoted)) {
      if (value === true) noted[file] = true;
    }
  }
  return {
    promptId,
    lastSig: text(raw.lastSig),
    count: count(raw.count),
    stoppedSig: text(raw.stoppedSig),
    readStreak: count(raw.readStreak),
    edits,
    spiralNoted: noted,
  };
}

/** The state file of the hook input's context, or '' when the session id is missing or not accepted. */
async function statePathOf(data, directory) {
  const session = typeof data.session_id === 'string' ? data.session_id : '';
  if (!SESSION_ID_PATTERN.test(session)) return '';
  const agent = typeof data.agent_id === 'string' ? data.agent_id : '';
  const agentPart = agent ? agent.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) : 'main';
  const paths = await resolveSessionStatePathsForHook(directory, 'loop-guard', session, { fileName: `loop-guard-${agentPart}.json` });
  return paths.writePath || '';
}

/** Reads the state of the prompt, applies change to it and writes it back, all under the lock file. Null when the lock is not taken. */
function updateState(path, promptId, change) {
  mkdirSync(dirname(path), { recursive: true });
  const locked = withStateFileLockAtPathSync(`${path}.lock`, () => {
    const state = readState(path, promptId);
    const outcome = change(state);
    atomicWriteFileSync(path, JSON.stringify(state));
    return outcome;
  }, true, LOCK_ATTEMPTS, LOCK_BUSY_MS, LOCK_PROBE_MS, LOCK_TOTAL_MS);
  return locked.acquired ? locked.value : null;
}

const warnNote = (tool, count, hint) => withHint(`loop guard: the same ${tool} call ${count} times in a row. Change your approach.`, hint);
const readNote = (count) => `loop guard: ${count} read-only calls in a row. Act on what you have, or change the plan.`;

function spiralNote(file, count, verdict) {
  if (verdict === 'stuck') return `loop guard: the edits to ${file} look stuck. Change the approach instead of another edit.`;
  if (verdict === 'progress') return `loop guard: the edits to ${file} are progressing. Run the checks to confirm before the next edit.`;
  return `loop guard: ${count} edits to ${file} in this prompt without a check run. Run the tests or the linter before editing again.`;
}

// The report_stuck pointer (empty unless OMC_REPORT_STUCK=1) ends the refusal reason and the warn note.
const withHint = (text, hint) => (hint ? `${text} ${hint}` : text);

function countDeny(tool, count, hint) {
  return {
    reason: withHint(`Loop guard: ${tool} was called ${count} times in a row with the same input. Change the approach or end the turn.`, hint),
    stopReason: `Loop guard stopped ${tool} after ${count} identical calls.`,
  };
}

function stoppedDeny(tool, hint) {
  return {
    reason: withHint(`Loop guard: ${tool} with this input failed in a series and stays refused until the prompt changes. Change the approach.`, hint),
    stopReason: `Loop guard stopped ${tool} after a failure series.`,
  };
}

// The judge answers only for the wording of the spiral note; a missing, late or off judge leaves the default wording.
function spiralVerdict(tool, file, sessionId) {
  try {
    const answer = judgeRule({ classifier: SPIRAL_CLASSIFIER, state: { tool, input: file, intent: '' }, sessionId, budget: { left: JUDGE_BUDGET_MS } });
    return answer?.facts?.choice?.verdict;
  } catch {
    return undefined;
  }
}

/**
 * One PreToolUse call. Returns null (no note, no refusal), { note } for the note that rides on the output, or { deny } with
 * the refusal reason and the stop reason. Errors and a lock that is not taken give null: the guard never blocks a broken state.
 */
export async function evaluateLoopGuard(data, directory, env = process.env) {
  const list = String(env.OMC_LOOP_GUARD_AGENTS ?? '').trim();
  if (list && parseAgentOverrides(list, env) === null) await journalInvalidAgents(list, directory);
  const config = resolveGuardSettings(data?.agent_type ?? data?.agentType, env);
  if (config.mode === 'off') return null;
  const tool = typeof data?.tool_name === 'string' ? data.tool_name : '';
  if (!tool) return null;
  const input = data.tool_input ?? {};
  const path = await statePathOf(data, directory);
  if (!path) return null;
  const promptId = typeof data.prompt_id === 'string' ? data.prompt_id : '';
  const hint = reportStuckHint(env);

  if (isExempt(tool, input, loopWarningConfig(env).mcpSuffixes)) {
    updateState(path, promptId, (state) => {
      state.lastSig = '';
      state.count = 0;
    });
    return null;
  }

  const sig = callSignature(tool, input);
  const file = filePathOf(input);
  const verify = tool === 'Bash' && VERIFY_COMMAND.test(String(input?.command ?? ''));
  const outcome = updateState(path, promptId, (state) => {
    const result = { notes: [], deny: null, spiral: null };
    if (sig === state.lastSig) {
      state.count += 1;
    } else {
      state.lastSig = sig;
      state.count = 1;
    }
    if (state.count === config.warnAt) result.notes.push(warnNote(tool, state.count, hint));

    if (isReadCall(tool)) {
      state.readStreak += 1;
      if (config.mode === 'stop' && config.readStreakAt > 0 && state.readStreak === config.readStreakAt) {
        result.notes.push(readNote(state.readStreak));
      }
    } else {
      // Any other call breaks the streak: it counts consecutive reads only.
      state.readStreak = 0;
    }

    if (WRITE_TOOLS.has(tool) && file) {
      state.edits[file] = (state.edits[file] ?? 0) + 1;
      if (state.edits[file] >= config.spiralEdits && !state.spiralNoted[file]) {
        state.spiralNoted[file] = true;
        result.spiral = { file, count: state.edits[file] };
      }
    }
    if (verify) {
      state.edits = {};
      state.spiralNoted = {};
    }

    if (config.mode === 'stop') {
      if (state.stoppedSig && sig === state.stoppedSig) result.deny = stoppedDeny(tool, hint);
      else if (state.count >= config.stopAt) result.deny = countDeny(tool, state.count, hint);
    }
    // A write that goes through changes the state the failed call ran on, so the series mark is cleared.
    if (WRITE_TOOLS.has(tool) && !result.deny) state.stoppedSig = '';
    return result;
  });
  if (!outcome) return null;
  if (outcome.deny) return { deny: outcome.deny };

  const notes = [...outcome.notes];
  if (outcome.spiral) {
    notes.push(spiralNote(outcome.spiral.file, outcome.spiral.count, spiralVerdict(tool, outcome.spiral.file, data.session_id)));
  }
  return notes.length > 0 ? { note: notes.join('\n') } : null;
}

/**
 * A failure series that ended in stop mode (post-tool-use-failure.mjs): the signature of that call is stored, so the same
 * call is refused in the PreToolUse of the same prompt. Does nothing outside stop mode.
 */
export async function markLoopGuardStopped(data, directory, env = process.env) {
  if (resolveGuardSettings(data?.agent_type ?? data?.agentType, env).mode !== 'stop') return;
  const tool = typeof data?.tool_name === 'string' ? data.tool_name : '';
  if (!tool) return;
  const path = await statePathOf(data, directory);
  // Without a prompt id the mark could never end (it lasts until the prompt changes), so no mark is stored.
  const promptId = typeof data.prompt_id === 'string' ? data.prompt_id : '';
  if (!promptId) return;
  if (!path) return;
  const sig = callSignature(tool, data.tool_input ?? {});
  updateState(path, promptId, (state) => {
    state.stoppedSig = sig;
  });
}
