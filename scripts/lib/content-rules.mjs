/**
 * Content rules (OMC_CONTENT_RULES=1, default off): rule files with a `condition` that is matched against the text of a tool
 * call (PreToolUse), a tool response (PostToolUse) or the final assistant text (Stop). With OMC_CONTENT_RULES_WHEN=1 a rule may
 * hold a `when` block (checked on the call, see content-rule-when.mjs) and classifier judges (content-rule-judge.mjs), and a
 * rule may have a `when` block without a condition. The discovery, the parsing and the
 * matching live in the rules injector (dist/hooks/rules-injector, from src/hooks/rules-injector). This module runs them
 * for the hooks and keeps the state of one agent of one session: the parsed rule files (an index keyed by file, valid while
 * mtime and size agree), the rules that fired, and the rules disabled after a timeout. Its log rows never hold rule text
 * or matched text, only the rule path and the reason.
 */

import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { appendRegularFile } from './regular-file.mjs';
import { withStateFileLockSync } from './state-lock.mjs';
import { isAuthenticationError, isContextLimitStop, isUserAbort } from './stop-reasons.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';
import { contextKeysOf, exitCodeOf, intentOf, judgeKeysHold, judgeKeysOf, RECENT_CALLS, recentCallsOf, whenHolds, whenIsValid } from './content-rule-when.mjs';
import { readTranscriptTail } from './transcript-reader.mjs';
import { JUDGE_BUDGET_MS, classifierIsValid, judgeRule } from './content-rule-judge.mjs';

/** Bytes of one rule text in a deny reason, a Stop reason or a remind text. */
export const CONTENT_RULE_TEXT_BYTES = 2000;
/** Bytes of all remind texts added to one PreToolUse or PostToolUse output. */
export const CONTENT_REMIND_TOTAL_BYTES = 4000;

const INDEX_FILE = 'content-rules-index.json';

function runtimeBase() {
  return process.env.CLAUDE_PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export function contentRulesEnabled(env = process.env) {
  return env.OMC_CONTENT_RULES === '1';
}

/** The exports of the rules injector that the content rules call. A dist built before them is treated as missing. */
const INJECTOR_EXPORTS = ['collectContentRuleFiles', 'loadContentRule', 'matchContentRules'];


/** Call conditions (`when`) and judges (`classifier`) are read only with OMC_CONTENT_RULES_WHEN=1. */
export function contentRuleWhenEnabled(env = process.env) {
  return env.OMC_CONTENT_RULES_WHEN === '1';
}

let injectorPromise = null;
/** The rules injector module from dist/, or null when dist is not built or predates the content-rule exports. Loaded once per process. */
function loadRulesInjector() {
  injectorPromise ??= import(pathToFileURL(join(runtimeBase(), 'dist', 'hooks', 'rules-injector', 'index.js')).href)
    .then((module) => (INJECTOR_EXPORTS.every((name) => typeof module[name] === 'function') ? module : null))
    .catch(() => null);
  return injectorPromise;
}

/** The safe-regex check of the runtime package, or undefined when the package cannot be loaded (the time limit then stands alone). */
function safeRegexCheck() {
  try {
    const safe = createRequire(join(runtimeBase(), 'package.json'))('safe-regex');
    return (regex) => safe(regex);
  } catch {
    return undefined;
  }
}

function collectStrings(value, out) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) collectStrings(item, out);
  return out;
}

/**
 * The text a PreToolUse rule reads: every string value of the tool input, nested ones too (the edits of MultiEdit, the new_source of
 * NotebookEdit, the description of Bash), one per line. The JSON of the input when it has no string value.
 */
export function toolInputText(toolInput) {
  if (typeof toolInput === 'string') return toolInput;
  if (!toolInput || typeof toolInput !== 'object') return '';
  const strings = collectStrings(toolInput, []);
  return strings.length > 0 ? strings.join('\n') : (JSON.stringify(toolInput) ?? '');
}

/**
 * The texts a PostToolUse rule reads from a tool response: a string as it is; an object's stdout, stderr and result (each one
 * text, so a long stdout does not cut off the stderr after it); the text blocks of a list. Key names and flags of the object are
 * not text. Other values are read as String(value).
 */
const TOOL_RESPONSE_TEXT_FIELDS = ['stdout', 'stderr', 'result'];
export function toolResponseTexts(response) {
  if (typeof response === 'string') return [response];
  if (Array.isArray(response)) {
    return response.filter((block) => block && typeof block.text === 'string').map((block) => block.text);
  }
  if (response && typeof response === 'object') {
    return TOOL_RESPONSE_TEXT_FIELDS.map((key) => response[key]).filter((text) => typeof text === 'string' && text.length > 0);
  }
  return [String(response ?? '')];
}

/** The first `bytes` bytes of text, cut at a character boundary. */
export function capBytes(text, bytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) return text;
  return buffer.subarray(0, bytes).toString('utf8').replace(/\uFFFD+$/u, '');
}

function readJson(path, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function readMemory(path) {
  const memory = readJson(path, {});
  return {
    fired: memory.fired && typeof memory.fired === 'object' ? memory.fired : {},
    disabled: memory.disabled && typeof memory.disabled === 'object' ? memory.disabled : {},
    logged: memory.logged && typeof memory.logged === 'object' ? memory.logged : {},
  };
}

/** Read-modify-write of the state file of one agent under its lock. Fail-open: a state that cannot be written changes nothing. */
function updateMemory(path, mutate) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    withStateFileLockSync(path, () => {
      const memory = readMemory(path);
      mutate(memory);
      atomicWriteFileSync(path, JSON.stringify(memory, null, 2));
    });
  } catch { /* the state never stops the hook */ }
}

/** Writes a JSON state file under its lock. Fail-open, as updateMemory. */
function writeJsonLocked(path, value) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    withStateFileLockSync(path, () => atomicWriteFileSync(path, JSON.stringify(value)));
  } catch { /* the index is a cache: without it the files are parsed again */ }
}

/** One row of content-rules.jsonl in OMC_JEV_LOG_DIR or <state dir>/jev. */
function appendRow(stateDir, row) {
  try {
    const logDir = process.env.OMC_JEV_LOG_DIR || join(stateDir, 'jev');
    mkdirSync(logDir, { recursive: true });
    appendRegularFile(join(logDir, 'content-rules.jsonl'), JSON.stringify({ ts: new Date().toISOString(), point: 'content-rules', ...row }) + '\n');
  } catch { /* logging never breaks the hook */ }
}

function fileStamp(path) {
  try {
    const stat = statSync(path);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * The rules of one agent of one session, ready for matching, or null when the switch is off or there is no session.
 * `stateDir` is the state directory of the hook (the rule log is written under it). A missing dist/ gives an empty rule
 * list, with one `dist-missing` row per session.
 */
export async function openContentRules({ directory, sessionId, agentId = '', stateDir, transcriptPath = '' }) {
  if (!contentRulesEnabled() || !sessionId) return null;
  const agent = agentId || '';
  const memoryFile = `content-rules-${agent ? agent.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) : 'main'}.json`;
  const { writePath: memoryPath } = await resolveSessionStatePathsForHook(directory, 'content-rules', sessionId, { fileName: memoryFile });
  const { writePath: indexPath } = await resolveSessionStatePathsForHook(directory, 'content-rules', sessionId, { fileName: INDEX_FILE });
  const base = { memoryPath, sessionId, agentId: agent, stateDir, rules: [], injector: null };

  const injector = await loadRulesInjector();
  if (!injector) {
    let first = false;
    updateMemory(memoryPath, (memory) => {
      first = !memory.logged['dist-missing'];
      memory.logged['dist-missing'] = true;
    });
    if (first) appendRow(stateDir, { reason: 'dist-missing', session_id: sessionId, agent_id: agent });
    return base;
  }

  const whenOn = contentRuleWhenEnabled();
  const index = readJson(indexPath, { entries: {} });
  // The parsed rules depend on the `when` switch, so an index written with the other setting is not reused.
  const reusable = index.whenOn === whenOn;
  const entries = reusable && index.entries && typeof index.entries === 'object' ? index.entries : {};
  const nextEntries = {};
  const rows = [];
  let changed = !reusable;
  const loaded = [];
  let isSafe; // loaded with the first rule file that has to be parsed: a valid index needs no safe-regex
  for (const file of injector.collectContentRuleFiles(directory)) {
    const stamp = fileStamp(file.path);
    if (!stamp) continue;
    const cached = entries[file.path];
    let entry;
    if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
      // The parsed rule is reused; its display path depends on the working directory of this call.
      entry = cached.result?.rule
        ? { ...cached, result: { rule: { ...cached.result.rule, relativePath: file.relativePath, projectRoot: file.projectRoot } } }
        : cached;
    } else {
      isSafe ??= safeRegexCheck();
      const result = injector.loadContentRule(file, isSafe ? { isSafe } : {});
      entry = { ...stamp, result: result ?? null };
      changed = true;
      if (result?.skip) rows.push({ rule: file.relativePath, reason: result.skip, session_id: sessionId, agent_id: agent });
    }
    nextEntries[file.path] = entry;
    if (entry.result?.rule) loaded.push(entry.result.rule);
  }
  if (Object.keys(entries).some((path) => !(path in nextEntries))) changed = true;
  if (changed) writeJsonLocked(indexPath, { version: 1, whenOn, entries: nextEntries });
  for (const row of rows) appendRow(stateDir, row);

  // A rule whose `when` block or classifier is unusable is skipped; its row is written once per session, not per call.
  for (const rule of loaded) {
    const fault = ruleFault(rule);
    if (!fault) continue;
    const key = `${fault}:${rule.contentHash}`;
    let first = false;
    updateMemory(memoryPath, (memory) => {
      first = !memory.logged[key];
      memory.logged[key] = true;
    });
    if (first) appendRow(stateDir, { rule: rule.relativePath, reason: fault, session_id: sessionId, agent_id: agent });
  }

  const disabled = readMemory(memoryPath).disabled;
  const usable = loaded.filter((rule) => !ruleFault(rule) && !(rule.contentHash in disabled));
  return {
    ...base,
    injector,
    rules: usable,
    context: await readCallContext(usable, { directory, transcriptPath }),
    judgeBudget: { left: JUDGE_BUDGET_MS },
  };
}

/** Why a loaded rule is not usable: 'invalid-classifier' or 'invalid-when', or null when it is usable. */
function ruleFault(rule) {
  if (!Object.values(rule.metadata.classifier ?? {}).every(classifierIsValid)) return 'invalid-classifier';
  return whenIsValid(rule.metadata.when, rule.metadata.classifier) ? null : 'invalid-when';
}

/**
 * What the `when` keys read beyond the call: the start of the last user message (`intent`), the objective of the active
 * ultragoal (`goal`) and the last tool calls of the transcript (`recent_calls`). Only the keys the loaded rules use are read.
 */
async function readCallContext(rules, { directory, transcriptPath }) {
  const keys = new Set(rules.flatMap((rule) => contextKeysOf(rule.metadata.when)));
  const context = {};
  // The judges read the intent too, so it is read when a loaded rule asks a judge, not only when a rule has an intent key.
  const wantsIntent = keys.has('intent')
    || rules.some((rule) => rule.metadata.when !== undefined && judgeKeysOf(rule.metadata.when).length > 0);
  if (wantsIntent || keys.has('recent_calls')) {
    // Null when the transcript cannot be read: the keys then do not hold, instead of holding for an empty transcript.
    const tail = await readCallTail(transcriptPath);
    if (tail !== null) {
      // A cut tail holds only the end of the session. The intent needs a user message in it; recent_calls needs RECENT_CALLS
      // tool calls in it, or an earlier call could be one of the last. Each key is decided on its own.
      if (wantsIntent && (!tail.truncated || tail.entries.some((entry) => entry.kind === 'user'))) context.intent = intentOf(tail.entries);
      const toolCalls = tail.entries.filter((entry) => entry.kind === 'tool_use').length;
      if (keys.has('recent_calls') && (!tail.truncated || toolCalls >= RECENT_CALLS)) context.recentCalls = recentCallsOf(tail.entries);
    }
  }
  if (keys.has('goal')) context.goal = await activeGoalObjective(directory);
  return context;
}

/** The end of a transcript as read by readTranscriptTail, or null when the transcript cannot be read. */
async function readCallTail(transcriptPath) {
  if (!transcriptPath) return null;
  try {
    // The last user message and the last tool calls are at the end; a whole large transcript is not parsed on every call.
    return await readTranscriptTail(transcriptPath);
  } catch {
    return null;
  }
}

/** The objective of the active ultragoal goal, with the runtime's own plan resolution; '' when there is none. */
async function activeGoalObjective(directory) {
  try {
    const artifacts = await import(pathToFileURL(join(runtimeBase(), 'dist', 'ultragoal', 'artifacts.js')).href);
    const planId = await artifacts.resolveActivePlanId(directory);
    const plan = await artifacts.readUltragoalPlan(directory, planId);
    const goal = plan.goals?.find((candidate) => candidate.id === plan.activeGoalId);
    return typeof goal?.objective === 'string' ? goal.objective : '';
  } catch {
    return '';
  }
}

/**
 * Match the rules of a session against one text. A rule whose own condition timed out is disabled for the rest of the session
 * and logged (row `timeout`). A rule that was not decided (row `text-truncated` or `call-budget`) is logged and not disabled:
 * the caller sees it in `skipped`. Returns { matches, skipped }.
 */
function matchRules(session, input, isSpent) {
  if (!session?.injector || session.rules.length === 0) return { matches: [], skipped: [] };
  const { matches, timedOut, skipped, truncated } = session.injector.matchContentRules(session.rules, input);
  for (const rule of timedOut) {
    session.rules = session.rules.filter((candidate) => candidate !== rule);
    updateMemory(session.memoryPath, (memory) => { memory.disabled[rule.contentHash] = rule.relativePath; });
    appendRow(session.stateDir, { rule: rule.relativePath, reason: 'timeout', session_id: session.sessionId, agent_id: session.agentId });
  }
  for (const rule of skipped) {
    appendRow(session.stateDir, { rule: rule.relativePath, reason: truncated ? 'text-truncated' : 'call-budget', session_id: session.sessionId, agent_id: session.agentId });
  }
  return {
    matches: matches.filter((rule) => !isSpent(rule) && ruleMatches(session, rule, input)),
    skipped,
  };
}

/**
 * The `when` block of a rule, checked on the call after its text condition matched. The keys of the call go first; the judge
 * is asked only when they hold, and then its facts decide the judge keys.
 */
function ruleMatches(session, rule, input) {
  const { when } = rule.metadata;
  if (when === undefined) return true;
  if (!whenHoldsFor(session, rule, input)) return false;
  if (judgeKeysOf(when).length === 0) return true;
  return judgeKeysHold(when, judgeFactsOf(session, rule, input));
}

/** Whether the non-judge keys of the rule's when block hold for the call. A rule without a when block always holds. */
function whenHoldsFor(session, rule, input) {
  const { when } = rule.metadata;
  return when === undefined || whenHolds(when, { ...input, ...session.context, injector: session.injector, projectRoot: rule.projectRoot });
}

/** The judge's facts for one rule and call, or null when no answer counts. A judge error is logged with its short reason only. */
function judgeFactsOf(session, rule, input) {
  const outcome = judgeRule({
    classifier: rule.metadata.classifier,
    state: {
      tool: input.toolName,
      input: input.on === 'tool-input' ? input.text : input.inputText,
      output: input.on === 'tool-input' ? undefined : input.text,
      intent: session.context?.intent,
    },
    sessionId: session.sessionId,
    budget: session.judgeBudget,
  });
  if (!outcome) return null;
  if (outcome.error) {
    appendRow(session.stateDir, { rule: rule.relativePath, reason: 'judge-error', detail: outcome.error, session_id: session.sessionId, agent_id: session.agentId });
    return null;
  }
  return outcome.facts;
}

function ruleText(rule) {
  return `[RULE ${rule.relativePath}] ${capBytes(rule.content, CONTENT_RULE_TEXT_BYTES)}`;
}

/** Records the keys as fired in the state (a remind rule that ran once, a Stop rule that blocked once). */
function markFired(session, keys) {
  if (keys.length === 0) return;
  updateMemory(session.memoryPath, (memory) => {
    for (const key of keys) memory.fired[key] = true;
  });
}

/** Joins the remind texts of the rules up to the byte limit of one output. A once-rule that has fired is left out. */
function remindOf(session, rules) {
  const fresh = rules.filter((rule) => rule.metadata.repeat === 'always' || !isFired(session, rule.contentHash));
  if (fresh.length === 0) return null;
  let text = '';
  const used = [];
  for (const rule of fresh) {
    const block = ruleText(rule);
    const candidate = text ? `${text}\n\n${block}` : block;
    if (Buffer.byteLength(candidate, 'utf8') > CONTENT_REMIND_TOTAL_BYTES) break;
    text = candidate;
    used.push(rule);
  }
  if (!text) return null;
  const onceKeys = used.filter((rule) => rule.metadata.repeat !== 'always').map((rule) => rule.contentHash);
  return { text, commit: () => markFired(session, onceKeys) };
}

function isFired(session, key) {
  return Boolean(readMemory(session.memoryPath).fired[key]);
}

/**
 * PreToolUse decision: a deny reason when a deny rule matches the call; otherwise the remind text of the matching remind rules
 * (with its commit, which counts the once-rules as fired when the text is attached to the output).
 * A deny rule that was not decided (its input was cut, or the call budget ran out) fails closed: the call is refused, since
 * the rule could not check it. The reason keeps the rule text and says why.
 */
export function preToolContentDecision(session, { toolName, toolInput, bashCommands = [] }) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  // The bash programs of a sandbox call are matched as Bash calls with their text, so a rule for the Bash tool applies to them.
  const calls = [{
    on: 'tool-input',
    toolName,
    filePath: typeof input.file_path === 'string' ? input.file_path : undefined,
    command: typeof input.command === 'string' ? input.command : undefined,
    text: toolInputText(toolInput),
  }];
  for (const command of bashCommands) calls.push({ on: 'tool-input', toolName: 'Bash', filePath: undefined, command, text: toolInputText({ command }) });
  const matched = new Set();
  let undecided;
  for (const call of calls) {
    const { matches, skipped } = matchRules(session, call, (rule) => rule.metadata.action !== 'deny' && rule.metadata.repeat !== 'always' && isFired(session, rule.contentHash));
    for (const rule of matches) matched.add(rule);
    // A skipped deny rule refuses the call only when its when block holds for the call: the keys of the call do not need the cut text.
    undecided ??= skipped.find((rule) => rule.metadata.action === 'deny' && whenHoldsFor(session, rule, call));
  }
  const matches = [...matched];
  const deny = matches.find((rule) => rule.metadata.action === 'deny');
  if (deny) return { deny: ruleText(deny), remind: null };
  if (undecided) {
    return {
      deny: `${ruleText(undecided)}\n\nThe call is refused because this rule could not be checked: the input is over 65536 characters or the rules ran out of their time budget.`,
      remind: null,
    };
  }
  return { deny: null, remind: remindOf(session, matches.filter((rule) => rule.metadata.action !== 'deny')) };
}

/**
 * PostToolUse decision: the text of the tool-output rules that match one of the tool response texts (toolResponseTexts). Each
 * text is matched on its own, so a rule that matches any of them counts once. The action of a rule does not apply here: a match
 * adds its text, once per session unless `repeat: always`.
 */
export function postToolContentDecision(session, { toolName, toolInput, toolResponseTexts }) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const matched = new Set();
  for (const text of toolResponseTexts) {
    if (!text) continue;
    const { matches } = matchRules(session, {
      on: 'tool-output',
      toolName,
      filePath: typeof input.file_path === 'string' ? input.file_path : undefined,
      command: typeof input.command === 'string' ? input.command : undefined,
      inputText: toolInputText(toolInput),
      text,
      exitCode: exitCodeOf(text),
    }, (rule) => rule.metadata.repeat !== 'always' && isFired(session, rule.contentHash));
    for (const rule of matches) matched.add(rule);
  }
  return remindOf(session, [...matched]);
}

/**
 * Stop decision: the final-text rules that match the last assistant message, each blocking the stop once per session.
 * Returns the reason of one block (the texts of all matching rules, each cut to CONTENT_RULE_TEXT_BYTES), or null.
 */
export function stopContentDecision(session, { lastAssistantMessage }) {
  const { matches } = matchRules(
    session,
    { on: 'final-text', toolName: '', text: lastAssistantMessage },
    (rule) => isFired(session, `stop:${rule.contentHash}`),
  );
  const fresh = matches.filter((rule) => !isFired(session, `stop:${rule.contentHash}`));
  if (fresh.length === 0) return null;
  return {
    reason: fresh.map(ruleText).join('\n\n'),
    commit: () => markFired(session, fresh.map((rule) => `stop:${rule.contentHash}`)),
  };
}

/**
 * The Stop block for one Stop or SubagentStop payload: `{ decision: 'block', reason }` once per session when a final-text
 * rule matches the last assistant message, or null to continue. The stop is never blocked on a context-limit stop, a user
 * abort, an authentication error or a continued stop (stop_hook_active), and a payload that cannot be evaluated continues.
 * The Stop and SubagentStop hooks call it only with OMC_CONTENT_RULES=1, so this module is loaded only then.
 */
export async function stopContentBlock(data) {
  try {
    if (data.stop_hook_active || isContextLimitStop(data) || isUserAbort(data) || isAuthenticationError(data)) return null;
    const directory = data.cwd || data.directory || process.cwd();
    const session = await openContentRules({
      directory,
      sessionId: data.session_id || data.sessionId || '',
      agentId: data.agent_id || data.agentId || '',
      stateDir: join(await resolveOmcStateRoot(directory), 'state'),
      // A SubagentStop payload names the transcript of the subagent in agent_transcript_path; transcript_path is the parent's.
      transcriptPath: (data.agent_id || data.agentId)
        ? data.agent_transcript_path || ''
        : data.transcript_path || data.transcriptPath || '',
    });
    const decision = session && stopContentDecision(session, {
      lastAssistantMessage: typeof data.last_assistant_message === 'string' ? data.last_assistant_message : '',
    });
    if (!decision) return null;
    decision.commit();
    return { decision: 'block', reason: decision.reason };
  } catch {
    return null;
  }
}
