/* global process */
// Model check of the TDD guard (OMC_TDD_GUARD_MODEL=1), the command variant: before a write to a guarded source file, one claude
// call (scripts/provider/lib/claude-child.cjs) judges the change against one rule. It runs only while the tdd skill is armed
// for the session (skillAt in tdd-guard.json). Fail-open: a failed or timed-out call, an answer that is neither ALLOW nor
// DENY, or a missing binary lets the write through. Time limit 20 s. The binary is OMC_TDD_GUARD_CLAUDE_BIN when set (tests use a
// stub), otherwise claude from PATH outside generated provider shim directories. The idea of a model check comes from
// tdd-guard (MIT); the text here is written for this guard.
import { DEFAULT_TDD_INSTRUCTIONS, readTddInstructions } from './tdd-guard.mjs';
import { providerLib } from './provider-lib.mjs';

const { runClaudeChild } = providerLib('claude-child.cjs');

export const MODEL_TIMEOUT_MS = 20000;
const MAX_CHANGE_CHARS = 6000;
const MAX_REASON_CHARS = 300;

const SYSTEM_HEAD = [
  'You guard a test-first workflow for one edit of a source file.',
  'You see the file path, the tool, the change and the test state. You do not see the test files or their output.',
  'Answer DENY when the edit breaks one of these rules:',
];
const SYSTEM_TAIL = ['Otherwise answer ALLOW.', 'Answer with one line: ALLOW, or DENY: <one short sentence with the reason>.'];

/** The system prompt: the three rules of instructions.md (<rules root>/tdd-guard) when the file exists, else the default rules. */
export function systemPromptOf(instructions) {
  return [...SYSTEM_HEAD, instructions ?? DEFAULT_TDD_INSTRUCTIONS.trim(), ...SYSTEM_TAIL].join('\n');
}

const isStamp = (value) => typeof value === 'number' && Number.isFinite(value);

/** The refusal text for a DENY answer of the model, or null for ALLOW and for any answer that is not one of the two. */
export function parseModelAnswer(stdout) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (result === null || typeof result !== 'object' || result.is_error === true || typeof result.result !== 'string') return null;
  const first = result.result.trim().split('\n')[0].trim();
  if (!first.startsWith('DENY:')) return null;
  const reason = first.slice('DENY:'.length).trim().slice(0, MAX_REASON_CHARS);
  return `[TDD GUARD] the model refuses this edit: ${reason || 'it goes beyond the failing test'}.`;
}

/**
 * The refusal of the model for one tool call, or null when the call may go on. `rel`/`rels` name the guarded path or paths
 * (relative to the project; a Bash command with several targets joins them, so the model is asked once for the call), `data` the
 * PreToolUse payload, `state` the parsed tdd-guard.json, `rulesRoot` the rules root of the project (resolveTddRulesRoot).
 */
export async function modelTddRefusal({ rel, rels, data, state, env = process.env, rulesRoot }) {
  if (!isStamp(state.skillAt)) return null;
  try {
    const paths = rels ?? (Array.isArray(rel) ? rel : rel !== undefined ? [rel] : []);
    const redAfterEdit = isStamp(state.lastRedAt)
      && (!isStamp(state.lastTestEditAt) || state.lastRedAt > state.lastTestEditAt)
      && (!isStamp(state.lastGreenAt) || state.lastRedAt > state.lastGreenAt);
    const json = JSON.stringify(data?.tool_input ?? data?.toolInput ?? {});
    const change = json.length > MAX_CHANGE_CHARS
      ? `${json.slice(0, MAX_CHANGE_CHARS)}\n[cut: ${json.length - MAX_CHANGE_CHARS} more characters are not shown]`
      : json;
    const prompt = [
      `Files: ${paths.join(', ')}`,
      `Tool: ${String(data?.tool_name ?? '')}`,
      `Test state: ${redAfterEdit ? 'the last test run was red after the last test edit' : 'no red test run after the last test edit'}`,
      'Change (the tool input as JSON):',
      change,
    ].join('\n');
    const run = await runClaudeChild({
      ...(env.OMC_TDD_GUARD_CLAUDE_BIN ? { binary: env.OMC_TDD_GUARD_CLAUDE_BIN } : {}),
      role: systemPromptOf(readTddInstructions(rulesRoot)),
      prompt,
      timeoutMs: MODEL_TIMEOUT_MS,
      env,
    });
    if (run.error || run.timedOut || run.code !== 0) {
      // Still fail-open, but visible: the child gets no provider credentials (childEnv), so an API-key or token-only login fails on every write.
      const cause = run.timedOut ? 'timed out' : run.error ? `could not start claude (${run.error})` : `claude exited with code ${run.code}`;
      process.stderr.write(`[tdd-guard] model check skipped: ${cause}; the write goes on. The check needs a claude login in its home directory.\n`);
      return null;
    }
    return parseModelAnswer(run.stdout);
  } catch {
    return null;
  }
}
