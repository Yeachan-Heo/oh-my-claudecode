#!/usr/bin/env node

/**
 * OMC Keyword Detector Hook (Node.js)
 * Detects magic keywords and invokes skill tools
 * Cross-platform: Windows, macOS, Linux
 *
 * Supported keywords (in priority order):
 * 1. cancelomc/stopomc: Stop active modes
 * 2. ralph: Persistence mode until task completion
 * 3. autopilot: Full autonomous execution
 * 4. team: Explicit-only via /team (not auto-triggered)
 * 5. ralplan: Iterative planning with consensus
 * 6. deep interview: Socratic interview workflow
 * 7. ai-slop-cleaner: Cleanup/deslop anti-slop workflow
 * 8. tdd: Test-driven development
 * 9. code review: Comprehensive review mode
 * 10. security review: Security-focused review mode
 * 11. deepsearch: Codebase search (restricted patterns)
 * 12. analyze: Analysis mode (restricted patterns)
 */

import { readFileSync, mkdirSync, existsSync, unlinkSync } from 'fs';
import { stripLeadingUtf8Bom } from './lib/utf8-bom.mjs';
import { join, dirname, isAbsolute } from 'path';
import { homedir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { renewCacheOccupancy } from './lib/cache-occupancy.mjs';
import process from 'node:process';
import { atomicWriteFileSync, getStateFileLockFailureMessage, recoverEmergencyStateFile, withStateFileLockSync } from './lib/atomic-write.mjs';
import { readStdin } from './lib/stdin.mjs';
import { checkOwner, ownershipMode, resolveHostPid } from './lib/session-owner.mjs';
import { clearDeckEntry } from './lib/deck-events.mjs';
import { undeliveredParts } from './lib/hook-context-dedup.mjs';
import { referenceMentionNotes } from './lib/references.mjs';
import { stripPrivate } from './lib/private-tags.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './lib/state-root.mjs';
import { clearToolActivity } from './lib/unattended-mode.mjs';
import { advanceWishTurn } from './lib/wishlist.mjs';
import { parseWorkflowInvocation, selectWorkflowProfile, createWorkflowState, isValidWorkflowTrackingState, isWorkflowRuntimeSupported, resolveWorkflowStagePrompt, takeWorkflowTranscriptFailure } from './lib/workflow-profile-runtime.mjs';
import { detectWorkContext, projectScanDirectory, readWorkContextMode, scanProjectFiles, stageHintNoteFor, suggestStageSkill, workContextNoteFor } from './lib/work-context.mjs';
import { prWatchInboxText } from './lib/pr-watch-inbox.mjs';
import { quotaHorizonNote } from './lib/quota-horizon.mjs';
import { offRecordCommand, offRecordEverSync, offRecordMarkedSync, offRecordNearMiss, offRecordSwitchOn, parseRecordSwitch, setOffRecord } from './lib/off-record-gate.mjs';
import { formatTimeEnvelope, readPromptMs, timeEnvelopeFile, writePromptMs } from './lib/time-envelope.mjs';
import { createPrdScaffold } from './lib/ralph-startup.mjs';
import { recordPromptShape } from './lib/plan-turn-guard.mjs';
import { bundledSkillKey, resolveSkillStatesFailOpen, skillStateOf, skillStatesEnabled } from './lib/skill-states.mjs';
import { presenceHintCheck } from './lib/presence-hint.mjs';
import { replanHintsContext, replanThresholdsFrom } from './lib/replan-hints.mjs';

// Opt-in skill states (OMC_SKILL_STATES=1): a keyword that names a bundled skill which is off for this user or project starts nothing.
function keywordSkillOff(name, directory) {
  if (!skillStatesEnabled()) return false;
  const key = bundledSkillKey(`oh-my-claudecode:${name}`, { cwd: directory });
  return key !== null && skillStateOf(key, resolveSkillStatesFailOpen({ cwd: directory })).state === 'off';
}

// Resolve OMC package root: CLAUDE_PLUGIN_ROOT (plugin system) or derive from this script's location
const _omcRoot = process.env.CLAUDE_PLUGIN_ROOT ||
  join(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_INVOCATION_USER_REQUEST_MAX = 1200;

const RALPLAN_FOLLOWUP_TERMINAL_PHASES = new Set([
  'completed',
  'complete',
  'failed',
  'cancelled',
  'canceled',
  'aborted',
  'terminated',
  'done',
  'handoff',
  'pending approval',
  'pending-approval',
  'pending_approval',
  'awaiting approval',
  'awaiting-approval',
  'awaiting_approval',
  'approval-required',
  'approval_required',
]);

function normalizeRalplanFollowupPhase(state) {
  if (!state || typeof state !== 'object') return null;
  const raw = state.current_phase ?? state.phase ?? state.status;
  if (typeof raw !== 'string') return null;
  const phase = raw.trim().toLowerCase();
  if (!phase) return null;
  if (phase === 'handoff' || phase.startsWith('handoff:') || phase.startsWith('handoff-')) return 'handoff';
  return phase;
}

function readRalplanFollowupState(statePaths, sessionId) {
  const safeSessionId = sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId) ? sessionId : '';
  for (const statePath of statePaths) {
    try {
      if (!existsSync(statePath)) continue;
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (!state || typeof state !== 'object') continue;
      if (safeSessionId && typeof state.session_id === 'string' && state.session_id !== safeSessionId) continue;
      return state;
    } catch { /* ignore malformed state */ }
  }
  return null;
}

function isRalplanFollowupTerminal(state) {
  if (!state || typeof state !== 'object') return false;
  if (state.active === true) return false;
  const phase = normalizeRalplanFollowupPhase(state);
  return Boolean(phase && RALPLAN_FOLLOWUP_TERMINAL_PHASES.has(phase));
}

function compactHookText(text, maxChars = SKILL_INVOCATION_USER_REQUEST_MAX) {
  const notice = '\n...[truncated; original user prompt remains available in the conversation]';
  if (!text || text.length <= maxChars) return text || '';
  if (maxChars <= notice.length) return notice.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - notice.length).trimEnd()}${notice}`;
}

function getSkillPathCandidates(skillName) {
  const roots = [
    process.env.CLAUDE_PLUGIN_ROOT,
    _omcRoot,
    process.cwd(),
  ].filter(Boolean);
  return [...new Set(roots.map(root => join(root, 'skills', skillName, 'SKILL.md')))];
}

function resolveSkillPath(skillName) {
  for (const skillPath of getSkillPathCandidates(skillName)) {
    if (existsSync(skillPath)) return skillPath;
  }
  return getSkillPathCandidates(skillName)[0] || `skills/${skillName}/SKILL.md`;
}

const SEARCH_MESSAGE = `<search-mode>
MAXIMIZE SEARCH EFFORT. Launch multiple background agents IN PARALLEL:
- explore agents (codebase patterns, file structures)
- document-specialist agents (remote repos, official docs, GitHub examples)
Plus direct tools: Grep, Glob
NEVER stop at first result - be exhaustive.
</search-mode>

---
`;

const ANALYZE_MESSAGE = `<analyze-mode>
ANALYSIS MODE. Gather context before diving deep:
- Search relevant code paths first
- Compare working vs broken behavior
- Synthesize findings before proposing changes
</analyze-mode>

---
`;

const TDD_MESSAGE = `<tdd-mode>
[TDD MODE ACTIVATED]
Write or update tests first when practical, confirm they fail for the right reason, then implement the minimal fix and re-run verification.
Call the Skill tool with "tdd" for the full discipline at pre-agreed seams.
</tdd-mode>

---
`;

const CODE_REVIEW_MESSAGE = `<code-review-mode>
[CODE REVIEW MODE ACTIVATED]
Perform a comprehensive code review of the relevant changes or target area. Focus on correctness, maintainability, edge cases, regressions, and test adequacy before recommending changes.
</code-review-mode>

---
`;

const SECURITY_REVIEW_MESSAGE = `<security-review-mode>
[SECURITY REVIEW MODE ACTIVATED]
Perform a focused security review of the relevant changes or target area. Check trust boundaries, auth/authz, data exposure, input validation, command/file access, secrets handling, and escalation risks before recommending changes.
</security-review-mode>

---
`;

// Added for a custom magicKeywords.ultrathink word only: no built-in ultrathink trigger exists in this hook.
// Same instructions as src/features/magic-keywords.ts.
const ULTRATHINK_MESSAGE = `<ultrathink-mode>
[ULTRATHINK MODE - EXTENDED REASONING ACTIVATED]

## Deep Thinking Instructions
- Take your time to think through this problem thoroughly
- Consider multiple approaches before settling on a solution
- Identify edge cases, risks, and potential issues
- Think step-by-step through complex logic
- Question your assumptions
- Consider what could go wrong
- Evaluate trade-offs between different solutions
- Look for patterns from similar problems

IMPORTANT: Do not rush. Quality of reasoning matters more than speed.
Use maximum cognitive effort before responding.
</ultrathink-mode>

---
`;

const MODE_MESSAGE_KEYWORDS = new Map([
  ['deepsearch', SEARCH_MESSAGE],
  ['analyze', ANALYZE_MESSAGE],
  ['tdd', TDD_MESSAGE],
  ['code-review', CODE_REVIEW_MESSAGE],
  ['security-review', SECURITY_REVIEW_MESSAGE],
  ['ultrathink', ULTRATHINK_MESSAGE],
]);

// Completion criteria per workflow on knowledge work (OMC_KNOWLEDGE_GATES=1). The idea follows claude-octopus (MIT),
// .claude/skills/skill-context-detection/SKILL.md: quality gates depend on the work context. The lines are written here.
// Only the workflows this detector emits have a line. Review keywords are spliced out before the gate runs (MODE_MESSAGE_KEYWORDS),
// so they get none.
const KNOWLEDGE_QUALITY_GATES = new Map([
  ['ralplan', 'Quality gate: the plan names the deliverable, audience, sources and acceptance criteria.'],
  ['autopilot', 'Quality gate: completion evidence is a review of the deliverable against the stated criteria, not a test run.'],
  ['ralph', 'Quality gate: completion evidence is a review of the deliverable against the stated criteria, not a test run.'],
  ['ultragoal', 'Quality gate: completion evidence is a review of the deliverable against the stated criteria, not a test run.'],
]);

// The gate line of the first named workflow that has one, when OMC_KNOWLEDGE_GATES=1 and the prompt is knowledge work with medium or
// high confidence; undefined otherwise. The detection is the work-context function itself. Fails open: an error gives no line.
function knowledgeGateLine(names, prompt, directory, omcRoot) {
  if (process.env.OMC_KNOWLEDGE_GATES !== '1' || names.length === 0) return undefined;
  try {
    const workContext = detectWorkContext({
      prompt,
      files: () => scanProjectFiles(projectScanDirectory(directory)),
      state: readWorkContextMode(omcRoot),
    });
    if (workContext.context !== 'knowledge' || workContext.confidence === 'low') return undefined;
    return names.map((name) => KNOWLEDGE_QUALITY_GATES.get(name)).find(Boolean);
  } catch {
    return undefined;
  }
}

// Extract prompt from various JSON structures
function extractPrompt(input) {
  try {
    const data = JSON.parse(input);
    if (data.prompt) return data.prompt;
    if (data.message?.content) return data.message.content;
    if (Array.isArray(data.parts)) {
      return data.parts
        .filter(p => p.type === 'text')
        .map(p => p.text)
        .join(' ');
    }
    return '';
  } catch {
    // Fail closed: don't risk false-positive keyword detection from malformed input
    return '';
  }
}

function isExplicitRalplanSlashInvocation(prompt) {
  return /^\s*\/(?:oh-my-claudecode:)?ralplan(?:\s|$)/i.test(prompt);
}

// The [REPLAN HINTS] block for a ralplan start, followed by a blank line; empty unless OMC_REPLAN_HINTS=1 and a hint is active.
function replanHintsBlockFor(omcRoot) {
  if (process.env.OMC_REPLAN_HINTS !== '1') return '';
  try {
    const thresholds = replanThresholdsFrom(process.env.OMC_REPLAN_PREFER_MIN, process.env.OMC_REPLAN_AVOID_MAX);
    // The hook has no plan id: replanDecisionsPath reads the only plan under plans/, else the legacy decisions file.
    const block = replanHintsContext(omcRoot, thresholds);
    return block ? `${block}\n\n` : '';
  } catch (error) {
    // The block is advisory: an unreadable hint store adds nothing and never stops the start.
    process.stderr.write(`[OMC] replan hints skipped: ${error.message}\n`);
    return '';
  }
}

function isExplicitRalphSlashInvocation(prompt) {
  return /^\s*\/(?:oh-my-claudecode:)?ralph(?:\s|$|:)/i.test(prompt);
}

function isExplicitTeamSlashInvocation(prompt) {
  return /^\s*\/(?:oh-my-claudecode:)?team(?:\s|$)/i.test(prompt);
}

// RALPLAN gate for `ralph` (issue #997). Mirrors applyRalplanGate and
// isUnderspecifiedForExecution in src/hooks/keyword-detector/index.ts, and the
// message in src/hooks/bridge.ts; the TypeScript copies are the reference.
const RALPH_GATE_BYPASS_PREFIXES = ['force:', '!'];
const RALPH_GATE_WELL_SPECIFIED_SIGNALS = [
  /\b[\w/.-]+\.(?:ts|js|py|go|rs|java|tsx|jsx|vue|svelte|rb|c|cpp|h|css|scss|html|json|yaml|yml|toml)\b/,
  /(?:src|lib|test|spec|app|pages|components|hooks|utils|services|api|dist|build|scripts)\/\w+/,
  // A declaration word counts with a following name, unless the next word is prose ("let me", "type the summary").
  /\b(?:function|class|method|interface|type|const|let|var|def|fn|struct|enum)\s+(?!(?:me|the|a|an|to|it|this|of|for|us|that|these|those|your|my|our|in|on|with|at|by|from|is|are|and|or|you|we|about)\b)\w{2,}/i,
  /\b[a-z]+(?:[A-Z][a-z]+)+\b/,
  /\b[A-Z][a-z]+(?:[A-Z][a-z0-9]*)+\b/,
  /\b[a-z]+(?:_[a-z]+)+\b/,
  /(?:^|\s)#\d+\b/,
  /^[^\S\r\n\u2028\u2029]*(?:\d+[.)]\s|-\s+\S|\*\s+\S)/m,
  /\b(?:acceptance\s+criteria|test\s+(?:spec|plan|case)|should\s+(?:return|throw|render|display|create|delete|update))\b/i,
  /\b(?:error:|bug\s*#?\d+|issue\s*#\d+|stack\s*trace|exception|TypeError|ReferenceError|SyntaxError)\b/i,
  /```[\s\S]{20,}?```/,
  /\b(?:PR\s*#\d+|commit\s+[0-9a-f]{7}|pull\s+request)\b/i,
  /\bin\s+[\w/.-]+\.(?:ts|js|py|go|rs|java|tsx|jsx)\b/,
  /\b(?:npm\s+test|npx\s+(?:vitest|jest)|pytest|cargo\s+test|go\s+test|make\s+test)\b/i,
];
const EXECUTION_GATE_KEYWORDS = new Set(['ralph', 'autopilot', 'team', 'ultragoal']);
const ralphGateNote = gated =>
  `[RALPLAN GATE] Redirecting ${gated.join(', ')} \u2192 ralplan for scoping.\n` +
  `Tip: add a concrete anchor to run directly next time:\n` +
  `  \u2022 "ralph fix the bug in src/auth.ts"  (file path)\n` +
  `  \u2022 "ralph implement #42"               (issue number)\n` +
  `  \u2022 "ralph fix processKeyword"           (symbol name)\n` +
  `Or prefix with \`force:\` / \`!\` to bypass.`;

// Same text as TypeScript sanitizeForRalplanGate. Fences are dropped, but the
// inner text of single-backtick spans stays: the gate reads file paths and symbols.
function sanitizeForRalplanGate(text) {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`([^`]+)`/g, '$1');
}

function isUnderspecifiedForRalphGate(text) {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (RALPH_GATE_BYPASS_PREFIXES.some(prefix => trimmed.startsWith(prefix))) return false;
  if (RALPH_GATE_WELL_SPECIFIED_SIGNALS.some(p => p.test(trimmed))) return false;
  const stripped = trimmed.replace(/\b(?:ralph|autopilot|team)\b/gi, '').trim();
  const effectiveWords = stripped.split(/\s+/).filter(w => w.length > 0).length;
  return effectiveWords <= 15;
}

// Only ralph triggers this gate, but no execution mode may survive the redirect.
// ralplanOff: ralplan is disabled by a disabled keyword or by the skill states; the gate then starts nothing.
function applyRalphRalplanGate(matches, text, ralplanOff) {
  if (!matches.some(m => m.name === 'ralph')) return null;
  if (matches.some(m => m.name === 'cancel' || m.name === 'ralplan')) return null;
  if (!isUnderspecifiedForRalphGate(text)) return null;
  // Without planning, defer editing workflows too rather than executing them directly.
  if (ralplanOff) {
    return { matches: [], note: '[RALPLAN GATE] Planning is disabled. Add a concrete file, issue, or symbol to scope the task.' };
  }
  const gated = matches.filter(m => EXECUTION_GATE_KEYWORDS.has(m.name)).map(m => m.name);
  const kept = matches.filter(m => !EXECUTION_GATE_KEYWORDS.has(m.name));
  return { matches: [{ name: 'ralplan', args: '' }, ...kept], note: ralphGateNote(gated) };
}

function isExplicitAskSlashInvocation(prompt) {
  return /^\s*\/(?:oh-my-claudecode:)?ask\s+(?:claude|codex|gemini|antigravity|agy|grok|cursor|muse|copilot|opencode|blackbox|openhands)\b/i.test(prompt);
}

function isRetiredSlashInvocation(prompt) {
  return /^\s*\/(?:omc:|oh-my-claudecode:)?(?:ultrawork|ulw|uw|울트라워크|ウルトラワーク|ccg|claude-codex-gemini|씨씨지|シーシージー|ultraqa|omc-teams)(?=\s|$|[?!.,;:])/i.test(prompt);
}

// Sanitize text to prevent false positives from code blocks, XML tags, URLs, and file paths
const ANTI_SLOP_EXPLICIT_PATTERN = /\b(ai[\s-]?slop|anti[\s-]?slop|deslop|de[\s-]?slop)\b/i;
const ANTI_SLOP_ACTION_PATTERN = /\b(clean(?:\s*up)?|cleanup|refactor|simplify|dedupe|de-duplicate|prune)\b/i;
const ANTI_SLOP_SMELL_PATTERN = /\b(slop|duplicate(?:d|s)?|duplication|dead\s+code|unused\s+code|over[\s-]?abstract(?:ion|ed)?|wrapper\s+layers?|boundary\s+violations?|needless\s+abstractions?|unnecessary\s+abstractions?|ai[\s-]?generated|generated\s+code|tech\s+debt)\b/i;

// Action + smell must share one sentence: a long review prompt can say
// "duplicate execution" in one place and "simplify the architecture" far later.
// Explicit "ai-slop"/"deslop" still goes through the informational-mention filter.
function isAntiSlopCleanupRequest(text) {
  if (hasActionableKeyword(text, ANTI_SLOP_EXPLICIT_PATTERN)) return true;
  return text.split(/[.!?;\n]+/).some((sentence) =>
    ANTI_SLOP_ACTION_PATTERN.test(sentence) && ANTI_SLOP_SMELL_PATTERN.test(sentence));
}

// Skills that edit code; never auto-routed when the prompt forbids implementation.
const CODE_EDITING_SKILLS = new Set(['ai-slop-cleaner', 'autopilot', 'ralph', 'ultragoal', 'tdd']);
// The apostrophe in "don't" may be typographic (U+2019, U+02BC) and the hyphen in "read-only" a Unicode dash (U+2010, U+2011).
const NO_IMPLEMENT_PATTERN = /\b(?:do\s+not|don['\u2019\u02BC]?t|never|without)\s+(?:begin\s+|start\s+)?implement(?:ing|ation)?\b|\bno\s+(?:code\s+)?(?:changes|edits)\b|\bread[\s\-\u2010\u2011]only\s+(?:review|audit|investigation)\b/i;

/** Review-outcome labels that appear together in seeded review instruction text. */
const REVIEW_SEED_OUTCOME_RES = [
  /\bapprove\b/i,
  /\brequest[- ]changes\b/i,
  /\bmerge[- ]ready\b/i,
  /\bblocked\b/i,
];

/**
 * Returns true when the prompt looks like echoed review-instruction text
 * (an injected outcome menu: approve / request-changes / merge-ready / blocked),
 * not a genuine user intent to start review mode.
 *
 * Heuristic: ≥2 distinct outcome labels in the first 20 lines → seeded context.
 */
function isReviewSeedContext(text) {
  const preview = text.split('\n').slice(0, 20).join('\n');
  return REVIEW_SEED_OUTCOME_RES.filter(re => re.test(preview)).length >= 2;
}

// A line-anchored pattern that opens with `\s*` rescans one run of blank lines from every line start,
// which takes quadratic or cubic time on long runs. The block quote and table patterns make everything
// after that leading whitespace optional: a line start that leads to no match consumes the run once and
// the replacer puts it back. The text they remove is unchanged.
const keepUnlessMatched = (run, matched) => (matched === undefined ? run : '');

function sanitizeForKeywordDetection(text) {
  // A removed executable after a Russian verb must not promote its argument
  // to a mode invocation (e.g. запусти ./echo.sh ralph).
  const targetBoundary = (_match, offset, source) => {
    let i = offset;
    while (i && /[ \t]/.test(source[i - 1])) i--;
    return i && /[а-яё]/iu.test(source[i - 1]) ? '\uFFFC' : '';
  };
  return stripPastedCommandPayloads(text)
    // 0. Strip HTML/markdown comments before tag stripping
    .replace(/<!--[\s\S]*?-->/g, '')
    // 1. Strip XML-style tag blocks; closing-tag attributes stay on one line and stop at adjacent tags.
    .replace(/<(\w[\w-]*)[\s>][\s\S]*?<\/\1(?:[ \t][^<>\r\n]*)?>/g, '')
    // 2. Strip self-closing XML tags: <tag-name />, <tag-name attr="val" />
    .replace(/<\w[\w-]*(?:\s[^>]*)?\/>/g, '')
    // 3. Strip URLs: http://... or https://... up to whitespace
    .replace(/https?:\/\/[^\s)>\]]+/g, targetBoundary)
    // 3.5 Strip block quotes and markdown table rows - these are usually reference content
    .replace(/^\s*(>\s.*$)?/gm, keepUnlessMatched)
    .replace(/^\s*(\|(?:[^|\n]*\|){2,}\s*$)?/gm, keepUnlessMatched)
    .replace(/^\s*((?:\|\s*)?:?-{3,}:?\s*\|(?:\s*:?-{3,}:?\s*\|)*\s*$)?/gm, keepUnlessMatched)
    // 4. Strip file paths — uses lookbehind (Node.js supports it). Requires at least one
    // slash-terminated directory segment (?:SEG+\/)+ so bare slash-commands like /ralph are NOT
    // stripped (the .mjs has no pre-sanitization slash handler for them). Directory/stem segments
    // are Unicode-aware (\w.-, Latin letters beyond ASCII such as ą and ł, and the NON_LATIN_SCRIPT_PATTERN ranges)
    // so CJK file names like
    // docs/コードレビュー.md are stripped. The final segment is bounded: a CJK-capable stem ending
    // in a .ext, OR an extensionless name of ASCII and Latin letters (Polish diacritics included),
    // so a no-space CJK directive following a path (e.g. src/auth.tsをコードレビューして) is NOT
    // consumed by a greedy CJK tail and the alias
    // still activates.
    // The ideographic space U+3000 is both whitespace and inside the segment ranges, so without the
    // second lookbehind every character of a long run of them would start another scan of the rest of
    // the run. A position right after a U+3000 that is itself a possible start never wins over that
    // earlier one, so it is skipped.
    .replace(/(?<=^|[\s"'`(])(?<!(?:^|[\s"'`(])\u3000)(?:\/)?(?:[\w.\-\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u3000-\u9FFF\uAC00-\uD7AF\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u1000-\u109F]+\/)+(?:[\w.\-\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u3000-\u9FFF\uAC00-\uD7AF\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u1000-\u109F]*\.\w+|[\w.\-\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F]+)/gm, targetBoundary)
    // 5. Strip markdown code blocks (existing)
    .replace(/```[\s\S]*?```/g, targetBoundary)
    // 6. Strip inline code (existing)
    .replace(/`[^`]+`/g, targetBoundary);
}

const PASTED_MAGIC_KEYWORD_HEADER_PATTERN =
  /^\s*\[MAGIC KEYWORDS?(?: DETECTED)?:.*$/i;
const ROLE_BOUNDARY_PATTERN =
  /^<\s*(?:\/\s*)?(system|human|assistant|user|tool_use|tool_result)\b[^>]*>/i;
const SKILL_TRANSCRIPT_LINE_PATTERN =
  /^\s*Skill:\s+oh-my-(?:claudecode|codex):/i;
const USER_REQUEST_LINE_PATTERN = /^\s*User request(?:\s*\([^)]*\))?:\s*$/i;
// The template footer after a pasted request, and a typed emergency stop that ends a pasted block.
const MAGIC_KEYWORD_FOOTER_PATTERN = /^IMPORTANT: (?:Start the \S.* workflow immediately\.|Complete ALL skills listed above in order\.)/;
const MAGIC_BLOCK_STOP_LINE_PATTERN = /^(?:cancelomc|stopomc)[.!]?$/i;
const SHELL_TRANSCRIPT_LINE_PATTERN = /^\s*[$%❯]\s+/;
const GIT_DIFF_START_PATTERNS = [
  /^diff\s+--git\s+a\//,
  /^index\s+[0-9a-f]+\.\.[0-9a-f]+(?:\s+\d+)?$/i,
  /^(?:---|\+\+\+)\s+[ab]\//,
  /^@@\s+-\d+/,
];
const GIT_DIFF_CONTINUATION_PATTERNS = [
  /^new file mode\s+\d+$/i,
  /^deleted file mode\s+\d+$/i,
  /^similarity index\s+\d+%$/i,
  /^rename (?:from|to)\s+/i,
  /^Binary files .+ differ$/i,
  /^(?:diff\s+--git\s+a\/|index\s+[0-9a-f]+\.\.[0-9a-f]+|(?:---|\+\+\+)\s+[ab]\/|@@\s+-\d+)/i,
  /^[ +\-].*/,
];

function stripPastedCommandPayloads(text) {
  const lines = text.split('\n');
  const sanitized = [];
  let insideRoleBlock = false;
  let insideDiffBlock = false;
  let insideMagicKeywordBlock = false;
  let magicBlockSawUserRequest = false;
  let magicBlockSawRequestPayload = false;
  let magicBlockPayloadEnded = false;
  let sawPastedMagicHeader = false;
  let previousLineWasUserRequest = false;

  const lastFooterIndex = lines.findLastIndex((line) => MAGIC_KEYWORD_FOOTER_PATTERN.test(line.trim()));

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    // Patterns that end in `$` are tested on the line without its CR, so CRLF input matches like LF.
    const bare = line.replace(/\r$/, '');

    // A typed emergency stop, or the first text line after the payload's blank line, ends the pasted block.
    // A stop that is the first payload line stays payload, as on dev: the echo of a cancel is that line.
    // The template footer closes it silently; any other line is the user's own and stays visible.
    // A stop that a template footer still follows is the echo of a cancel too, so it stays payload.
    const stopLineEndsBlock = MAGIC_BLOCK_STOP_LINE_PATTERN.test(trimmed) && !(magicBlockSawUserRequest && !magicBlockSawRequestPayload) && lastFooterIndex < index;
    if (insideMagicKeywordBlock && trimmed && (magicBlockPayloadEnded || stopLineEndsBlock)) {
      const isTemplateFooter = magicBlockPayloadEnded && MAGIC_KEYWORD_FOOTER_PATTERN.test(trimmed);
      insideMagicKeywordBlock = false;
      magicBlockSawUserRequest = false;
      magicBlockSawRequestPayload = false;
      magicBlockPayloadEnded = false;
      if (isTemplateFooter) {
        continue;
      }
    }

    if (insideMagicKeywordBlock) {
      if (ROLE_BOUNDARY_PATTERN.test(trimmed)) {
        insideRoleBlock = !/^<\s*\//.test(trimmed);
        insideMagicKeywordBlock = false;
        magicBlockSawUserRequest = false;
        magicBlockSawRequestPayload = false;
        continue;
      }

      if (USER_REQUEST_LINE_PATTERN.test(bare)) {
        magicBlockSawUserRequest = true;
        magicBlockSawRequestPayload = false;
        continue;
      }

      if (magicBlockSawUserRequest) {
        if (trimmed) {
          magicBlockSawRequestPayload = true;
          continue;
        }

        if (magicBlockSawRequestPayload) {
          magicBlockPayloadEnded = true;
          sanitized.push(line);
          continue;
        }
      }

      continue;
    }

    // Once a pasted header is in this prompt, its template footer is pasted text wherever it sits after the block.
    if (sawPastedMagicHeader && MAGIC_KEYWORD_FOOTER_PATTERN.test(trimmed)) {
      continue;
    }

    if (PASTED_MAGIC_KEYWORD_HEADER_PATTERN.test(bare)) {
      insideMagicKeywordBlock = true;
      sawPastedMagicHeader = true;
      magicBlockSawUserRequest = false;
      magicBlockSawRequestPayload = false;
      magicBlockPayloadEnded = false;
      continue;
    }

    if (ROLE_BOUNDARY_PATTERN.test(trimmed)) {
      insideRoleBlock = !/^<\s*\//.test(trimmed);
      continue;
    }

    if (insideRoleBlock) {
      continue;
    }

    if (!trimmed) {
      sanitized.push(line);
      insideDiffBlock = false;
      previousLineWasUserRequest = false;
      continue;
    }

    if (previousLineWasUserRequest) {
      previousLineWasUserRequest = false;
      continue;
    }

    if (USER_REQUEST_LINE_PATTERN.test(bare) || SKILL_TRANSCRIPT_LINE_PATTERN.test(bare)) {
      previousLineWasUserRequest = USER_REQUEST_LINE_PATTERN.test(bare);
      continue;
    }

    if (SHELL_TRANSCRIPT_LINE_PATTERN.test(bare) && !/^\s*\$\w/.test(bare)) {
      continue;
    }

    if (insideDiffBlock) {
      if (GIT_DIFF_CONTINUATION_PATTERNS.some((pattern) => pattern.test(trimmed))) {
        continue;
      }
      insideDiffBlock = false;
    }

    if (GIT_DIFF_START_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      insideDiffBlock = true;
      continue;
    }

    sanitized.push(line);
  }

  return sanitized.join('\n');
}

// Russian informational intent. A question about a mode («что такое ralph?»,
// «как работает autopilot», «расскажи про ultragoal») must not start it.
// isInformationalKeywordContext applies these patterns to the mode names only
// (omcRuIsModeKeyword), not to modifiers such as ultrathink, which people also
// type inside ordinary Russian questions.
// Cyrillic word boundaries use \p{L} lookarounds: \b is ASCII-only in JS.
const OMC_RU_MODE_KEYWORD = /^(?:ralph|랄프|ラルフ|auto[\s-]?pilot|오토파일럿|オートパイロット|full auto|fullsend|ultragoal|ralplan|deep[\s-]interview|ouroboros|cancelomc|stopomc)$/i;
function omcRuIsModeKeyword(keywordText) {
  return OMC_RU_MODE_KEYWORD.test(String(keywordText || '').trim());
}
const OMC_RU_INFORMATIONAL_PATTERN = /(?<![\p{L}\p{N}_])(?:что\s+(?:такое|за\s+(?:режим|штука)|значит|означает|делает|умеет|лучше)|как\s+(?:(?:он|она|оно|они|это|этот|эта|режим)\s+)?(?:работает|работают|устроен\p{L}*|пользоваться|использовать|запустить|включить|вызвать|отменить|выключить|остановить|понять)|расскажи(?:те)?\s+(?:(?:мне|нам|подробнее|подробно|немного|вкратце)\s+)*(?:про|о|об|обо)|объясни(?:те)?(?:\s+(?:мне|нам))?[\s,]+(?:что|как|зачем|почему|чем|в\s+ч[её]м|разниц\p{L}*|про|смысл)|в\s+ч[её]м\s+(?:разница|смысл|отличие)|разница\s+между|чем\s+отлича\p{L}*|(?:зачем|для\s+чего)\s+(?:нужен|нужна|нужно|нужны))(?![\p{L}\p{N}_])/u;
// Only extend a declined explanation past a comma for a subordinate clause.
const OMC_RU_DECLINED_HELP = /(?<![\p{L}\p{N}_])не\s+(?:(?:нужно|надо|стоит)\s+)?(?:объяснять|объясняй(?:те)?|рассказывать|рассказывай(?:те)?)(?!\p{L})(?:\s*,(?=\s*(?:что|как|почему|зачем|чем|когда|где|кто|в\s+ч[её]м|для\s+чего)(?!\p{L})))?[^,\n—–]*[,—–]?/gu;
function omcRuHasHelpIntent(text, modeOffset = text.length) {
  // Drop only a declined explanation completed before the next clause.
  // Consume an unterminated tail once instead of retrying at each «не».
  text = text.replace(OMC_RU_DECLINED_HELP,
    match => /[,—–]$/u.test(match) ? ' '.repeat(match.length) : match);
  // Indirect questions can embed a modal command without a final question mark.
  if (/(?<![\p{L}\p{N}_])(?:почему|как|когда|где)\s+(?:нужно|надо|стоит)(?!\p{L})/u.test(text.slice(0, modeOffset))) return true;
  // Polite questions use infinitives: «можешь объяснить, почему …».
  const explanation = text.search(/(?<![\p{L}\p{N}_])(?:объяснить|рассказать|ответить)(?![\p{L}\p{N}_])/u);
  if (explanation >= 0) {
    // A coordinated report after a work request is not its governing action.
    const before = text.slice(0, explanation);
    const followsWork = modeOffset < explanation && /(?:\sи\s+|,\s*(?:а\s+)?)(?:(?:затем|потом)\s+)?$/u.test(before) && /[а-яё]ть(?!\p{L})/u.test(before);
    if (OMC_RU_POLITE_PATTERN.test(before) && !followsWork) return true;
    if (followsWork) text = before;
  }
  // Comparing modes asks for help; comparing branches or files is work.
  const comparison = text.match(/(?<![\p{L}\p{N}_])сравни(?:те)?\s+(?:режимы?\s+)?([\w-]+)(?![\p{L}\p{N}_/\\-]|\.[\p{L}\p{N}_])/u);
  return OMC_RU_INFORMATIONAL_PATTERN.test(text) || Boolean(comparison && omcRuIsModeKeyword(comparison[1]));
}

// Imperatives and polite requests that make a «…?» sentence a command.
const OMC_RU_IMPERATIVE_PATTERN = /(?<![\p{L}\p{N}_])(?:сделай|делай|доделай|доведи|доводи|добей|дожми|запусти|запускай|включи|включай|начни|начинай|давай|проведи|разбери|составь|поставь|заведи|оформи|работай|продолжай|реализуй|собери|напиши|добавь|обнови|удали|почини|исправь|построй|используй|юзай|стартуй|активируй|подключи|вруби|возьми|веди|отмени|останови|выключи|отключи|сбрось|прекрати|заверши|стоп|запили|чини|жми|гони|го|поехали|создай|разработай|настрой|перенеси|сверстай|переведи|перепиши|зафиксируй|сравни)(?:те)?(?![\p{L}\p{N}_])/u;
const OMC_RU_POLITE_PATTERN = /(?<![\p{L}\p{N}_])(?:можешь|можете|сможешь|сможете|мог(?:ла|ли)?\s+бы)(?![\p{L}\p{N}_])/u;
const OMC_RU_REPORT_PATTERN = /(?:\sи\s+|,\s*)(?:объясни|расскажи)(?:те)?(?=[\s,])/u;
const OMC_RU_SENTENCE_BREAK = /[.!?？;\n…]/u;

// A clause or sentence around [start, end): it stops at a break character, or
// OMC_RU_SPAN_LIMIT characters out at a word boundary, so every check on a match
// reads bounded text and a long pasted prompt costs linear time.
const OMC_RU_SPAN_LIMIT = 400;
const OMC_RU_WORD_CHAR = /[\p{L}\p{N}_]/u;

// The first word start at or after position.
function omcRuWordStart(text, position) {
  let start = position;
  while (start > 0 && start < text.length && OMC_RU_WORD_CHAR.test(text[start - 1])) start += 1;
  return start;
}

function omcRuSpan(text, start, end, breakPattern) {
  // Keep dotted identifiers like Node.js inside the clause.
  const isBreak = (i) => breakPattern.test(text[i]) &&
    !(text[i] === '.' && OMC_RU_WORD_CHAR.test(text[i - 1] ?? '') && OMC_RU_WORD_CHAR.test(text[i + 1] ?? ''));
  const floor = Math.max(0, start - OMC_RU_SPAN_LIMIT);
  let from = start;
  while (from > floor && !isBreak(from - 1)) from -= 1;
  if (from === floor) from = Math.min(start, omcRuWordStart(text, from));
  const ceiling = Math.min(text.length, end + OMC_RU_SPAN_LIMIT);
  let to = end;
  while (to < ceiling && !isBreak(to)) to += 1;
  if (to === ceiling) {
    while (to > end && to < text.length && OMC_RU_WORD_CHAR.test(text[to]) && OMC_RU_WORD_CHAR.test(text[to - 1])) to -= 1;
  }
  return { from, to };
}

function omcRuTerminal(text, end) {
  while (/[.!…]/u.test(text[end] ?? '')) end++;
  return end;
}

// A Russian sentence that ends in "?" and holds no imperative or polite request
// («autopilot сейчас активен?», «ralph уже работает?») only mentions the mode.
function omcRuIsBareQuestion(text, position, length, continuation = '') {
  const sentence = omcRuSpan(text, position, position + length, OMC_RU_SENTENCE_BREAK);
  const terminal = omcRuTerminal(text, sentence.to);
  // A standalone punctuation operand («замени ? на !») continues the command.
  if (/(?<!\p{L})замени(?:те)?[ \t]+$/iu.test(text.slice(sentence.from, sentence.to)) &&
      /^[?？][ \t]+на\s/iu.test(text.slice(terminal, terminal + OMC_RU_SPAN_LIMIT))) return false;
  // A wrapped or semicolon-separated alternative continues the same question.
  const tail = sentence.to === text.length ? continuation : text.slice(sentence.to, sentence.to + OMC_RU_SPAN_LIMIT);
  if (!/[?？]/u.test(text[terminal] ?? '') &&
      !/^(?:;|\r?\n)[ \t]*(?:или|либо)(?!\p{L})[^.!?？;\n]*[?？]/iu.test(tail)) return false;
  // A negated imperative isn't a request; keep any independent affirmative verb.
  const body = text.slice(sentence.from, sentence.to).replace(/ё/g, 'е')
    .replace(/(?<![\p{L}\p{N}_])не\s+\p{L}+/gu, phrase => OMC_RU_IMPERATIVE_PATTERN.test(phrase) ? ' ' : phrase);
  return /[а-я]/u.test(body) && !OMC_RU_IMPERATIVE_PATTERN.test(body) && !OMC_RU_POLITE_PATTERN.test(body);
}

const INFORMATIONAL_INTENT_PATTERNS = [
  /\b(?:what(?:'s|\s+is)|what\s+are|how\s+(?:to|do\s+i)\s+use|explain|explanation|tell\s+me\s+about|describe)\b/i,
  /(?:뭐야|뭔데|무엇(?:이야|인가요)?|어떻게|설명(?!서\s*(?:작성|만들|생성|추가|업데이트|수정|편집|쓰))|사용법|알려\s?줘|알려줄래|소개해?\s?줘|소개\s*부탁|설명해\s?줘|뭐가\s*달라|어떤\s*기능|기능\s*(?:알려|설명|뭐)|방법\s*(?:알려|설명|뭐))/u,
  /(?:とは|って何|使い方|説明|(?:について|に関して|違い)[^\n]{0,24}(?:教えて|説明|知りたい)|(?:どう|何が|どこが)違う)/u,
  /(?:什么是|什麼是|怎(?:么|樣)用|如何使用|解释|說明|说明)/u,
  /(?:ทำไม|อะไร|ยังไง|อย่างไร|คืออะไร|หมายถึง|แปลว่า|อธิบาย|มั้ย|ไหม|เหรอ|หรอ|หรือไม่|หรือเปล่า|ใช่ไหม|ถูกมั้ย|เกี่ยวกับ|เหมือน)/u,
];
const STRONG_HELP_QUERY_PATTERN =
  /\?|？|\b(?:how\s+(?:to|do\s+i)\s+use|what(?:'s|\s+is)|what\s+are|explain|describe|tell\s+me\s+about)\b|(?:사용법|使い方|什么是|怎么用|如何使用)/iu;
// Help-request constructions ("tell me", "how to use", "what is"), not bare
// help terms or particles such as 사용법, 使い方, or とは, keep task objects actionable.
const MULTILINGUAL_HELP_REQUEST_PATTERN =
  /(?:알려\s?줘|알려줄래|설명해\s?줘|뭐야|뭔데|어떻게\s*(?:써|쓰|사용)|教えて|説明して|って何|如何使用|怎(?:么|樣)用|是什么|什么是|(?:(?:请|請)\s*(?:解释|解釋|說明|说明)|(?:解释|解釋|說明|说明)(?:一下|下|如何|怎么|怎麼|怎样|怎樣))|คืออะไร|ใช้(?:งาน)?ยังไง|ใช้(?:งาน)?อย่างไร)/u;
const ENGLISH_HELP_REQUEST_PATTERN =
  /\b(?:what(?:'s|\s+is)|what\s+are|how\s+(?:to|do\s+i)\s+use|explain|describe|tell\s+me\s+about)\b/iu;
// Drive prefixes and timestamps contain colons that don't introduce payloads.
const OMC_RU_PAYLOAD_COLON = /：|(?!(?<=\d):\d)(?!(?<=\b[a-z]):[\\/]):/iu;
// A help header governs the example below only when its own last sentence asks for an explanation or rewrite of it
// ("Please explain:", "Fix the parser and describe this instruction:"). Task headers ("Do this:") do not.
function isGoverningHeader(line) {
  const sentence = line.trim().split(/(?<=[.!?？])\s+/u).at(-1);
  if (/^\s*(?:пожалуйста[, ]+)?объясни(?:те)?(?!\p{L})/iu.test(sentence) ||
      /^\s*(?:пожалуйста[, ]+)?переведи(?:те)?(?=\s*[:：]|\s+(?:на|с|это|эту|этот|следующую|текст|фразу|пример|инструкцию|команду|сообщение)(?!\p{L}))/iu.test(sentence)) return true;
  // The verb opens the sentence and stands right before the colon: "Please explain:".
  if (/^\s*(?:(?:please|can\s+you|could\s+you|would\s+you)[ ,]+)?(?:explain|describe|summari[sz]e|paraphrase|proofread|translate|rewrite)\s*[:：]\s*$/i.test(sentence)) return true;
  // Otherwise the verb must govern an instruction, example, prompt or text that closes the header ("Rewrite this example instruction:").
  return /\b(?:explain|describe|summari[sz]e|paraphrase|proofread|translate|rewrite)\s+(?:(?:the|this|these|following|an?|each|that|those|my|your)\s+)*(?:example\s+)?(?:instructions?|examples?|prompts?|text)(?:\s+below)?\s*[:：]\s*$/iu.test(sentence);
}
function hasGoverningReferenceRequest(text) {
  if (/^\s*(?:пожалуйста[, ]+)?объясни(?:те)?(?!\p{L})/iu.test(text)) return true;
  // A translation header can introduce quoted instructions or a localization task.
  if (/^\s*(?:пожалуйста[, ]+)?переведи(?:те)?(?=\s*[:：]|\s+(?:на|с|это|эту|этот|следующую|текст|фразу|пример|инструкцию|команду|сообщение)(?!\p{L}))/iu.test(text)) return true;
  // Conjunctions inside an explanation's colon-delimited payload remain governed.
  const colon = text.search(OMC_RU_PAYLOAD_COLON);
  if (colon >= 0 && hasEnglishHelpOrRewrite(text.slice(0, colon))) return true;
  const clauses = text.split(/\b(?:and(?:\s+then)?|then)\s+(?=[а-яё])/iu);
  const last = clauses.at(-1);
  return hasEnglishHelpOrRewrite(clauses.length > 1 && last.toLowerCase().search(OMC_RU_IMPERATIVE_PATTERN) === 0 ? last : text);
}
function hasEnglishHelpOrRewrite(request) {
  const task = request.replace(/^\s*(?:(?:can|could|would)\s+you\s+)?(?:please,?\s+)?/i, '');
  if (/^(?:summari[sz]e|paraphrase|proofread)\b|^translate\s+(?:to|into|from)\b/i.test(task)) return true;
  if (/^(?:translate|rewrite)(?:\s*(?:$|[:：])|\s+(?:(?:the|this|these|following|an?)\s+)*(?:examples?|instructions?|prompts?|commands?|references?|text|sentences?|messages?|documentation|phrases?|quotes?)\b)/i.test(task)) return true;
  const helpPattern = new RegExp(ENGLISH_HELP_REQUEST_PATTERN, 'giu');
  for (const clause of request.split(/[,;:]|\b(?:and|then|but)\b/i)) {
    let cursor = 0;
    for (const help of clause.matchAll(helpPattern)) {
      // After a task verb, help words in this clause are task objects.
      const before = clause.slice(cursor, help.index);
      if (TASK_ACTION_VERB_PATTERN.test(before) || AUTOPILOT_COMMAND_AFTER.test(` ${before.trimStart()}`)) break;
      if (!/\b(?:no need to|not|don['’]t|never|avoid)\s*$/i.test(before)) return true;
      cursor = help.index + help[0].length;
    }
  }
  return false;
}
const TASK_ACTION_VERB_PATTERN =
  /\b(?:fix|debug|investigate|resolve|handle|patch|address|implement|build|create|make|run|start|enable|activate|invoke|trigger|launch)\b|(?:ทำ|ทํา|สร้าง|แก้|เปิด|รัน|เรียก|เริ่ม|만들어줘|만들어|생성해|추가해|수정해|편집해|작성해|구현해|고쳐(?:줘)?|실행해|作成して|作って|修正して|直して|追加して|実装して|更新して|実行して|创建|生成|修复|修改|构建|实现|执行)/iu;
const RESULTS_REPORTING_REQUEST_PATTERN =
  /(?:(?:결과|변경\s*(?:사항|내용)|수정\s*(?:사항|내용)|変更(?:内容|点)|修正内容)[^\n]{0,24}(?:알려\s?줘|알려줄래|설명해\s?줘|教えて|説明して)|(?:(?:结果|結果|(?:改动|改動|更改|修改|变更|變更)(?:内容|內容|结果|結果))[^\n]{0,24}(?:解释|說明|说明)|(?:解释|說明|说明)[^\n]{0,24}(?:结果|結果|改动|改動|更改|修改|变更|變更))|(?:results?|changes?|summary)[^\n]{0,24}(?:tell\s+me|explain|describe)|(?:tell\s+me|explain|describe)[^\n]{0,24}(?:results?|changes?|summary))/iu;
const INFORMATIONAL_CONTEXT_WINDOW = 80;
const QUOTED_SPAN_PATTERN =
  /(?<![\d\\])"(?:[^"\\\n]|\\[^\n]){1,400}"|(?<!\\)(?=')(?:(?<![\p{L}\p{N}])|(?<=(?<![\p{L}\p{N}_])(?:[NnEeUu]|[Rr][BbFfTt]?|[BbFfTt][Rr]?)))'(?:[^'\\\n]|\\[^\n]|(?<=[\p{L}\p{N}])'(?=\p{L})){1,400}'(?![\p{L}\p{N}])|“[^”\n]{1,400}”|„[^”“\n]{1,400}[”“]|‘(?:[^’\n]|(?<=[\p{L}\p{N}])’(?=\p{L})){1,400}’|«[^«»\n]+»/gu;
const REFERENCE_META_PATTERNS = [
  // A retelling request quotes an instruction; it does not ask to run the mode.
  /(?<![\p{L}\p{N}_])перескажи(?:те)?(?![\p{L}\p{N}_])/iu,
  /(?<![\p{L}\p{N}_])в\s+(?:документации|инструкции|руководстве|статье|справке)\s+(?:написано|сказано|указано|говорится|рекомендуется)(?!\p{L})/iu,
  /\b(?:vs\.?|versus|compared\s+to|comparison|compare|article|blog\s+post|documentation|docs?|reference)\b/i,
  /(?:비교|차이|설명|정리|문서|자료|가이드|이\s*(?:글|비교|문서)는|블로그)/u,
  /\b(?:this\s+(?:article|comparison|guide|documentation|doc)|quoted|quote(?:d)?)\b/i,
  /(?:เปรียบเทียบ|ต่างกัน|ความต่าง|เอกสาร|บทความ|ไกด์|คู่มือ|เกี่ยวกับ|เหมือน)/u,
];
// Reported speech quotes an instruction only when its verb ends the clause right before the command:
// «Он говорит: запусти ralph», «Коллега сказал, что нужно запустить ralph». Other clauses are ordinary text.
const REPORTED_SPEECH_QUOTE = /(?<![\p{L}\p{N}_])(?:говор(?:ит|ят)|сказал[аи]?|написал[аи]?|пишет|пишут|напишет|советует|советуют|посоветовали)(?:те)?(?:[ \t]*:|[ \t]*,[ \t]*что[ \t]+(?:нужно|надо))/iu;
const REPORTED_SPEECH_BEFORE_COMMAND = new RegExp(REPORTED_SPEECH_QUOTE.source + '[ \\t]*(?:[«"“][ \\t]*)?(?:(?:пожалуйста|срочно|просто)[, \\t]+)?$', 'iu');
const REFERENCE_EXPLANATION_PATTERNS = [
  // Korean section labels (conclusion, features, example, summary, pros, cons, explanation). Only the
  // whitespace of the label's own line is skipped: every earlier line break is its own start position.
  /(?:^|\n)[^\S\n]*(?:\uACB0\uB860|\uD2B9\uC9D5|\uC608\uC2DC|\uC694\uC57D|\uC7A5\uC810|\uB2E8\uC810|\uC124\uBA85)\s*[:\uFF1A]/u,
  /\b(?:summary|conclusion|key\s+points?|example|examples|pros|cons|overview)\s*:/i,
  /[^\n]{1,80}=\s*["“]/,
  /[→⇒]/,
];
const QUESTION_FOLLOWUP_PATTERNS = [
  /\b(?:how\s+many|how\s+much|why|what\s+happened|what\s+went\s+wrong|token\s+budget|cost|pricing)\b/i,
  /(?:왜|얼마|몇\s*번|몇번|토큰|가격|비용|질문)/u,
  /(?:ทำไม|อะไร|ยังไง|อย่างไร|เท่าไหร่|กี่|มั้ย|ไหม|เหรอ|หรอ|หรือไม่|หรือเปล่า|ใช่ไหม|ถูกมั้ย)/u,
];

// Patterns that identify system-generated echoes (hook outputs) which can be
// pasted back into the prompt verbatim. If a mode keyword only appears inside
// such an echo block we MUST NOT re-activate the mode: otherwise a user who
// copies a "[RALPH LOOP - ITERATION N] ..." block into a new session to debug
// it will unintentionally re-trigger ralph, and the pasted text ends up as
// the new state.prompt — producing a recursive self-reinforcing loop.
// Continuation lines that hook output typically emits DIRECTLY after a
// recognized block header. They must be stripped only in that context —
// never standalone — because a user might legitimately start a prompt with
// "Task: …" or similar (Codex automated review P1/P2 on #2795).
const ECHO_CONTINUATION = '(?:\\r?\\n[ \\t]*(?:Task:\\s|When FULLY complete \\(after Architect verification\\)|run\\s+\\/oh-my-claudecode:cancel).*)*';

// NOTE: each pattern is a SINGLE LOGICAL BLOCK: the block header line +
// zero-or-more continuation lines that hooks emit right after it. The whole
// match is stripped together. Both `i` (case-insensitive against the
// lower-cased cleanPrompt upstream) and `m` (so `^`/`$` match line
// boundaries) are required.
function buildEchoBlockRegex(headerBody) {
  return new RegExp(`^[ \\t]*${headerBody}.*${ECHO_CONTINUATION}$`, 'gim');
}

const SYSTEM_ECHO_BLOCK_PATTERNS = [
  // persistent-mode.mjs block headers
  buildEchoBlockRegex('\\[RALPH LOOP\\s*-\\s*ITERATION[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[RALPH LOOP\\s*-\\s*(?:HARD LIMIT|EXTENDED)\\]'),
  buildEchoBlockRegex('\\[TEAM\\s*-\\s*Phase:[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[AUTOPILOT[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[ULTRAPILOT[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[ULTRAWORK[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[PIPELINE[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[SWARM[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[TOOL ERROR[^\\]\\n]*\\]'),
  // keyword-detector.mjs block headers
  buildEchoBlockRegex('\\[MAGIC KEYWORD:[^\\]\\n]*\\]'),
  buildEchoBlockRegex('\\[MAGIC KEYWORDS DETECTED:[^\\]\\n]*\\]'),
  // Stop-hook wrapping by the Claude Code harness
  buildEchoBlockRegex('Stop hook (?:blocking error|feedback|stopped continuation)'),
  buildEchoBlockRegex('PreToolUse:[^\\n]*hook additional context:'),
  buildEchoBlockRegex('PostToolUse:[^\\n]*hook additional context:'),
];

// Signature lines indicating the text is predominantly a system echo. Even
// when the block patterns above fail to delimit cleanly (e.g. truncation),
// presence of these sentinels should make us treat the prompt as an echo.
// All patterns use `i` because hasActionableKeyword sees a lowercased prompt.
const SYSTEM_ECHO_SIGNATURES = [
  /\bWhen FULLY complete \(after Architect verification\)\b/i,
  /\brun\s+\/oh-my-claudecode:cancel\b/i,
  /\[RALPH LOOP\s*-\s*ITERATION\b/i,
];

const MAX_STATE_PROMPT_LEN = 500;
// Must match PASTED_ECHO_PROMPT_SENTINEL in persistent-mode.mjs/.cjs and
// src/hooks/autopilot/enforcement.ts, which treat it as an orphan marker.
const PASTED_ECHO_PROMPT_SENTINEL = '(prompt omitted: pasted system echo)';

function stripSystemEchoes(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let cleaned = text;
  for (const pattern of SYSTEM_ECHO_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(pattern, ' ');
  }
  return cleaned;
}

function looksLikeSystemEcho(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (SYSTEM_ECHO_SIGNATURES.some((pattern) => pattern.test(text))) return true;
  // Also treat the presence of ANY echo block pattern as an echo, so that
  // mode-specific paste blocks (AUTOPILOT, ULTRAWORK, TEAM, etc.) are
  // recognized without needing a dedicated signature line.
  for (const pattern of SYSTEM_ECHO_BLOCK_PATTERNS) {
    const probe = new RegExp(pattern.source, pattern.flags.replace('g', ''));
    if (probe.test(text)) return true;
  }
  return false;
}

/**
 * Sanitize a prompt before persisting it to a *-state.json file.
 * Returning the raw prompt risks storing large system echoes or pasted
 * hook output, which persistent-mode.mjs would then blast back into the
 * next Stop-hook block reason on every iteration.
 *
 * Strategy:
 * 1. Strip echoes first. If non-empty content remains AND that remainder no
 *    longer looks like an echo, keep it (preserves the real user request in
 *    an "echo + blank line + real request" paste).
 * 2. Otherwise, if the raw prompt looks like a pure echo, substitute the
 *    placeholder sentinel.
 * 3. Finally, hard-truncate to MAX_STATE_PROMPT_LEN chars.
 *
 * With OMC_PRIVATE_TAGS=1 the text inside <private> tags is removed first.
 */
function sanitizePromptForState(prompt) {
  if (typeof prompt !== 'string') return '';
  const kept = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(prompt) : prompt;
  const trimmed = kept.trim();
  if (!trimmed) return '';

  const stripped = stripSystemEchoes(trimmed).trim();
  if (stripped.length > 0 && !looksLikeSystemEcho(stripped)) {
    return stripped.length > MAX_STATE_PROMPT_LEN
      ? `${stripped.slice(0, MAX_STATE_PROMPT_LEN - 3)}...`
      : stripped;
  }

  if (looksLikeSystemEcho(trimmed)) {
    return PASTED_ECHO_PROMPT_SENTINEL;
  }

  // Fallback (stripping left nothing but original isn't recognizably an echo)
  const base = stripped.length > 0 ? stripped : trimmed;
  return base.length > MAX_STATE_PROMPT_LEN
    ? `${base.slice(0, MAX_STATE_PROMPT_LEN - 3)}...`
    : base;
}
const MODE_REFERENCE_PATTERN =
  /\b(?:ralph|autopilot|auto[\s-]?pilot|ultragoal|ultrawork|ulw|ralplan|ultrathink|deepsearch|deep[\s-]?analyze|deepanalyze|deep[\s-]interview|ouroboros|ccg|claude-codex-gemini|deerflow)\b/gi;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getLineBounds(text, position) {
  const start = text.lastIndexOf('\n', Math.max(0, position - 1)) + 1;
  const nextNewline = text.indexOf('\n', position);
  const end = nextNewline === -1 ? text.length : nextNewline;
  return { start, end };
}

function hasActivationBeforeQuote(text, start) {
  const prefix = text.slice(Math.max(0, start - INFORMATIONAL_CONTEXT_WINDOW), start);
  return AUTOPILOT_ACTIVATION_BEFORE.test(prefix.replace(/\ban\s+$/i, 'a '));
}

// Test only the governing verb and the opening mode, never verbs inside the quote.
function hasRussianQuotedCommand(text, start, end, keyword) {
  const body = text.slice(start + 1, end - 1).trimStart();
  if (!body.startsWith(keyword) || !/^(?:$|[ \t]*[:：])/u.test(body.slice(keyword.length))) return false;
  const prefix = text.slice(Math.max(0, start - OMC_RU_SPAN_LIMIT), start);
  return hasRussianActivation(prefix + keyword + text.slice(end, end + INFORMATIONAL_CONTEXT_WINDOW), keyword, prefix.length);
}

// A quote that spans lines (straight or curly) is a whole-line quotation: it opens a line, follows a colon or ends a line,
// and closes at a line end (optionally after punctuation). Any other straight quote is an ordinary mark.
function isLineWrappedQuote(text, start, end) {
  const linePrefix = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
  const openEnd = text.indexOf('\n', start + 1);
  const afterOpen = text.slice(start + 1, openEnd === -1 ? text.length : openEnd);
  const closeEnd = text.indexOf('\n', end);
  const afterClose = text.slice(end, closeEnd === -1 ? text.length : closeEnd);
  const closeLinePrefix = text.slice(text.lastIndexOf('\n', end - 1) + 1, end - 1);
  const opens = /^[ \t]*$/.test(linePrefix) || /:[ \t]*$/.test(linePrefix) || /^[ \t]*$/.test(afterOpen);
  // A quote that opens at a line end closes at a line start; a mid-line closing mark leaves the opener stray.
  if (/^[ \t]*$/.test(afterOpen) && !/^[ \t]*$/.test(closeLinePrefix)) return false;
  return opens && /^[.!?…,;:)\]]*[ \t]*$/.test(afterClose);
}
// Line-local masking cannot see balanced quotes spanning several lines.
// Keep the full prompt resident while Autopilot checks successive windows.
let wrappedQuotes, previousWrappedQuotes;
function insideWrappedQuote(text, position) {
  if (previousWrappedQuotes?.text === text) {
    [wrappedQuotes, previousWrappedQuotes] = [previousWrappedQuotes, wrappedQuotes];
  }
  if (wrappedQuotes?.text !== text) {
    const mask = new Uint8Array(text.length);
    // In-word apostrophes (Don't, Don’t) do not close single-quoted prose.
    // SQL and Python literal prefixes are not contractions.
    // A trailing inch mark (12" wide) cannot open a multiline quotation.
    // Escaped quote literals (\" and \') are not delimiters.
    const quotes = /«[^«»]*»|“[^“”]*”|„[^„”“]*[”“]|(?<![\d\\])"(?:[^"\\]|\\[\s\S])*"|‘(?:[^‘’]|(?<=[\p{L}\p{N}])’(?=\p{L}))*’|(?<!\\)(?=')(?:(?<![\p{L}\p{N}])|(?<=(?<![\p{L}\p{N}_])(?:[NnEeUu]|[Rr][BbFfTt]?|[BbFfTt][Rr]?)))'/gu;
    // Prefixed openers share the next non-word apostrophe. Cache even
    // failed searches so each suffix is scanned at most once.
    const delimiter = /(?<!\\)(?:(?<![\p{L}\p{N}])'|'(?!\p{L}))/gu;
    let next = -1;
    let match;
    while ((match = quotes.exec(text))) {
      if (match[0] === "'") {
        // An apostrophe before a digit ('90s) opens no quotation.
        if (/^\p{N}/u.test(text.slice(match.index + 1, match.index + 2))) continue;
        if (next < quotes.lastIndex) {
          delimiter.lastIndex = quotes.lastIndex;
          next = delimiter.exec(text)?.index ?? text.length;
        }
        if (next === text.length || /^[\p{L}\p{N}]/u.test(text.slice(next + 1, next + 3))) continue;
        quotes.lastIndex = next + 1;
        match[0] = text.slice(match.index, quotes.lastIndex);
      }
      // A straight quote spanning lines must be a whole-line quotation; otherwise the scan resumes inside it.
      if ('"\'“‘'.includes(match[0][0]) && match[0].includes('\n') &&
          !isLineWrappedQuote(text, match.index, match.index + match[0].length)) {
        quotes.lastIndex = match.index + 1;
        next = -1;
        continue;
      }
      // The line matcher covers only 400 body characters plus delimiters.
      if (match[0].length <= 402 && !match[0].includes('\n')) continue;
      mask.fill(1, match.index, match.index + match[0].length);
      // An external verb can direct the opening command, not later examples.
      const opening = match[0].slice(1).trimStart().replace(/^[$/!][ \t]*/, '');
      const mode = opening.match(/^([\p{L}-]+(?: [\p{L}-]+)?)[ \t]*[:：]/u)?.[1];
      if (hasActivationBeforeQuote(text, match.index) ||
          (mode && hasRussianQuotedCommand(text, match.index, match.index + match[0].length, mode))) {
        mask[match.index + match[0].length - opening.length] = 0;
      }
    }
    previousWrappedQuotes = wrappedQuotes;
    wrappedQuotes = { text, mask };
  }
  return wrappedQuotes.mask[position] === 1;
}

// Matches advance left to right. Mask once per line, retaining original
// offsets for quote lookups and the Russian clause scanner.
// Autopilot alternates between the full prompt and a bounded context window.
let cachedKeywordLine, previousKeywordLine;
function getKeywordLine(text, position) {
  if (previousKeywordLine?.text === text && position >= previousKeywordLine.start && position < previousKeywordLine.end) {
    [cachedKeywordLine, previousKeywordLine] = [previousKeywordLine, cachedKeywordLine];
  }
  if (cachedKeywordLine?.text === text && position >= cachedKeywordLine.start && position < cachedKeywordLine.end) {
    return cachedKeywordLine;
  }
  const { start, end } = getLineBounds(text, position);
  const line = text.slice(start, end);
  const quotes = new Map();
  const masked = line.replace(QUOTED_SPAN_PATTERN, (match, offset) => {
    const span = { start: start + offset, end: start + offset + match.length };
    for (let i = span.start; i < span.end; i++) quotes.set(i, span);
    return ' '.repeat(match.length);
  });
  previousKeywordLine = cachedKeywordLine;
  cachedKeywordLine = { text, start, end, line, masked, quotes };
  return cachedKeywordLine;
}

// Bounds of the specific quoted span containing `position`, or null if none.
// Used to scope the execution-directive check for the quote exemption to
// this keyword's own quote — not the generic ±80-char context window, which
// can otherwise pick up an unrelated genuine command elsewhere in the same
// message and wrongly neutralize the exemption for a keyword that is purely
// quoted as an example.
function findQuotedSpanBounds(text, position) {
  return getKeywordLine(text, position).quotes.get(position) ?? null;
}

function stripQuotedSpans(text) {
  return text.replace(QUOTED_SPAN_PATTERN, ' ');
}

function countDistinctModeReferences(text) {
  const matches = text.match(MODE_REFERENCE_PATTERN) ?? [];
  const normalized = new Set(
    matches.map((match) => match.toLowerCase().replace(/\s+/g, '').replace(/-/g, '')),
  );
  return normalized.size;
}

// Quoted mentions and reference detection share the same prompt-wide scan.
let cachedQuestion;
function hasUnquotedQuestion(text) {
  if (cachedQuestion?.text !== text) {
    const unquoted = stripQuotedSpans(text);
    cachedQuestion = { text, result: QUESTION_FOLLOWUP_PATTERNS.some(pattern => pattern.test(unquoted)) };
  }
  return cachedQuestion.result;
}

// Every mention in the same prompt shares this whole-text classification.
let cachedReference;
function looksLikeReferenceContent(text) {
  if (cachedReference?.text === text) return cachedReference.result;
  cachedReference = { text, result: classifyReferenceContent(text) };
  return cachedReference.result;
}

function classifyReferenceContent(text) {
  const hasReferenceMeta = REFERENCE_META_PATTERNS.some((pattern) => pattern.test(text));
  const hasExplanationShape = REFERENCE_EXPLANATION_PATTERNS.some((pattern) => pattern.test(text));
  const hasAnyModeMention = countDistinctModeReferences(text) >= 1;
  const hasMultipleModeMentions = countDistinctModeReferences(text) >= 2;
  const hasQuestionOutsideQuotes = hasUnquotedQuestion(text);

  return (
    (hasReferenceMeta && (hasExplanationShape || hasAnyModeMention || hasQuestionOutsideQuotes)) ||
    (hasExplanationShape && (hasMultipleModeMentions || hasQuestionOutsideQuotes)) ||
    (hasMultipleModeMentions && hasQuestionOutsideQuotes)
  );
}

function hasEnglishActivation(context, keyword) {
  const escaped = escapeRegExp((keyword || '').trim());
  if (!escaped) return false;

  const patterns = [
    new RegExp(`\\b(?:use|run|start|enable|activate|invoke|trigger|launch)\\b[^\\n]{0,28}\\b${escaped}\\b`, 'i'),
    new RegExp(`\\b(?:fix|debug|investigate|resolve|handle|patch|address)\\b[^\\n]{0,28}\\b(?:issue|bug|problem|error)\\b[^\\n]{0,12}\\b(?:with|in)\\s+\\b${escaped}\\b`, 'i'),
  ];
  return patterns.some((pattern) => pattern.test(context));
}

function hasRussianActivationNearKeyword(text, position, keyword) {
  // The governing «если» may precede the short English activation window.
  const start = Math.max(0, position - OMC_RU_SPAN_LIMIT);
  const end = position + keyword.length + INFORMATIONAL_CONTEXT_WINDOW;
  return hasRussianActivation(text.slice(start, end), keyword, position - start);
}

function hasRussianActivation(context, keyword, offset) {
  if (!omcRuIsModeKeyword(keyword)) return false;
  const escaped = escapeRegExp((keyword || '').trim());

  // A Russian activation verb before an English mode name («запусти ralph»,
  // «включи autopilot», «запусти $ralph»); a negated verb («не запускай ralph») does not count.
  const activation = new RegExp(`(?<![\\p{L}\\p{N}_])(?<!(?<![\\p{L}\\p{N}_])не\\s+(?:(?:надо|нужно|стоит|следует|хочу|хотим|буду|будем|можно)\\s+)?)` +
      // A wrapped condition or negated modal is not an affirmative request.
      `(?:(?:запусти|запускай|включи|включай|вруби|активируй|используй|юзай|стартуй|начни|начинай|подключи|давай)(?:те)?|(?:^|(можешь|можете|сможешь|сможете|мог(?:ла|ли)?[ \\t]+бы|прошу|нужно|надо|хочу)[ \\t]+)(?:запустить|запускать|включить|включать|врубить|активировать|подключить)|поехали|го)` +
      `[ \\t]+(?:пожалуйста[ \\t]+)?(?:режим[ \\t]+)?\\$?${escaped}(?![\\p{L}\\p{N}_/\\\\-]|\\.[\\p{L}\\p{N}_])` +
      `(?![ \\t]+(?:нельзя|запрещено|(?:пока[ \\t]+)?не[ \\t]+(?:нужно|надо|стоит|следует|хочу|буду|будем|запустить|запускать|включить|включать|врубить|активировать|подключить|использовать))(?![\\p{L}\\p{N}_]))`, 'giu');
  // Preserve offsets before the target. Unwrap only the target itself so
  // its suffix remains adjacent (e.g. "autopilot".mjs is still a file).
  const masked = context.replace(QUOTED_SPAN_PATTERN, (quote, index) =>
    index + 1 === offset && quote.slice(1, -1).toLowerCase() === keyword.toLowerCase()
      ? ` ${keyword}` : '"'.repeat(quote.length));
  for (const match of masked.matchAll(activation)) {
    if (match.index + match[0].length !== offset + keyword.length) continue;
    // «Давай» proposes the action after the target, which may be a shutdown.
    if (/^давай(?:те)?\s/iu.test(match[0]) &&
        /^[ \t]+(?:пока[ \t]+)?(?:выключим|отключим|остановим|отменим|выключать|отключать|останавливать|отменять)(?![\p{L}\p{N}_])/iu.test(masked.slice(offset + keyword.length))) continue;
    // A polite can-form inside a question clause is part of the question.
    if (/^(?:можешь|можете|сможешь|сможете)$/iu.test(match[1] ?? '') && OMC_RU_QUESTION_CLAUSE_BEFORE.test(masked.slice(0, match.index))) continue;
    // Scan the bounded prefix only for a matching modal, not at every word boundary.
    if (match[1] && /(?<![\p{L}\p{N}_])(?:если\s(?:[^,;.!?]|\.(?=[\p{L}\p{N}_]))*|не\s+(?:очень|особо|совсем|слишком)\s+)$/iu.test(masked.slice(0, match.index))) continue;
    // A reference can report an imperative as well as a modal instruction.
    const { from } = omcRuSpan(masked, match.index, match.index, /[;.!?]/u);
    const source = masked.slice(from, match.index);
    // A modal word starts the match, so its clause ends with that word.
    const clause = match[1] ? `${source}${match[1]} ` : source;
    return !REFERENCE_META_PATTERNS.some(pattern => pattern.test(source)) && !REPORTED_SPEECH_BEFORE_COMMAND.test(clause);
  }
  return false;
}

function hasDirectInvocationPrefix(text, position) {
  const prefix = text.slice(0, position);
  return /^\s*(?:[$/!]\s*|force:\s*|\/?oh-my-(?:claudecode|codex):\s*)?$/i.test(prefix);
}

// A leading alias is direct only with invocation syntax or an action; a bare
// alias can be ordinary prose in supported languages.
function hasDirectLeadingInvocation(text, position, keywordLength) {
  const prefix = text.slice(0, position);
  if (!hasDirectInvocationPrefix(text, position)) {
    return false;
  }

  if (/^\s*\/oh-my-(?:claudecode|codex):\s*$/i.test(prefix)) {
    return true;
  }

  return /^\s*[:：]/.test(text.slice(position + keywordLength)) || hasLeadingCommandVerb(text, position, keywordLength);
}

function hasLeadingCommandVerb(text, position, keywordLength) {
  return /^\s+(?:fix|debug|investigate|resolve|handle|patch|address|implement|build|create|make|run|start|enable|activate|invoke|trigger|launch|plan)\b/i.test(
    text.slice(position + keywordLength),
  );
}

function hasConversationalInvocationNearKeyword(text, position, _keywordLength, _keywordText) {
  if (findQuotedSpanBounds(text, position)) {
    return false;
  }

  const start = Math.max(0, position - INFORMATIONAL_CONTEXT_WINDOW);
  const prefix = stripQuotedSpans(text.slice(start, position));
  const conversationalInvocationPatterns = [
    /\bplease\s+$/i,
    /\blet['’]?s\s+$/i,
    /\bi\s+(?:want|need|would\s+like)\s+(?:a|an)\s+$/i,
    /\b(?:can|could|would|will)\s+you\s+$/i,
  ];

  return conversationalInvocationPatterns.some((pattern) => pattern.test(prefix));
}

function hasExplicitInvocationContext(text, position, keywordLength, keywordText) {
  if (hasDirectInvocationPrefix(text, position)) {
    return true;
  }

  const start = Math.max(0, position - INFORMATIONAL_CONTEXT_WINDOW);
  const end = Math.min(text.length, position + keywordLength + INFORMATIONAL_CONTEXT_WINDOW);
  const context = text.slice(start, end);
  if (hasEnglishActivation(context, keywordText) || hasRussianActivationNearKeyword(text, position, keywordText)) {
    return true;
  }

  return hasConversationalInvocationNearKeyword(text, position, keywordLength, keywordText);
}

function hasExplicitRalphInvocationContext(text, position, keywordLength, keywordText) {
  const normalizedKeyword = (keywordText || '').toLowerCase().replace(/\s+/g, '');
  const prefix = text.slice(0, position);
  const suffix = text.slice(position + keywordLength);

  if (/^\s*(?:[$/!]\s*|force:\s*|\/?oh-my-(?:claudecode|codex):\s*)$/i.test(prefix)) {
    return true;
  }

  const start = Math.max(0, position - INFORMATIONAL_CONTEXT_WINDOW);
  const end = Math.min(text.length, position + keywordLength + INFORMATIONAL_CONTEXT_WINDOW);
  const context = text.slice(start, end);
  if (hasEnglishActivation(context, keywordText) || hasRussianActivationNearKeyword(text, position, keywordText)) {
    return true;
  }

  if (normalizedKeyword === '랄프' || normalizedKeyword === 'ラルフ') {
    return /^\s*(?:켜|켜줘|실행|시작|돌려|돌려줘|써|써줘|사용해|진행해|起動|開始|実行|使って|やって|を?実行|を?起動|を?開始)/u.test(suffix);
  }

  if (normalizedKeyword !== 'ralph') {
    return false;
  }

  if (/^\s*[:：]\s*\S/.test(suffix)) {
    return true;
  }

  return /^['"]?\s+(?:this\b|and\s+)?(?:fix\b|debug\b|investigate\b|resolve\b|handle\b|patch\b|address\b|implement\b|run\b|start\b|enable\b|activate\b|invoke\b|trigger\b|launch\b)|^['"]?\s+this\b|^\s+the\s+[^.?!\n]{0,60}\buntil\b/i.test(suffix);
}

function hasDiagnosticIntentNearKeyword(context, keyword) {
  const escaped = escapeRegExp((keyword || '').trim());
  if (!escaped) return false;

  const patterns = [
    new RegExp(`\\b${escaped}\\b[^\\n]{0,48}\\b(?:keeps?\\s+(?:looping|re-?running)|has\\s+(?:a\\s+)?(?:bug|issue|problem|error)|is\\s+(?:stuck|broken|failing)|loop(?:ing)?)\\b`, 'i'),
    new RegExp(`\\b(?:bug|issue|problem|error)\\b[^\\n]{0,16}\\b(?:with|in)\\s+\\b${escaped}\\b`, 'i'),
    new RegExp(`${escaped}.{0,14}(?:자꾸|계속).{0,14}(?:재실행|반복|루프|멈추)`, 'u'),
    // Japanese: repeated-failure complaint — direct mirror of the Korean 자꾸/계속 line above
    // (frequency adverb + problem verb). No P2 subject-particle pattern / no work-request escape: Korean parity.
    new RegExp(`${escaped}[^\\n]{0,16}(?:また|何度も|ずっと|頻繁|繰り返|いつも)[^\\n]{0,16}(?:失敗|エラー|ループ|止ま|落ち|再実行|動かな|フリーズ|壊れ|クラッシュ|こけ|暴走|無限)`, 'u'),
  ];

  return patterns.some((pattern) => pattern.test(context));
}

function isAutopilotCreationAlias(keywordText) {
  const normalized = (keywordText || '').toLowerCase().trim();
  return /^(?:build|create|make)\s+me\b/.test(normalized) || /^i\s+want\s+an?(?:\s+(?:app|feature|project|tool|plugin|website|api|server|cli|script|system|service|dashboard|bot|extension))?\s*$/.test(normalized);
}

function hasResultsReportingRequestAfterAction(text) {
  const taskText = stripQuotedSpans(text);
  const reportingRequestIndex = taskText.search(RESULTS_REPORTING_REQUEST_PATTERN);
  if (reportingRequestIndex <= 0) return false;

  const precedingTaskText = taskText.slice(0, reportingRequestIndex);
  const precedingTextHasHelpRequest =
    ENGLISH_HELP_REQUEST_PATTERN.test(precedingTaskText) || MULTILINGUAL_HELP_REQUEST_PATTERN.test(precedingTaskText);
  return !precedingTextHasHelpRequest && TASK_ACTION_VERB_PATTERN.test(precedingTaskText);
}

function hasActionableRequestLine(text) {
  const taskText = stripQuotedSpans(text);
  if (/\?|？/u.test(taskText) || !TASK_ACTION_VERB_PATTERN.test(taskText)) return false;
  const hasHelpRequest = ENGLISH_HELP_REQUEST_PATTERN.test(taskText) || MULTILINGUAL_HELP_REQUEST_PATTERN.test(taskText);
  return !hasHelpRequest || hasResultsReportingRequestAfterAction(taskText);
}

function hasActionableCommandAfterSeparator(text, position, keywordLength) {
  const suffix = text.slice(position + keywordLength).match(/^\s*[:：]\s*([^\n]{0,80})/u)?.[1] ?? '';
  const taskText = stripQuotedSpans(suffix);
  if (/\?|？/u.test(taskText)) {
    return false;
  }
  if (
    (ENGLISH_HELP_REQUEST_PATTERN.test(taskText) || MULTILINGUAL_HELP_REQUEST_PATTERN.test(taskText)) &&
    !hasResultsReportingRequestAfterAction(taskText)
  ) {
    return false;
  }
  return TASK_ACTION_VERB_PATTERN.test(taskText);
}

function isRalphUltraworkMetaOrBanterContext(context, keywordText) {
  const normalizedKeyword = (keywordText || '').toLowerCase().replace(/\s+/g, '');
  if (!['ralph', '랄프', 'ラルフ', 'ultrawork', 'ulw', 'uw', '울트라워크', 'ウルトラワーク'].includes(normalizedKeyword)) {
    return false;
  }

  const currentKeywordAliases = normalizedKeyword === 'ralph' || normalizedKeyword === '랄프' || normalizedKeyword === 'ラルフ'
    ? ['랄프', 'ラルフ']
    : ['울트라워크', 'ウルトラワーク'];
  const currentKeywordPattern = currentKeywordAliases.join('|');
  const imperativeVerbPattern = '켜|켜줘|실행|시작|돌려|돌려줘|써|써줘|사용해|진행해';
  const koreanImperativePatterns = [
    new RegExp(`(?:${currentKeywordPattern})[^?？\n]{0,16}(?:${imperativeVerbPattern})`, 'u'),
    new RegExp(`(?:${imperativeVerbPattern})[^?？\n]{0,16}(?:${currentKeywordPattern})`, 'u'),
  ];
  if (koreanImperativePatterns.some((pattern) => pattern.test(context))) {
    return false;
  }

  const metaOrBanterPatterns = [
    /[?？].{0,12}(?:ㅋ{1,}|ㅎ{1,}|lol|lmao)/iu,
    /(?:ㅋ{1,}|ㅎ{1,}|lol|lmao).{0,40}[?？]/iu,
    /(?:ralph|랄프|ultrawork|ulw|uw|울트라워크).{0,40}(?:라도|줘야\s*해|쥐어\s*줘야\s*해|해야\s*해).{0,20}[?？]/iu,
    /(?:관계|관련|연관|차이|비교).{0,40}(?:뭐|무엇|어떻게|설명|알려|궁금|인가|야|냐|니|까|[?？])/u,
    /(?:뭐|무엇|어떻게|설명|알려|궁금).{0,40}(?:관계|관련|연관|차이|비교)/u,
  ];

  return metaOrBanterPatterns.some((pattern) => pattern.test(context));
}

function getLeadingRequestLine(text, position, keywordLength, line) {
  const [sameLine, ...rest] = text.slice(position + keywordLength).replace(/^[^\S\n]*[:：]?/u, '').split('\n');
  if (sameLine.trim()) {
    return line;
  }
  return rest.find((candidate) => candidate.trim()) ?? line;
}

function isInformationalKeywordContext(text, position, keywordLength, keywordText, englishAutopilot = false) {
  // Politeness around a standalone cancellation is not a question about it.
  if (/^(?:stopomc|cancelomc)$/i.test(keywordText)) {
    const prefix = text.slice(0, position).trim();
    const suffix = text.slice(position + keywordLength);
    // Require the whole prefix to be short before regex scans, not a tail of a long transcript.
    const shortPrefix = prefix.length <= INFORMATIONAL_CONTEXT_WINDOW;
    const polite = shortPrefix && /^пожалуйста\s*,?$/iu.test(prefix);
    const continuation = suffix.match(/^(?:\s*,\s*|\s+)(?:и|(?:(?:а|и)\s+)?(?:затем|потом))\s+/iu);
    const next = continuation && suffix.slice(continuation[0].length).toLowerCase();
    if (polite && /^\s*[.!?？]*\s*$/u.test(suffix)) return false;
    const directStop = shortPrefix &&
      (/^(?:пожалуйста,?\s+)?(?:используй|запусти|включи|активируй)(?:те)?$/iu.test(prefix) ||
        `${prefix} `.search(AUTOPILOT_ACTIVATION_BEFORE) === 0);
    if ((!prefix || polite || directStop) && (/^(?:\s*,\s*|\s+)пожалуйста\s*[.!?？]*\s*$/iu.test(suffix) ||
        /^\s*,\s*\p{Script=Cyrillic}/u.test(suffix) ||
        /^\s*(?:[—–]|-(?=\s))\s*\p{L}/u.test(suffix) ||
        (next && (next.search(OMC_RU_IMPERATIVE_PATTERN) === 0 || /^(?:объясни|расскажи)(?:те)?(?=[\s,])/u.test(next))))) return false;
  }
  const start = Math.max(0, position - INFORMATIONAL_CONTEXT_WINDOW);
  const end = Math.min(text.length, position + keywordLength + INFORMATIONAL_CONTEXT_WINDOW);
  const context = text.slice(start, end);
  // Russian informational intent counts for the mode names only; ultrathink and
  // other modifiers also appear in ordinary Russian questions.
  const lineBounds = getKeywordLine(text, position);
  const { line, masked } = lineBounds;
  const lineOffset = position - lineBounds.start;
  const checkRussianIntent = omcRuIsModeKeyword(keywordText) && line[lineOffset - 1] !== '$' &&
    !(hasDirectInvocationPrefix(line, lineOffset) && line.slice(0, lineOffset).trim());
  if (checkRussianIntent && insideWrappedQuote(text, position)) return true;
  // Russian clauses stop at newlines. Keep offsets local so each
  // mention in a pasted transcript doesn't rescan the entire prompt.
  const clause = checkRussianIntent && omcRuSpan(masked, lineOffset, lineOffset + keywordLength, OMC_RU_SENTENCE_BREAK);
  // A sequenced imperative starts a new request, unlike an embedded infinitive.
  if (clause) {
    const before = masked.slice(clause.from, lineOffset).toLowerCase();
    const start = clause.from;
    for (const join of before.matchAll(/(?:,\s*(?:(?:а|и)\s+)?(?:затем|потом)\s+|(?<!\p{L})(?:а|и)\s+(?:(?:затем|потом)\s+)?)/gu)) {
      const header = before.slice(0, join.index).split(OMC_RU_PAYLOAD_COLON, 1)[0];
      if (header.length < join.index && (hasGoverningReferenceRequest(header) ||
          /(?<!\p{L})(?:объясни|расскажи)(?:те)?(?!\p{L})/u.test(header))) break;
      const next = join.index + join[0].length;
      if (before.slice(next).search(OMC_RU_IMPERATIVE_PATTERN) === 0) clause.from = start + next;
    }
  }
  let clauseText = clause && masked.slice(clause.from, clause.to);
  if (clauseText) {
    // A mode inside a declined explanation is not the subsequent command.
    for (const match of clauseText.matchAll(OMC_RU_DECLINED_HELP)) {
      if (match.index > lineOffset - clause.from) break;
      const offset = lineOffset - clause.from - match.index;
      if (offset >= match[0].length) continue;
      // A coordinated imperative ends the refusal; a list of modes does not.
      let commandStart = -1;
      for (const join of match[0].slice(0, offset).matchAll(/(?<!\p{L})(?:и|а|но)\s+(?:(?:затем|потом|теперь)\s+)?(?=(\p{L}+))/giu)) {
        if (!OMC_RU_IMPERATIVE_PATTERN.test(join[1])) continue;
        commandStart = join.index + join[0].length;
        break;
      }
      if (commandStart < 0) return true;
      clause.from += match.index + commandStart;
      clauseText = masked.slice(clause.from, clause.to);
      break;
    }
  }
  const russianHelp = clause && omcRuHasHelpIntent(clauseText, lineOffset - clause.from);
  const hasInformationalIntent = russianHelp || INFORMATIONAL_INTENT_PATTERNS.some((pattern) => pattern.test(context));
  const keywordInsideQuotes = lineBounds.quotes.has(position);
  const hasExecutionDirective = /\b(?:fix|debug|investigate|resolve|handle|patch|address|implement|build)\b/i.test(context);
  const hasCommandSeparatorInvocation =
    hasDirectInvocationPrefix(text, position) && /^\s*[:：]/.test(text.slice(position + keywordLength));
  const hasActionableCommandSeparatorInvocation =
    hasCommandSeparatorInvocation && hasActionableCommandAfterSeparator(text, position, keywordLength);

  // A keyword occurrence inside a quoted span is usually reported/example
  // text, not a command directed at the assistant — e.g. an example sentence
  // like `"use autopilot"` inside a paragraph discussing that exact phrasing.
  // But a quoted keyword paired with a nearby execution directive OR
  // activation verb (e.g. `"ralph" fix the auth bug`, or `run "ralph" on
  // this issue`) is still a genuine request stylistically wrapped in quotes,
  // so the exemption only applies when neither is present.
  //
  // This check is scoped to text immediately OUTSIDE this keyword's own
  // quoted span (±28 chars before/after the span's bounds), not the generic
  // ±80-char context window used elsewhere in this function, and NOT the
  // quote's own interior. Three failure modes this avoids:
  // - Scoping to the wide window: an unrelated genuine command elsewhere in
  //   the same message could sit inside it and wrongly neutralize the
  //   exemption for a keyword that is purely quoted as an example.
  // - Scoping to (or including) the quote's own interior: a directive or
  //   activation word used INSIDE the quoted text itself — extremely common
  //   in narrated examples and bug reports, e.g. `"please fix autopilot"
  //   they said` or `"...told it to use autopilot..."` — would make the
  //   quote self-report as command-bearing and defeat the exemption for
  //   exactly the reported-speech case it exists to catch.
  // - Checking only execution-directive verbs (fix/debug/...) and not
  //   activation verbs (use/run/start/...): genuine commands stylistically
  //   quoting just the mode name, e.g. `run "ralph" on this issue` or
  //   `use "autopilot" on this task`, would be wrongly suppressed even
  //   though they activated before this exemption existed.
  if (keywordInsideQuotes) {
    const span = findQuotedSpanBounds(text, position);
    const quotedModeCommand = span && span.start === position - 1 &&
      hasRussianQuotedCommand(text, span.start, span.end, keywordText);
    // A clipped example loses its delimiters. Require activation outside it.
    if (span && (span.start < start || span.end > end) &&
        !quotedModeCommand && !hasActivationBeforeQuote(text, span.start)) return true;
    const hasGenuineCommandNearQuote = span
      ? /\b(?:fix|debug|investigate|resolve|handle|patch|address|implement|build|use|run|start|enable|activate|invoke|trigger|launch)\b/i.test(
          text.slice(Math.max(0, span.start - 28), span.start) +
            ' ' +
            text.slice(span.end, Math.min(text.length, span.end + 28)),
        )
      : hasExecutionDirective;
    if (!hasGenuineCommandNearQuote && !quotedModeCommand) {
      return true;
    }
  }

  // A direct leading invocation is decided by its own line: a command verb
  // right after the keyword or an actionable command after the separator
  // always runs, a help request on that line stays informational, and later
  // prose never suppresses it.
  if (keywordText && hasDirectLeadingInvocation(text, position, keywordLength)) {
    if (hasActionableCommandSeparatorInvocation || hasLeadingCommandVerb(text, position, keywordLength)) {
      return false;
    }
    // English help needs a help-query construction on the line, so task
    // objects such as "update the explanation" stay actionable; the other
    // languages keep their dedicated informational phrasing patterns. A bare
    // prefix line is judged by the first nonempty request line after it.
    const requestLine = getLeadingRequestLine(text, position, keywordLength, line);
    if (hasActionableRequestLine(requestLine)) {
      return false;
    }
    // The same line rule in Russian, for the mode names only: a Russian help
    // request («ralph: что такое ralph?», «autopilot: расскажи, как устроен») or a
    // Russian question with no imperative stays informational.
    if (checkRussianIntent) {
      // «почини тесты и объясни, что изменилось» asks for work before a report.
      const task = requestLine === line ? masked : getKeywordLine(requestLine, 0).masked;
      // A leading work command can embed a question as its subject.
      const work = (requestLine === line
        ? line.slice(lineOffset + keywordLength).replace(/^\s*[:：]?\s*/u, '')
        : requestLine.trimStart()).replace(/^пожалуйста(?:\s*,\s*|\s+)/iu, '');
      if (/^(?:ralph|auto[ -]?pilot|full auto|fullsend)$/i.test(keywordText) &&
          AUTOPILOT_COMMAND_AFTER.test(` ${work}`) && !MULTILINGUAL_HELP_REQUEST_PATTERN.test(task) &&
          !ENGLISH_HELP_REQUEST_PATTERN.test(task)) return false;
      const report = task.search(OMC_RU_REPORT_PATTERN);
      if (report > 0 && OMC_RU_IMPERATIVE_PATTERN.test(task.slice(0, report))) return false;
      // «ralph: напиши, как он работает» asks for a text about the mode itself.
      if (OMC_RU_INFORMATIONAL_PATTERN.test(task) && OMC_RU_MODE_REFERENCE.test(work.toLowerCase())) return true;
      if (/^проверь(?:те)?(?![\p{L}\p{N}_])/iu.test(work) ||
          (work.search(OMC_RU_IMPERATIVE_PATTERN) === 0 && !work.startsWith('сравни'))) return false;
      if (omcRuHasHelpIntent(task, requestLine === line ? lineOffset : -1) ||
          (omcRuIsBareQuestion(task, 0, 0) && work.search(TASK_ACTION_VERB_PATTERN) !== 0)) return true;
    }
    return INFORMATIONAL_INTENT_PATTERNS.slice(1).some((pattern) => pattern.test(requestLine)) ||
      MULTILINGUAL_HELP_REQUEST_PATTERN.test(requestLine) ||
      (INFORMATIONAL_INTENT_PATTERNS[0].test(requestLine) && STRONG_HELP_QUERY_PATTERN.test(requestLine));
  }

  if (keywordText) {
    const russianActivation = hasRussianActivationNearKeyword(text, position, keywordText);
    const hasActivationIntent = hasEnglishActivation(context, keywordText) || russianActivation;
    if (hasActionableCommandSeparatorInvocation) {
      return false;
    }

    if (isAutopilotCreationAlias(keywordText)) {
      return false;
    }
    // An explanation can mention "npm run build". Only help preceding this
    // keyword in the same clause or its immediate header overrides the shortcut.
    const prefix = clause && masked.slice(clause.from, lineOffset);
    const startsPayload = clause && (clause.from === 0 || /^\s*\d+\.\s*$/u.test(masked.slice(0, clause.from)));
    let header = '';
    if (startsPayload && russianActivation && lineBounds.start > 0) {
      const lines = text.slice(Math.max(0, lineBounds.start - OMC_RU_SPAN_LIMIT), lineBounds.start - 1).trimEnd().split('\n');
      header = lines.pop();
      // A list item inherits the header of its contiguous list.
      const listItem = /^\s*(?:\d+[.)]|[-*+•])\s+/u;
      if (listItem.test(masked)) {
        while (lines.length && listItem.test(header)) header = lines.pop().trimEnd();
      }
    }
    if (prefix && russianActivation && (hasGoverningReferenceRequest(prefix) ||
        (/[:：]$/u.test(header) && hasGoverningReferenceRequest(header)))) {
      return true;
    }
    // The diagnostic topic may precede or follow the instrumental mode.
    if (russianHelp && /^\s*(?:пожалуйста[, ]+)?проверь(?:те)?(?:,?\s+как\s+работает\s+[^,:]+,?)?\s+с\s+помощью\s+$/iu.test(prefix)) return false;
    if (russianHelp && omcRuHasHelpIntent(prefix)) {
      return true;
    }
    // A diagnostic topic or result report describes work done with the mode.
    if (russianHelp && /(?:^|\s)с\s+помощью\s+$/iu.test(prefix) &&
        prefix.trimStart().toLowerCase().search(OMC_RU_IMPERATIVE_PATTERN) === 0 &&
        masked.slice(lineOffset + keywordLength, clause.to).toLowerCase().search(OMC_RU_REPORT_PATTERN) === 0) return false;
    // A trailing Russian report request doesn't turn English work into help.
    if (russianHelp && (hasActivationIntent || englishAutopilot)) {
      // The Russian question can be the object of an English task.
      const after = masked.slice(lineOffset + keywordLength, clause.to);
      const separable = englishAutopilot && AUTOPILOT_TURN_BEFORE.test(prefix) && AUTOPILOT_ON_AFTER.test(after);
      const task = (separable ? after.replace(AUTOPILOT_ON_AFTER, '') : after).match(/^\s*to(\s+.*)$/iu)?.[1];
      if (task && AUTOPILOT_COMMAND_AFTER.test(task) &&
          (AUTOPILOT_REQUEST_START.test(prefix) || prefix.trimStart().search(AUTOPILOT_ACTIVATION_BEFORE) === 0) &&
          !ENGLISH_HELP_REQUEST_PATTERN.test(prefix) &&
          (separable || hasEnglishActivation(masked.slice(clause.from, lineOffset + keywordLength), keywordText))) return false;
      const report = masked.slice(lineOffset + keywordLength, clause.to).search(OMC_RU_REPORT_PATTERN);
      if (report >= 0) {
        const task = masked.slice(clause.from, lineOffset + keywordLength + report);
        if (hasEnglishActivation(task, keywordText) && hasActionableRequestLine(task)) return false;
      }
    }
    // Russian modal infinitives also occur in questions. Bare-question
    // detection already exempts Russian imperatives and polite requests.
    const questionContext = masked.slice(Math.max(0, start - lineBounds.start), end - lineBounds.start);
    const politeWork = checkRussianIntent && !russianHelp && /\b(?:with|using)\s+$/iu.test(prefix) &&
      AUTOPILOT_REQUEST_START.test(prefix) &&
      AUTOPILOT_COMMAND_AFTER.test(prefix.replace(AUTOPILOT_REQUEST_START, ''));
    if (checkRussianIntent && !politeWork && (russianHelp || !(englishAutopilot || hasEnglishActivation(context, keywordText)) ||
        INFORMATIONAL_INTENT_PATTERNS.some(pattern => pattern.test(questionContext))) &&
        omcRuIsBareQuestion(masked, lineOffset, keywordLength, text.slice(lineBounds.end, lineBounds.end + OMC_RU_SPAN_LIMIT)) &&
        !hasConversationalInvocationNearKeyword(text, position, keywordLength, keywordText)) {
      return true;
    }
    if (hasActivationIntent && hasExecutionDirective) {
      return false;
    }
    // Include this clause's terminal question mark, not a neighboring question.
    const helpContext = russianHelp
      ? masked.slice(clause.from, omcRuTerminal(masked, clause.to) + 1)
      : context;
    if (hasInformationalIntent && STRONG_HELP_QUERY_PATTERN.test(helpContext)) {
      return true;
    }
    if (hasActivationIntent) {
      return false;
    }
    if (hasConversationalInvocationNearKeyword(text, position, keywordLength, keywordText)) {
      return false;
    }
    if (isRalphUltraworkMetaOrBanterContext(context, keywordText)) {
      return true;
    }
    if (hasDiagnosticIntentNearKeyword(context, keywordText)) {
      return true;
    }
  }

  if (/^\s*>\s/.test(line) || /^\s*\|(?:[^|\n]*\|){2,}\s*$/.test(line)) {
    return true;
  }

  if (keywordInsideQuotes && hasUnquotedQuestion(text)) return true;

  if (looksLikeReferenceContent(text)) {
    return true;
  }

  return hasInformationalIntent;
}

// A keyword in a question asks about the mode; it does not start it. The question is the keyword's clause ending in "?"
// or a sentence that opens with "should I", "how do I" or "do I". "can/could/would/will you ..." is a request, as in the
// autopilot grammar, and an explicit slash or "force:" prefix still counts.
const KEYWORD_QUESTION_START = /^\s*["'(*_`]*(?:should\s+i|how\s+do\s+i|do\s+i)\b/i;
// The text before the keyword in its sentence is only an imperative opener: a list marker, quotes, and "use", "run" or "start".
const IMPERATIVE_KEYWORD_HEAD = /^\s*(?:[-*+>#]+\s+)?["'(*_`]*(?:(?:use|run|start)\s+)?$/i;
// "can you run ..." before the keyword in the same sentence, e.g. "but can you run ralph now ...".
const KEYWORD_REQUEST_BEFORE = /\b(?:can|could|would|will)\s+you\s+(?:\S+\s+){0,3}$/i;
// A question sentence opens with a question word or an auxiliary: "what is ...", "is ...", "does ...", "can ...".
const KEYWORD_QUESTION_FORM = /^\s*(?:[-*+>#]+\s+)?["'(*_`]*(?:what|how|why|when|where|which|who|is|are|was|were|do|does|did|can|could|would|will|should|shall|may|might|must|has|have|had)\b/i;
// An emergency stop that opens its line is never disabled by a question about it. Mid-sentence it is an ordinary keyword:
// "what does cancelomc do?" asks about it.
const EMERGENCY_STOP_KEYWORD_PATTERN = /^(?:cancelomc|stopomc)$/i;
function isLeadingEmergencyStop(text, position, keywordLength) {
  const { start } = getLineBounds(text, position);
  return EMERGENCY_STOP_KEYWORD_PATTERN.test(text.slice(position, position + keywordLength)) &&
    /^\s*(?:[-*+>#]+\s+)?["'(*_`]*$/.test(text.slice(start, position));
}
// Opt-in: only OMC_KEYWORD_QUESTION_GATE=1 turns the question gate on. Otherwise a keyword in a question starts its mode as on dev.
function isQuestionAboutKeyword(text, position, keywordLength) {
  if (process.env.OMC_KEYWORD_QUESTION_GATE !== '1') return false;
  if (isLeadingEmergencyStop(text, position, keywordLength)) return false;
  const { start, end } = getLineBounds(text, position);
  const head = text.slice(start, position);
  if (/(?:^|[\s"'(])[\/$!](?:oh-my-claudecode:|omc:)?$/i.test(head) || /\bforce:\s*$/i.test(head)) return false;
  const sentenceHead = head.replace(/^.*[.!?]\s*/, '');
  if (KEYWORD_REQUEST_BEFORE.test(sentenceHead)) return false;
  // A '?' later on the line asks about the keyword. A comma or semicolon before it keeps the keyword a request, unless the
  // sentence before the keyword is a question: "does ralph fix the bug, or is that too big?" is a question, while
  // "ralph fix the bug, ok?" is a request. A command verb right after an imperative keyword is a request without a comma:
  // "ralph fix the bug ok?"; "does ralph handle merge conflicts?" is a question.
  const rest = text.slice(position + keywordLength, end);
  const commandVerbRequest = hasLeadingCommandVerb(text, position, keywordLength) && IMPERATIVE_KEYWORD_HEAD.test(sentenceHead);
  const questionBeforeComma = /^[^.!?,;]*\?/.test(rest);
  const questionWithComma = KEYWORD_QUESTION_FORM.test(sentenceHead) && /^[^.!?]*\?/.test(rest);
  const endsWithQuestion = (questionBeforeComma || questionWithComma) && !commandVerbRequest;
  return endsWithQuestion || KEYWORD_QUESTION_START.test(sentenceHead);
}

function hasActionableKeyword(text, pattern) {
  // Strip system-generated echo blocks (persistent-mode/keyword-detector
  // outputs, Stop-hook wrappers) BEFORE searching for keywords. Otherwise
  // pasting a previous "[RALPH LOOP - ITERATION N] ..." block into a prompt
  // would re-activate ralph mode and the echo itself would be saved as
  // state.prompt, which persistent-mode.mjs then blasts back on every
  // iteration — a self-reinforcing loop that is hard to cancel.
  const searchText = looksLikeSystemEcho(text)
    ? stripSystemEchoes(text)
    : text;

  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);

  for (const match of searchText.matchAll(globalPattern)) {
    if (match.index === undefined) {
      continue;
    }

    // With the question gate on, a line-opening emergency stop is not dropped as informational context ("stopomc it keeps looping, why is it still running?").
    if (!(process.env.OMC_KEYWORD_QUESTION_GATE === '1' && isLeadingEmergencyStop(searchText, match.index, match[0].length)) &&
        isInformationalKeywordContext(searchText, match.index, match[0].length, match[0])) {
      continue;
    }

    if (isQuestionAboutKeyword(searchText, match.index, match[0].length)) {
      continue;
    }

    return true;
  }

  return false;
}

function hasExplicitWorkflowInvocationContext(text, position, keywordLength, keywordText) {
  const prefix = text.slice(0, position);
  if (/^\s*(?:[$/!]\s*|force:\s*|oh-my-(?:claudecode|codex):\s*)$/i.test(prefix)) {
    return true;
  }

  const start = Math.max(0, position - INFORMATIONAL_CONTEXT_WINDOW);
  const end = Math.min(text.length, position + keywordLength + INFORMATIONAL_CONTEXT_WINDOW);
  const context = text.slice(start, end);
  return hasEnglishActivation(context, keywordText) || hasRussianActivationNearKeyword(text, position, keywordText);
}

function hasExplicitActionableKeyword(text, pattern) {
  const searchText = looksLikeSystemEcho(text)
    ? stripSystemEchoes(text)
    : text;

  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);

  for (const match of searchText.matchAll(globalPattern)) {
    if (match.index === undefined) {
      continue;
    }

    if (isInformationalKeywordContext(searchText, match.index, match[0].length, match[0])) {
      continue;
    }

    if (isQuestionAboutKeyword(searchText, match.index, match[0].length)) {
      continue;
    }

    if (!hasExplicitWorkflowInvocationContext(searchText, match.index, match[0].length, match[0])) {
      continue;
    }

    return true;
  }

  return false;
}

function hasActionableRalphKeyword(text, pattern) {
  const searchText = looksLikeSystemEcho(text)
    ? stripSystemEchoes(text)
    : text;

  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);

  for (const match of searchText.matchAll(globalPattern)) {
    if (match.index === undefined) {
      continue;
    }

    // JS \b sees a boundary between Cyrillic and ASCII. Don't rescan the
    // entire prompt for each embedded fragment of one Russian word.
    if (match[0] === 'ralph' && /[а-яё]/iu.test(searchText[match.index - 1]) &&
      /[а-яё]/iu.test(searchText[match.index + match[0].length])) continue;

    if (isInformationalKeywordContext(searchText, match.index, match[0].length, match[0])) {
      continue;
    }

    if (isQuestionAboutKeyword(searchText, match.index, match[0].length)) {
      continue;
    }

    if (!hasExplicitRalphInvocationContext(searchText, match.index, match[0].length, match[0])) {
      continue;
    }

    return true;
  }

  return false;
}

// The Latin autopilot aliases (autopilot, auto pilot, auto-pilot, full auto, fullsend) start the mode only as an
// explicit command, like ralph and ralplan. Without this, a foreign sentence pasted into a prompt
// ("Add tests (autopilot at cap; ...)") armed the mode, because the generic hasActionableKeyword treats every
// mention outside quotes and help questions as a command. The grammar is deliberately small. A sentence is a
// command when all of these hold:
//  1. It is not a question: it does not end in "?" and does not start with a question or auxiliary word
//     (did, does, is, can, what, how, ...), except the request "can/could/would/will you ...".
//  2. It is not negated (don't, can't, never, without, ...) and not a reference label line ("Docs: ...").
//  3. The alias is the first word of the command, followed by a command verb from a closed list (also re-run,
//     double-check), by ":" plus such a verb, or by nothing; at the very start of the prompt any continuation that is
//     not a status line counts. Or an activation phrase stands directly before it: use, run, start, ...
//     (also after please, let's, I want) with an optional the/a/my/our/your, or turn/switch autopilot on.
// "full auto" and "fullsend" are ordinary hardware phrases: only an activation phrase, a line-leading command verb
// or ":" plus a verb count. A line with a non-ASCII letter is not English and keeps the generic check.
//  4. Anything else that passes rules 1 and 2 and is not a status line keeps the generic activation-verb check (an
//     activation verb elsewhere in the clause: "Run in autopilot mode", "fix issue with autopilot in parser module").
// Phrasings beyond this grammar (an open verb list, other languages) are out of scope.
const AUTOPILOT_COMMAND_VERBS = 'fix|debug|investigate|resolve|handle|patch|address|implement|build|create|make|run|start|enable|activate|invoke|trigger|launch|plan|add|write|refactor|update|remove|migrate|finish|continue|do|go|test|review|check|verify|audit|analy[sz]e|inspect|deploy|install|configure|document|explain|find|search|generate|convert|ship|release|merge|prepare|design|draft|upgrade|rename|clean|optimi[sz]e|rewrite|summari[sz]e|compare|bring|ping|seed';
const AUTOPILOT_HYPHENATED_VERB = '(?:re-(?:run|test|check|build|deploy|install|implement|review|verify|try|apply|start|launch|write|format|generate|create)|double-check|cross-check|un-install)';
const AUTOPILOT_COMMAND_WORD = `(?:(?:${AUTOPILOT_COMMAND_VERBS})|${AUTOPILOT_HYPHENATED_VERB})`;
const AUTOPILOT_STATUS_CONTINUATION = '\\s+(?:fails|was|were|is|are|has|had|looks|takes|keeps|hangs|hung|timed\\s+out|succeeds|passes|completes|finishes|works)(?![\\p{L}\\d])|\\s+(?:failed|crashed|errored|ok|okay|done|green|succeeded|passed|completed|finished|worked)(?![\\p{L}\\d])(?=[ \\t]*(?:[.,;:!?)]|\\r?\\n|$)|[ \\t]+(?:on|at|in|with|after|during|for|because|again|twice|and|but|so|before|when|while|since|until|due|once|yesterday|today|overnight|too|earlier|already)(?![\\p{L}\\d]))|\\s+(?:step|phase|exit|status|log|suite|mode|output|report|results?|summary)\\s+(?:\\d+|is|are|was|were|has|had|failed|fails|passed|passes|succeeded|looks|takes|keeps|crashed|errored|ok|okay|red|green)(?![\\p{L}\\d])';
const AUTOPILOT_NOT_A_COMMAND_AFTER = `(?!${AUTOPILOT_STATUS_CONTINUATION})`;
// Words that open a status line after a colon, not a command: articles, pronouns, auxiliaries, prepositions,
// conjunctions, adverbs and status words.
const AUTOPILOT_NON_COMMAND_WORDS = 'a|an|the|this|that|these|those|my|our|your|his|her|its|their|i|we|you|he|she|it|they|me|us|them|is|are|was|were|be|been|am|has|have|had|do|does|did|will|would|can|could|should|may|might|must|shall|not|no|nor|and|or|but|so|if|then|than|as|at|in|on|of|to|for|from|with|by|about|into|onto|over|under|after|before|during|until|while|when|where|which|who|whom|what|why|how|also|just|only|still|already|always|never|now|currently|ready|idle|off|none|nothing|active|inactive|enabled|disabled|available|unavailable|busy|pending|offline|online|yes|here|there|too|very|really|actually|maybe|perhaps|however|hung|hangs|stuck|ran|went|got|took|broke|broken|froze|frozen|became|seems|seemed|remains|lost|left|hit|began|saw|said|gave|found|kept|knew|thought|told|wrote|made|built|sent|spent|stood|held|fell|drew|drove|chose|came|won|threw|grew|met|paid|rose|sold|taught|understood|wore|sat|slept|spoke|swept|sank';
// A plain alias that opens the prompt counts as a command unless it reads as a status line:
// a command verb followed by a result ("autopilot run failed"), or a colon plus a status word or gerund.
const AUTOPILOT_LEADING_STATUS = new RegExp(`^(?:[ \\t]*[:\\uFF1A][ \\t]*(?:(?:${AUTOPILOT_NON_COMMAND_WORDS})|(?!(?:bring|ping|seed|feed|embed|proceed|succeed|speed|need|shred|string|swing|sing|ring|fling|sling|sting|wring|spring|cling)(?![\\p{L}\\d]))\\p{L}*(?:ing|ed))(?![\\p{L}\\d])|[ \\t]+(?:${AUTOPILOT_COMMAND_VERBS})(?![\\p{L}\\d])(?:${AUTOPILOT_STATUS_CONTINUATION}))`, 'iu');
const AUTOPILOT_COMMAND_AFTER = new RegExp(`^(?:[ \\t]*[,;!\\u2014\\u2013][ \\t]*|[ \\t]+-[ \\t]+|[ \\t]+)${AUTOPILOT_COMMAND_WORD}(?![\\p{L}\\d])${AUTOPILOT_NOT_A_COMMAND_AFTER}`, 'iu');
const AUTOPILOT_COLON_VERB = new RegExp(`^[ \\t]*[:\\uFF1A][ \\t]*${AUTOPILOT_COMMAND_WORD}(?![\\p{L}\\d])${AUTOPILOT_NOT_A_COMMAND_AFTER}`, 'iu');
const AUTOPILOT_ALONE_ON_LINE = /^[ \t]*[.!]?[ \t]*(?:\r?\n|$)/;
const AUTOPILOT_NEGATION_BEFORE = /(?<![\p{L}\d])(?:(?:don|doesn|didn|shouldn|couldn|wouldn|can|won|mustn|isn|aren|shan|needn)['’]?t|cannot|do\s+not|never|not|without)\s+(?!(?:just|only|simply|merely|also|solely|stop|quit|forget|fail|hesitat\w*|delay\w*|wait\w*|paus\w*|ask\w*)(?![\p{L}\d]))(?:(?!(?:so|but|and|then|instead|because|now|mind)(?![\p{L}]))[\p{L}'’]+\s+){0,4}$/iu;
// Quotes, emphasis marks and brackets right before the alias do not change what a negation governs.
const AUTOPILOT_OPENING_DELIMITERS_AT_END = /["'“”‘’`*_([{<]+$/;
// A sentence that starts with a question or auxiliary word asks; "can/could/would/will you ..." is a request.
// Imperative "do use" / "do run" / "do start" (only activation verbs, not commands like test/fix) is not a question.
const AUTOPILOT_QUESTION_START = /^[ \t]*(?:[-*+>#]+[ \t]+|\d+[.)][ \t]+|\[[ xX]\][ \t]+|["'“‘([*_`])*(?!(?:can|could|would|will)\s+you(?![\p{L}\d]))(?!do\s+not(?![\p{L}\d]))(?!do\s+(?:use|run|start|enable|activate|invoke|trigger|launch|engage|initiate|begin|kick\s+off|fire\s+up|spin\s+up|turn\s+on|switch\s+to|go(?:\s+with|\s+for)?|set)\s)(?:did|does|do|is|are|was|were|has|have|had|can|could|should|would|will|may|might|must|shall|what|why|how|when|where|who|which)(?![\p{L}\d])/iu;
// The polite request "can/could/would/will you ..." keeps its question mark without being a question.
const AUTOPILOT_REQUEST_START = /^[ \t]*(?:[-*+>#]+[ \t]+|\d+[.)][ \t]+|\[[ xX]\][ \t]+|["'“‘([*_`])*(?:please[ ,]+)?(?:can|could|would|will)\s+you(?![\p{L}\d])/iu;
const AUTOPILOT_SENTENCE_END = /(?<=\S)[.!?][)\]}"'*_\u201D\u2019]*(?=\s|$)/g;
// Markdown emphasis and heading marks around a label ("**Docs:**") do not hide it.
const AUTOPILOT_MARKDOWN_MARKS = /[*_`#>]+/g;
const AUTOPILOT_LIST_PREFIX = /^[\s\-+]*(?:\d+[.)]\s+)?/;
const AUTOPILOT_REFERENCE_LABEL_LINE = /^[ \t]*(?:docs?|documentation|summary|status|logs?|release\s+notes|changelog|readme|examples?|output|result|results|description|title|commit|trigger|triggers|keywords?)[ \t]*:/i;
// A heading line that is only the label ("## Documentation") also marks what follows as reference text.
const AUTOPILOT_REFERENCE_HEADING = /^[ \t]*(?:docs?|documentation|summary|status|logs?|release\s+notes|changelog|readme|examples?|output|result|results|description|title|commit|trigger|triggers|keywords?)[ \t]*(?::[ \t]*)?$/i;
const AUTOPILOT_NOUN_USE_BEFORE = /(?<![\p{L}\d])(?:the|a|an|this|that|these|those|last|previous|our|my|its|your|their)\s+$/iu;
const AUTOPILOT_COMMIT_LINE_BEFORE = /(?<![\p{L}\d])[0-9a-f]{7,40}\s+$/iu;
// A creation requirement may open with a conditional or pseudo-cleft introduction ("When you are ready, build ...",
// "What I need is for you to build ..."). That introduction is declarative, so the question-word test skips it,
// including behind a Markdown list marker ("- When you are ready, build ...") or an opening quote, bracket or emphasis mark
// ("Implement this: \"When ready build me ...\"").
const AUTOPILOT_CREATION_INTRO = /^[ \t]*(?:[-*+>#]+[ \t]+|\d+[.)][ \t]+)?["'“‘([*_`]*(?:(?:when|whenever|once|as\s+soon\s+as|where\s+(?:possible|applicable))\b|what\s+(?:i|we|you)\s+(?:really\s+|most\s+)?(?:need|want|would\s+like|'?d\s+like)\s+is\b)\s*/iu;
// A line with any non-ASCII letter (Hangul, kana, Han, Thai, Cyrillic, Arabic, Polish diacritics, ...) is not
// English prose, so the English command grammar cannot judge it and the generic check applies.
const AUTOPILOT_NON_ENGLISH_LINE = /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Thai}]|(?![A-Za-z])\p{L}/u;
// Imperative "use / start" in the common ASCII-only languages (Spanish, French, German, Italian, Portuguese).
const AUTOPILOT_FOREIGN_VERB_BEFORE = /(?<![\p{L}\d])(?:usa|usar|utiliza|utilizar|activa|activar|ejecuta|ejecutar|inicia|iniciar|lanza|utilise|utiliser|active|lance|lancer|nutze|nutzen|benutze|verwende|starte|aktiviere|attiva|avvia|ative|inicie|execute)\s+(?:(?:el|la|le|il|der|die|das)\s+)?$/iu;
// The activation phrase directly before the alias: an activation verb, or please / let's / I want, optionally
// followed by a verb, then an optional the/a/my/our/your. Allow commas after please ("please, use").
const AUTOPILOT_ACTIVATION_BEFORE = /(?<![\p{L}\d])(?:(?:please|let['']?s|i\s+(?:want|need|would\s+like)(?:\s+to)?)[\s,]+(?:(?:use|run|start|enable|activate|invoke|trigger|launch|engage|initiate|begin|kick\s+off|fire\s+up|spin\s+up|turn\s+on|switch\s+to|go(?:\s+with|\s+for)?|set)\s+)?|(?:use|run|start|enable|activate|invoke|trigger|launch|engage|initiate|begin|kick\s+off|fire\s+up|spin\s+up|turn\s+on|switch\s+to|go(?:\s+with|\s+for)?|set)\s+)(?:(?:the|a|my|our|your)\s+)?$/iu;
// A polite Russian request ("можешь запустить autopilot ...?") is an affirmative request, not a question.
const OMC_RU_POLITE_ACTIVATION_BEFORE = /(?<![\p{L}\p{N}_])(?:(?<!(?<![\p{L}\p{N}_])не[ \t]+)(?:можешь|можете|сможешь|сможете)|мог(?:ла|ли)?[ \t]+бы|прошу)[ \t]+(?:запустить|запускать|включить|включать|врубить|активировать|подключить|использовать)[ \t]+(?:пожалуйста[ \t]+)?(?:режим[ \t]+)?$/iu;
// A question clause («Почему ты … можешь …?», «Зачем …») is a question, not a polite request.
const OMC_RU_QUESTION_CLAUSE_BEFORE = /(?<![\p{L}\p{N}_])(?:почему|зачем)(?![\p{L}\p{N}_])[^.!?;\n]*$/iu;
// "do not stop using autopilot" asks to keep it running, so the negation does not cancel it.
const AUTOPILOT_KEEP_USING_BEFORE = /(?<![\p{L}\d])(?:don['’]?t|do\s+not|never)\s+(?:ever\s+)?(?:stop|quit)\s+using\s+$/iu;
// The separable form "turn autopilot on" / "switch autopilot on": "turn" or "switch" before the alias and "on" right after it.
const AUTOPILOT_TURN_BEFORE = /(?<![\p{L}\d])(?:turn|switch)\s+(?:the\s+|a\s+|my\s+|our\s+|your\s+)?$/iu;
const AUTOPILOT_ON_AFTER = /^[ \t]+on(?![\p{L}\d])/iu;
const AUTOPILOT_NAMESPACE_PREFIX = /^\s*\/?(?:oh-my-(?:claudecode|codex)|omc):\s*$/i;
// Thematic break: a line with only dashes, underscores, or asterisks (with optional spaces).
const AUTOPILOT_THEMATIC_BREAK = /^[ \t]*(?:(?:[-_*])[ \t]*){3,}$/;
const AUTOPILOT_MAX_MATCHES = 1000;
// The costly informational check sees this many characters on each side of a mention, so its cost does not grow
// with the prompt length.
const AUTOPILOT_CONTEXT_WINDOW = 2000;

function hasEnglishAutopilotActivation(before, after) {
  return AUTOPILOT_ACTIVATION_BEFORE.test(before) || AUTOPILOT_KEEP_USING_BEFORE.test(before) ||
    (AUTOPILOT_TURN_BEFORE.test(before) && AUTOPILOT_ON_AFTER.test(after));
}

function hasExplicitAutopilotInvocationContext(text, position, keywordLength, keywordText) {
  if (AUTOPILOT_NAMESPACE_PREFIX.test(text.slice(getLineBounds(text, position).start, position))) return true;
  // $, !, / and force: are explicit invocation syntax.
  const leadingPrefix = hasDirectInvocationPrefix(text, position);
  if (leadingPrefix && /[$/!:]/.test(text.slice(0, position))) return true;
  const { start: lineStart, end: lineEnd } = getLineBounds(text, position);
  // $, ! and slash directly before the alias on its line, and force: opening the line, are explicit invocation syntax, also on a later line.
  if (/^(?:[ \t]*[$/!]|force:[ \t]*)$/i.test(text.slice(lineStart, position))) return true;
  const headStart = Math.max(lineStart, position - 80);
  const tail = text.slice(headStart, position);
  const afterKeyword = text.slice(position + keywordLength, position + keywordLength + 60);
  const lineHead = text.slice(lineStart, Math.min(position, lineStart + 80));
  // A question never starts the mode: it starts with a question word, or the sentence ends in "?".
  const sentenceHead = /(?:^|[.!?;]\s+)([^.!?;]*)$/.exec(text.slice(Math.max(lineStart, position - 200), position));
  // The clause after a label or an introductory phrase ("Question: Must I ...", "Out of curiosity, should I ...") is what gets classified.
  const creation = isAutopilotCreationAlias(keywordText);
  const rawHead = sentenceHead ? sentenceHead[1] : tail;
  const questionHead = creation ? rawHead.replace(AUTOPILOT_CREATION_INTRO, '') : rawHead;
  const clauseHead = questionHead.replace(/^.*[,:\u2014\u2013]\s*/, '');
  // The intro can also follow a colon or an opening quote, so the clause after the colon is checked without it.
  const questionClause = creation ? clauseHead.replace(AUTOPILOT_CREATION_INTRO, '') : clauseHead;
  const imperativeDo = creation && /^(?:build|make|create)\b/i.test(keywordText)
    && /^\s*do\s+(?:me\s+a\s+favou?r\s+and\s+)?$/i.test(clauseHead);
  if (!imperativeDo && (AUTOPILOT_QUESTION_START.test(questionHead) || AUTOPILOT_QUESTION_START.test(questionClause))) return false;
  // Mask quoted requirements without shifting offsets or hiding a later, unquoted question.
  // A colon ends the creation phrase's clause: a question after it ("Build me a CLI: should it list files?") asks about the requirement, not the request.
  const requirement = text.slice(position + keywordLength, lineEnd);
  const colonBreak = requirement.replace(QUOTED_SPAN_PATTERN, span => 'x'.repeat(span.length)).search(/:(?=\s|$)/);
  const creationClause = colonBreak === -1 ? requirement : requirement.slice(0, colonBreak);
  const sentenceSource = creation
    ? text.slice(0, lineStart) + (text.slice(lineStart, position + keywordLength) + creationClause).replace(QUOTED_SPAN_PATTERN, span => 'x'.repeat(span.length))
    : text;
  AUTOPILOT_SENTENCE_END.lastIndex = position + keywordLength;
  const sentenceEnd = AUTOPILOT_SENTENCE_END.exec(sentenceSource);
  // "?" inside a quotation or parenthesis that the sentence continues after ("... from "Ready?" to "Go.") is not terminal.
  // A bare "?" followed by a lowercase word ("rename Ready? to Go.") is a literal, not the end of a question.
  const afterEnd = sentenceEnd === null ? '' : text.slice(sentenceEnd.index + sentenceEnd[0].length, lineEnd);
  const nestedQuestion = sentenceEnd !== null
    && ((sentenceEnd[0].length > 1 && !/^[ \t]*$/.test(afterEnd)) || /^[ \t]+\p{Ll}/u.test(afterEnd));
  if (sentenceEnd && sentenceEnd.index < lineEnd && sentenceEnd[0][0] === '?' && !nestedQuestion && !AUTOPILOT_REQUEST_START.test(clauseHead) && !AUTOPILOT_ACTIVATION_BEFORE.test(tail) &&
      (!OMC_RU_POLITE_ACTIVATION_BEFORE.test(tail) || OMC_RU_QUESTION_CLAUSE_BEFORE.test(tail))) {
    // A separate question can follow a command, but «Вопрос: …; или …?» is one question.
    const { masked, start } = getKeywordLine(text, position);
    const offset = position - start;
    const clause = omcRuSpan(masked, offset, offset + keywordLength, OMC_RU_SENTENCE_BREAK);
    if (masked[clause.to] !== ';' || clause.to + start >= sentenceEnd.index ||
        /(?<!\p{L})вопрос\s*:/iu.test(masked.slice(clause.from, offset)) ||
        /^\s*(?:или|либо)(?!\p{L})/iu.test(masked.slice(clause.to + 1, sentenceEnd.index - start)) ||
        !hasRussianActivation(masked.slice(clause.from, clause.to), keywordText, offset - clause.from)) return false;
  }
  // Check for negation first, before the polite-request exemption:
  // "Do not use autopilot (could you check the logs)" should not activate despite the polite request in parentheses.
  if (AUTOPILOT_NEGATION_BEFORE.test(tail) || AUTOPILOT_NEGATION_BEFORE.test(tail.replace(AUTOPILOT_OPENING_DELIMITERS_AT_END, ''))) return false;
  // Check for reference labels before the polite-request exemption.
  if (AUTOPILOT_REFERENCE_LABEL_LINE.test(lineHead.replace(AUTOPILOT_MARKDOWN_MARKS, '').replace(AUTOPILOT_LIST_PREFIX, '').replace(/\s+$/, ''))) return false;
  // Check for status verb + status result followed by parentheses containing reason/question keywords
  // This handles cases like "The autopilot run failed (could you check the logs)" which should not activate.
  // But allows "autopilot run failed (unit) tests" where (unit) is just a descriptor.
  if (/^[ \t]+(?:run|test|build|deploy|check)[ \t]+(?:failed|passed|succeeded|completed|crashed|errored|hung)(?![\p{L}\d])[ \t]*\([^)]*(?:could|would|check|why|what|logs|error|reason|because)\s*\)/iu.test(afterKeyword)) return false;
  // Check for a parenthesized question at the end of the sentence: "One question (should I use ...)"
  // But only reject if the keyword is INSIDE that parenthesized clause AND it's a true question.
  // "autopilot fix the parser (why it fails)" activates because the keyword is outside the parens.
  // "Please do the following (use autopilot to replace ? with ! in the template)" activates because
  // the parenthesized clause is not a true question (? is an example character, not sentence-final).
  const sentenceText = text.slice(lineStart, lineEnd).trimEnd();
  if (sentenceText.endsWith(')')) {
    const parenStart = sentenceText.lastIndexOf('(');
    if (parenStart >= 0) {
      const parenContent = sentenceText.slice(parenStart + 1, -1);
      // Calculate if the keyword is inside the parenthesized clause.
      // position is in the full text, lineStart is where the line begins.
      // parenStart is the index within sentenceText (which starts at lineStart).
      const keywordStartInSentence = position - lineStart;
      const keywordEndInSentence = keywordStartInSentence + keywordLength;
      const keywordInsideParens = keywordStartInSentence > parenStart && keywordEndInSentence < sentenceText.length - 1;
      
      if (keywordInsideParens) {
        // Preserve polite-request exemptions: AUTOPILOT_REQUEST_START already exempts "can/could/would/will you"
        if (AUTOPILOT_REQUEST_START.test('(' + parenContent)) return true; // Polite request activates
        // A true question is one that ends with '?' immediately before ')' OR starts with question/auxiliary word.
        // Note: AUTOPILOT_QUESTION_START already excludes "do use/check/fix..." which are imperatives.
        const endsWithQuestion = /\?[ \t]*$/.test(parenContent);
        const parenHead = creation ? parenContent.replace(AUTOPILOT_CREATION_INTRO, '') : parenContent;
        const startsWithQuestion = AUTOPILOT_QUESTION_START.test('(' + parenHead);
        if (endsWithQuestion || startsWithQuestion) {
          return false; // Reject: keyword is in a true question
        }
      }
    }
  }
  if (AUTOPILOT_NON_ENGLISH_LINE.test(text.slice(lineStart, Math.min(lineEnd, lineStart + 400)))) return true;
  const isHardwareAlias = /^(?:full\s*auto|fullsend)$/i.test((keywordText || '').trim());
  if (leadingPrefix) {
    // A plain alias that opens the prompt counts unless it reads as a status line ("autopilot run failed").
    if (isHardwareAlias) {
      return AUTOPILOT_ALONE_ON_LINE.test(afterKeyword)
        || AUTOPILOT_COLON_VERB.test(afterKeyword)
        || AUTOPILOT_COMMAND_AFTER.test(afterKeyword)
        || /^[ \t]+(?:this|these|that|it|my|our|everything)(?![\p{L}\d])/iu.test(afterKeyword);
    }
    return creation || !AUTOPILOT_LEADING_STATUS.test(afterKeyword);
  }
  if (hasEnglishAutopilotActivation(tail, afterKeyword)) return true;
  const atLineStart = /^[ \t]*(?:[$/!][ \t]*)?$/.test(lineHead);
  if (atLineStart && (/[$/!]/.test(lineHead) || AUTOPILOT_ALONE_ON_LINE.test(afterKeyword))) return true;
  if (AUTOPILOT_FOREIGN_VERB_BEFORE.test(tail)) return true;
  if (AUTOPILOT_COLON_VERB.test(afterKeyword)) return true;
  if (isHardwareAlias) {
    return (atLineStart && AUTOPILOT_COMMAND_AFTER.test(afterKeyword))
      || hasConversationalInvocationNearKeyword(text, position, keywordLength, keywordText);
  }
  if (AUTOPILOT_NOUN_USE_BEFORE.test(tail) || (!creation && AUTOPILOT_COMMIT_LINE_BEFORE.test(tail))) return false;
  // Creation requirements aren't mode status. Let isInformationalKeywordContext distinguish quoted tasks from examples.
  if (creation) return true;
  if (AUTOPILOT_LEADING_STATUS.test(afterKeyword)) return false;
  if (AUTOPILOT_COMMAND_AFTER.test(afterKeyword)) return true;
  if (hasConversationalInvocationNearKeyword(text, position, keywordLength, keywordText)) return true;
  const activationStart = Math.max(lineStart, position - INFORMATIONAL_CONTEXT_WINDOW);
  return hasEnglishActivation(text.slice(activationStart, Math.min(lineEnd, position + keywordLength + INFORMATIONAL_CONTEXT_WINDOW)), keywordText) ||
    hasRussianActivationNearKeyword(text, position, keywordText);
}

function hasActionableAutopilotKeyword(text, pattern) {
  const searchText = looksLikeSystemEcho(text)
    ? stripSystemEchoes(text)
    : text;
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  let scanned = 0;
  for (const match of searchText.matchAll(globalPattern)) {
    if (match.index === undefined) continue;
    if (++scanned > AUTOPILOT_MAX_MATCHES) break;
    if (!hasExplicitAutopilotInvocationContext(searchText, match.index, match[0].length, match[0])) continue;
    // A namespaced or $ / ! / slash-prefixed command is unambiguous, whatever surrounds it.
    const linePrefix = searchText.slice(getLineBounds(searchText, match.index).start, match.index);
    if (AUTOPILOT_NAMESPACE_PREFIX.test(linePrefix) || /^[ \t]*[$/!]$/.test(linePrefix)) return true;
    if (insideWrappedQuote(searchText, match.index)) continue;
    // A force: opening the line is an invocation too, but not inside a wrapped quote (checked above).
    if (/^force:[ \t]*$/i.test(linePrefix)) return true;
    // A command that opens its line with a command verb is judged on its own line, so a help question on an
    // earlier line does not veto it; every other mention is judged on a bounded window around it.
    const { start: lineStart, end: lineEnd } = getLineBounds(searchText, match.index);
    let previousLine = '';
    for (let end = lineStart - 1; end > 0 && (!previousLine.trim() || AUTOPILOT_THEMATIC_BREAK.test(previousLine));) {
      const start = searchText.lastIndexOf('\n', end - 1) + 1;
      previousLine = searchText.slice(start, end);
      end = start - 1;
    }
    const afterAlias = searchText.slice(match.index + match[0].length, match.index + match[0].length + 60);
    // A help header governs the example even when it opens with a command.
    if (/^[ \t]*$/.test(linePrefix) && /[:：]\s*$/u.test(previousLine) &&
        isGoverningHeader(previousLine)) continue;
    const ownLine = /^[ \t]*$/.test(linePrefix)
      && !AUTOPILOT_REFERENCE_HEADING.test(previousLine.replace(AUTOPILOT_MARKDOWN_MARKS, '').replace(AUTOPILOT_LIST_PREFIX, '').trimEnd())
      && (AUTOPILOT_COMMAND_AFTER.test(afterAlias) || AUTOPILOT_COLON_VERB.test(afterAlias)
        || afterAlias.match(/^[ \t]*[:：][ \t]*(.*)/u)?.[1].search(OMC_RU_IMPERATIVE_PATTERN) === 0);
    const from = ownLine ? lineStart : Math.max(0, match.index - AUTOPILOT_CONTEXT_WINDOW);
    const to = ownLine ? lineEnd : match.index + match[0].length + AUTOPILOT_CONTEXT_WINDOW;
    const englishActivation = hasEnglishAutopilotActivation(linePrefix.slice(-AUTOPILOT_CONTEXT_WINDOW), afterAlias);
    if (isInformationalKeywordContext(searchText.slice(from, to), match.index - from, match[0].length, match[0], englishActivation)) continue;
    return true;
  }
  return false;
}

function hasActionableRalplanKeyword(text, pattern) {
  // Same echo guard as hasActionableKeyword.
  const searchText = looksLikeSystemEcho(text)
    ? stripSystemEchoes(text)
    : text;

  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);

  for (const match of searchText.matchAll(globalPattern)) {
    if (match.index === undefined) {
      continue;
    }

    // match.index is relative to searchText — use searchText for all
    // downstream context lookups to keep indices aligned.
    if (isInformationalKeywordContext(searchText, match.index, match[0].length, match[0])) {
      continue;
    }

    if (isQuestionAboutKeyword(searchText, match.index, match[0].length)) {
      continue;
    }

    if (!hasExplicitInvocationContext(searchText, match.index, match[0].length, match[0])) {
      continue;
    }

    return true;
  }

  return false;
}

const WORKFLOW_MARKER_KEYS = ['workflow', 'workflowRunId', 'pipelineTracking'];

function hasWorkflowMarker(state) {
  return state !== null && typeof state === 'object' && !Array.isArray(state) &&
    WORKFLOW_MARKER_KEYS.some((key) => Object.prototype.hasOwnProperty.call(state, key));
}

function hasValidWorkflowDescriptor(state, sessionId) {
  return hasWorkflowMarker(state) &&
    WORKFLOW_MARKER_KEYS.every((key) => Object.prototype.hasOwnProperty.call(state, key)) &&
    isValidWorkflowTrackingState(state, sessionId);
}


// Create state file for a mode
async function activateState(directory, prompt, stateName, sessionId, options = {}) {
  const now = new Date().toISOString();
  // Sanitize prompt BEFORE writing to state: prevents pasted system echoes
  // and oversized blobs from being persisted and re-emitted by Stop hook.
  const safePrompt = sanitizePromptForState(prompt);
  let state;

  if (stateName === 'ralph') {
    // Ralph needs specific fields for proper loop tracking
    state = {
      active: true,
      iteration: 1,
      max_iterations: 100,
      started_at: now,
      prompt: safePrompt,
      session_id: sessionId || undefined,
      project_path: directory,
      last_checked_at: now,
      prd_mode: true, // CRITICAL: Enable PRD mode for ralph (issue #4363)
    };
    // A typed `/oh-my-claudecode:ralph` IS the confirmation. Arming the
    // awaiting_confirmation flag here would suppress the Stop hook for
    // AWAITING_CONFIRMATION_TTL_MS, and the only clearer
    // (confirmSkillModeStates on a Skill tool call) never runs on the slash
    // path — [CC] expands the skill body without a Skill tool use. A short
    // first turn therefore ended the loop silently. Prose activation
    // ("use ralph for this") keeps the flag so an accidental mention cannot
    // hijack the session.
    if (options.confirmedBySlash === true) {
      state.invocation_source = 'slash';
    } else {
      state.awaiting_confirmation = true;
      state.awaiting_confirmation_set_at = now;
    }
  } else if (stateName === 'ralplan') {
    // Ralplan needs active + session_id for stop-hook enforcement
    state = {
      active: true,
      started_at: now,
      session_id: sessionId || undefined,
      project_path: directory,
      awaiting_confirmation: true,
      awaiting_confirmation_set_at: now,
      last_checked_at: now
    };
  } else if (stateName === 'ultragoal') {
    // Ultragoal persists a durable goal workflow and requires Claude /goal parity.
    state = {
      active: true,
      started_at: now,
      current_phase: 'executing',
      original_prompt: safePrompt,
      session_id: sessionId || undefined,
      project_path: directory,
      reinforcement_count: 0,
      max_reinforcements: 50,
      awaiting_confirmation: true,
      awaiting_confirmation_set_at: now,
      last_checked_at: now
    };
  } else {
    // Generic state for ultrawork, autopilot, etc.
    state = {
      active: true,
      started_at: now,
      original_prompt: safePrompt,
      session_id: sessionId || undefined,
      project_path: directory,
      reinforcement_count: 0,
      awaiting_confirmation: true,
      awaiting_confirmation_set_at: now,
      last_checked_at: now
    };
  }

  const safeSessionId = sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId) ? sessionId : undefined;

  // Initialize PRD scaffold for ralph state (issue #4363)
  if (stateName === 'ralph') {
    try {
      const omcRoot = await resolveOmcStateRoot(directory);
      createPrdScaffold(omcRoot, safeSessionId);
    } catch (e) {
      // PRD creation failure should not block ralph activation
      if (process.env.OMC_DEBUG) console.error('[keyword-detector] PRD creation failed:', e.message);
    }
  }

  const { writePath } = await resolveSessionStatePathsForHook(directory, stateName, safeSessionId);
  try {
    mkdirSync(dirname(writePath), { recursive: true });
    let workflowIntegrityFailure = false;
    // The existing state was kept, not written: a named workflow run owns it, or it is unreadable. The mode then starts no run here.
    let stateNotWritten = false;
    const locked = withStateFileLockSync(writePath, () => {
      if (!recoverEmergencyStateFile(writePath)) {
        stateNotWritten = true;
        return;
      }
      // A legacy autopilot activation must never replace named state. Own
      // markers are authoritative even when their values are falsy.
      if (stateName === 'autopilot' && existsSync(writePath)) {
        try {
          const current = JSON.parse(readFileSync(writePath, 'utf8'));
          if (hasWorkflowMarker(current)) {
            if (!hasValidWorkflowDescriptor(current, sessionId)) workflowIntegrityFailure = true;
            stateNotWritten = true;
            return;
          }
        } catch {
          // A malformed existing state is not safe to replace while serialized.
          stateNotWritten = true;
          return;
        }
      }
      atomicWriteFileSync(writePath, JSON.stringify(state, null, 2));
    });
    if (!locked.acquired) return getStateFileLockFailureMessage();
    if (workflowIntegrityFailure) return 'workflow_descriptor_integrity_failed';
    return stateNotWritten ? 'state_not_written' : null;
  } catch { return 'state_not_written'; }
}

function retireStaleWorkflowCancelSignal(statePath, workflowRunId) {
  const signalPath = join(dirname(statePath), 'cancel-signal-state.json');
  const locked = withStateFileLockSync(signalPath, () => {
    if (!existsSync(signalPath)) return;
    try {
      const signal = JSON.parse(readFileSync(signalPath, 'utf8'));
      if (signal.target_workflow_run_id !== workflowRunId) unlinkSync(signalPath);
    } catch {
      // Malformed signals fail closed in Stop and are left for explicit cleanup.
    }
  });
  if (!locked.acquired) return getStateFileLockFailureMessage();
  return null;
}

function resumeWorkflowProfile(directory, sessionId, workflowName, omcRoot) {
  const safeSessionId = sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId) ? sessionId : '';
  const target = safeSessionId
    ? join(omcRoot, 'state', 'sessions', safeSessionId, 'autopilot-state.json')
    : join(omcRoot, 'state', 'autopilot-state.json');
  try {
    mkdirSync(dirname(target), { recursive: true });
    const result = withStateFileLockSync(target, () => {
      if (!recoverEmergencyStateFile(target)) return { error: 'workflow_recovery_failure' };
      if (!existsSync(target)) return null;
      const current = JSON.parse(readFileSync(target, 'utf8'));
      if (hasWorkflowMarker(current) && !hasValidWorkflowDescriptor(current, sessionId)) return { error: 'workflow_integrity_failure' };
      if (!hasValidWorkflowDescriptor(current, sessionId) || current.active !== false || current.workflow.workflowName !== workflowName) return null;
      const terminal = current.phase === 'complete' && current.pipelineTracking.currentStageIndex === current.workflow.stages.length;
      if (terminal) return null;

      const resumed = { ...current, active: true };
      if (!isValidWorkflowTrackingState(resumed, sessionId)) return { error: takeWorkflowTranscriptFailure(sessionId) || 'workflow_integrity_failure' };
      const stageId = resumed.workflow.stages[resumed.pipelineTracking.currentStageIndex];
      const stagePrompt = resolveWorkflowStagePrompt(resumed, stageId);
      if (!stagePrompt) return { error: 'workflow_integrity_failure' };
      atomicWriteFileSync(target, JSON.stringify(resumed, null, 2));
      return { stagePrompt, workflowRunId: resumed.workflowRunId };
    });
    if (result.value?.error === 'workflow_recovery_failure') throw new Error('workflow_emergency_recovery_failed');
    if (result.value?.error === 'workflow_transcript_record_too_large') throw new Error('workflow_transcript_record_too_large');
    if (result.value?.error) throw new Error('workflow_descriptor_integrity_failed');
    if (!result.acquired || !result.value?.stagePrompt) return null;
    const cleanupFailure = retireStaleWorkflowCancelSignal(target, result.value.workflowRunId);
    if (cleanupFailure) process.stderr.write(`[OMC] ${cleanupFailure}\n`);
    return result.value.stagePrompt;
  } catch (error) {
    if (error?.message === 'workflow_emergency_recovery_failed' || error?.message === 'workflow_transcript_record_too_large') throw error;
    return false;
  }
}

function activateWorkflowProfile(directory, sessionId, task, workflow, omcRoot, transcriptPath) {
  const stateInput = { directory, sessionId, task, workflow, transcriptPath };
  const safeSessionId = sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId) ? sessionId : '';
  const target = safeSessionId
    ? join(omcRoot, 'state', 'sessions', safeSessionId, 'autopilot-state.json')
    : join(omcRoot, 'state', 'autopilot-state.json');
  try {
    mkdirSync(dirname(target), { recursive: true });
    const result = withStateFileLockSync(target, () => {
      if (!recoverEmergencyStateFile(target)) return { error: 'workflow_recovery_failure' };
      if (existsSync(target)) {
        try {
          const current = JSON.parse(readFileSync(target, 'utf8'));
          if (hasWorkflowMarker(current) && !hasValidWorkflowDescriptor(current, sessionId)) return { error: 'workflow_integrity_failure' };
          if (!hasValidWorkflowDescriptor(current, sessionId) && current?.active === true) return { error: 'active_workflow_conflict' };
          if (hasValidWorkflowDescriptor(current, sessionId)) {
            if (current.active === true) return { error: 'active_workflow_conflict' };
            const terminal = current.phase === 'complete' && current.pipelineTracking.currentStageIndex === current.workflow.stages.length;
            if (terminal) {
              // A valid terminal state intentionally starts a fresh run below.
            } else {
              if (current.workflow.workflowName !== workflow.workflowName) return { error: 'active_workflow_conflict' };
              const resumed = { ...current, active: true };
              if (!isValidWorkflowTrackingState(resumed, sessionId)) return { error: takeWorkflowTranscriptFailure(sessionId) || 'workflow_integrity_failure' };
              const stageId = resumed.workflow.stages[resumed.pipelineTracking.currentStageIndex];
              const stagePrompt = resolveWorkflowStagePrompt(resumed, stageId);
              if (!stagePrompt) return { error: 'workflow_integrity_failure' };
              atomicWriteFileSync(target, JSON.stringify(resumed, null, 2));
              return { stagePrompt, workflowRunId: resumed.workflowRunId };
            }
          }
        } catch {
          return { error: 'active_workflow_conflict' };
        }

      }
      const state = createWorkflowState(stateInput);
      if (!state) return { error: takeWorkflowTranscriptFailure(sessionId) || 'workflow_integrity_failure' };
      const stagePrompt = resolveWorkflowStagePrompt(state, workflow.stages[0]);
      if (!stagePrompt) return null;
      atomicWriteFileSync(target, JSON.stringify(state, null, 2));
      return { stagePrompt, workflowRunId: state.workflowRunId };
    });
    if (result.acquired && result.value?.error === 'active_workflow_conflict') throw new Error('an autopilot workflow is already active; run /cancel before activating another workflow');
    if (result.acquired && result.value?.error === 'workflow_transcript_record_too_large') throw new Error('workflow_transcript_record_too_large');
    if (result.acquired && result.value?.error === 'workflow_integrity_failure') throw new Error('workflow_descriptor_integrity_failed');
    if (result.acquired && result.value?.error === 'workflow_recovery_failure') throw new Error('workflow_emergency_recovery_failed');
    if (!result.acquired || !result.value || typeof result.value.stagePrompt !== 'string') return null;
    const cleanupFailure = retireStaleWorkflowCancelSignal(target, result.value.workflowRunId);
    if (cleanupFailure) process.stderr.write(`[OMC] ${cleanupFailure}\n`);
    return result.value.stagePrompt;
  } catch (error) {
    if (error?.message === 'workflow_emergency_recovery_failed' || error?.message === 'workflow_transcript_record_too_large') throw error;
    return false;
  }
}

function activateRalplanStartupState(directory, prompt, sessionId, omcRoot) {
  const _omcRoot = omcRoot;
  const now = new Date().toISOString();
  const state = {
    active: true,
    started_at: now,
    current_phase: 'ralplan',
    original_prompt: sanitizePromptForState(prompt),
    session_id: sessionId || undefined,
    project_path: directory,
    awaiting_confirmation: true,
    awaiting_confirmation_set_at: now,
    last_checked_at: now
  };

  const persist = statePath => {
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      const locked = withStateFileLockSync(statePath, () => {
        atomicWriteFileSync(statePath, JSON.stringify(state, null, 2));
      });
      return locked.acquired ? null : getStateFileLockFailureMessage();
    } catch {
      return 'Could not persist ralplan state.';
    }
  };

  if (sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId)) {
    const sessionDir = join(_omcRoot, 'state', 'sessions', sessionId);
    return persist(join(sessionDir, 'ralplan-state.json'));
  }

  const localDir = join(_omcRoot, 'state');
  return persist(join(localDir, 'ralplan-state.json'));
}

/**
 * Detect an installed AND enabled official Anthropic `ralph-loop` plugin
 * that exposes a `/ralph-loop` command, without scanning any plugin payloads.
 *
 * Two independent signals, following existing installer semantics
 * (`hasEnabledOmcPlugin` in src/installer/index.ts):
 *
 * 1. INSTALLED: the machine-readable plugin registry
 *    `[$CLAUDE_CONFIG_DIR|~/.claude]/plugins/installed_plugins.json` contains
 *    the official id `ralph-loop@claude-plugins-official` with a real
 *    `commands/ralph-loop.md` payload under its installPath. The registry's
 *    own `enabled` flag is deliberately NOT consulted: it does not
 *    authoritatively encode enablement (a plugin disabled through canonical
 *    settings can still carry `enabled: true`, and vice versa).
 * 2. ENABLED: the official id is enabled by the effective Claude Code settings
 *    for the active project, resolved highest-precedence-first across
 *    `<project>/.claude/settings.local.json`, `<project>/.claude/settings.json`
 *    and `[$CLAUDE_CONFIG_DIR|~/.claude]/settings.json`. Within a file the
 *    canonical `enabledPlugins` field decides (legacy `plugins` field accepted
 *    for backward compatibility), as an array of plugin ids or a map whose
 *    value is not `false`. Missing or malformed settings are treated as not
 *    enabled, exactly like the installer.
 *
 * Both signals match the FULL plugin id exactly, marketplace suffix included.
 * The suffix is never stripped, so a same-named community plugin
 * (`ralph-loop@community`) can never stand in for the official one — not even
 * when the official plugin is installed and explicitly disabled.
 *
 * No SKILL.md body, command body, or private payload is ever read.
 *
 * Returns a short notice string, or '' when the official plugin is not
 * installed and enabled.
 */
const OFFICIAL_RALPH_LOOP_PLUGIN_ID = 'ralph-loop@claude-plugins-official';

function isOfficialRalphLoopPluginId(value) {
  return typeof value === 'string'
    && value.trim().toLowerCase() === OFFICIAL_RALPH_LOOP_PLUGIN_ID;
}

/**
 * Enablement verdict of a single settings field for the official plugin:
 * `true`/`false` when the field mentions the official id, `null` when it does
 * not mention it at all (so the next field may decide).
 */
function officialRalphLoopEnablementIn(field) {
  if (Array.isArray(field)) {
    return field.some((id) => isOfficialRalphLoopPluginId(id)) ? true : null;
  }
  if (field && typeof field === 'object') {
    for (const [id, value] of Object.entries(field)) {
      if (isOfficialRalphLoopPluginId(id)) return value !== false;
    }
  }
  return null;
}

function officialRalphLoopEnablementInSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  // Canonical `enabledPlugins` wins outright when it mentions the official id;
  // the legacy `plugins` field only decides when canonical is silent about it.
  for (const field of [settings.enabledPlugins, settings.plugins]) {
    const verdict = officialRalphLoopEnablementIn(field);
    if (verdict !== null) return verdict;
  }
  return null;
}

/**
 * A hook payload's cwd is caller-supplied. Only an absolute path is a usable
 * project root; anything else would silently resolve a caller-controlled
 * fragment against the hook process cwd, so it is rejected in favour of the
 * hook's own cwd.
 */
function resolveSettingsProjectRoot(directory) {
  return typeof directory === 'string' && directory.length > 0 && isAbsolute(directory)
    ? directory
    : process.cwd();
}

/**
 * Claude Code resolves `enabledPlugins` across settings scopes, so a project may
 * enable a plugin the user scope never mentions, or disable one the user scope
 * enables. Highest precedence first; the first scope that mentions the official
 * id decides, scopes that never mention it are transparent, and a malformed
 * file fails closed (no notice).
 */
function isOfficialRalphLoopEnabledForProject(directory) {
  const projectRoot = resolveSettingsProjectRoot(directory);
  const settingsPaths = [
    join(projectRoot, '.claude', 'settings.local.json'),
    join(projectRoot, '.claude', 'settings.json'),
    join(getClaudeConfigDir(), 'settings.json'),
  ];
  for (const settingsPath of settingsPaths) {
    if (!existsSync(settingsPath)) continue;
    let settings;
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    } catch {
      return false;
    }
    const verdict = officialRalphLoopEnablementInSettings(settings);
    if (verdict !== null) return verdict;
  }
  return false;
}

function findOfficialRalphLoopNotice(directory) {
  if (!isOfficialRalphLoopEnabledForProject(directory)) {
    return '';
  }

  const installedPluginsPath = join(getClaudeConfigDir(), 'plugins', 'installed_plugins.json');
  if (!existsSync(installedPluginsPath)) {
    return '';
  }

  let registry;
  try {
    registry = JSON.parse(readFileSync(installedPluginsPath, 'utf-8'));
  } catch {
    return '';
  }
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    return '';
  }

  const plugins = registry.plugins ?? registry;
  if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) {
    return '';
  }

  const entries = plugins[OFFICIAL_RALPH_LOOP_PLUGIN_ID];
  if (!Array.isArray(entries) || entries.length === 0) {
    return '';
  }

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const installPath = entry.installPath;
    if (typeof installPath !== 'string' || installPath.length === 0) continue;
    const commandFile = join(installPath, 'commands', 'ralph-loop.md');
    if (existsSync(commandFile)) {
      return 'Note: the official Anthropic `ralph-loop` plugin is also installed. `/ralph` runs OMC\'s ralph; use `/ralph-loop` for the official plugin.';
    }
  }

  return '';
}

// Read the OMC JSONC config the way src/config/loader.ts does, inlined so the
// standalone hook stays build-independent (mirrors scripts/lib/agent-model-config.mjs).
function getOmcUserConfigDir() {
  if (process.platform === 'win32') {
    return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  }
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

// Mirrors src/utils/jsonc.ts:stripJsoncComments (strips a leading BOM, comments AND trailing commas)
function stripJsoncComments(content) {
  return stripTrailingCommas(stripComments(stripLeadingUtf8Bom(content)));
}


function stripComments(content) {
  let result = '';
  let i = 0;
  while (i < content.length) {
    if (content[i] === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (content[i] === '/' && content[i + 1] === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i++;
      if (i >= content.length) throw new SyntaxError('Unterminated JSONC block comment');
      i += 2;
      result += ' ';
      continue;
    }
    if (content[i] === '"') {
      result += content[i++];
      while (i < content.length && content[i] !== '"') {
        if (content[i] === '\\') {
          result += content[i++];
          if (i < content.length) result += content[i++];
          continue;
        }
        result += content[i++];
      }
      if (i < content.length) result += content[i++];
      continue;
    }
    result += content[i++];
  }
  return result;
}

// Mirrors src/utils/jsonc.ts:stripTrailingCommas (comma before a closing } or ]).
function stripTrailingCommas(content) {
  let result = '';
  let i = 0;
  while (i < content.length) {
    if (content[i] === '"') {
      result += content[i++];
      while (i < content.length && content[i] !== '"') {
        if (content[i] === '\\') {
          result += content[i++];
          if (i < content.length) result += content[i++];
          continue;
        }
        result += content[i++];
      }
      if (i < content.length) result += content[i++];
      continue;
    }
    if (content[i] === ',') {
      let j = i + 1;
      while (j < content.length && /\s/.test(content[j])) j++;
      if (content[j] === '}' || content[j] === ']') {
        i++;
        continue;
      }
    }
    result += content[i++];
  }
  return result;
}

function loadJsoncConfig(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(stripJsoncComments(readFileSync(path, 'utf-8')));
  } catch {
    return null;
  }
}

/**
 * Skills the user opted out of via `keywordDetector.disabled` in the OMC
 * config: project `.claude/omc.jsonc` first, then user
 * `~/.config/claude-omc/config.jsonc`, the same JSONC surface
 * src/config/loader.ts reads. Empty when unset, so default behavior is
 * unchanged. `cancel` is never disableable: it is the emergency stop.
 * @param {string} directory project working directory
 * @returns {Set<string>} disabled skill names (never includes 'cancel')
 */
function loadDisabledKeywords(directory) {
  const configPaths = [
    join(directory || process.cwd(), '.claude', 'omc.jsonc'),
    join(getOmcUserConfigDir(), 'claude-omc', 'config.jsonc'),
  ];
  for (const configPath of configPaths) {
    const config = loadJsoncConfig(configPath);
    const disabled = config?.keywordDetector?.disabled;
    if (Array.isArray(disabled)) {
      return new Set(disabled.filter((name) => name !== 'cancel'));
    }
  }
  return new Set();
}


// Defaults of src/config/loader.ts magicKeywords. A configured word equal to a default of its own category adds nothing. Any other
// word becomes a trigger, including grep and debug from the documented example.
const MAGIC_KEYWORD_DEFAULTS = {
  search: ['search', 'find', 'locate'],
  analyze: ['analyze', 'investigate', 'examine'],
  ultrathink: ['ultrathink', 'think', 'reason', 'ponder'],
};

/**
 * Custom magicKeywords words per category, read from the raw config files the way loadDisabledKeywords reads them: the
 * project `.claude/omc.jsonc` first, then the user config. A value that is not an array counts as unset for that layer.
 * Non-string entries and the category's defaults are dropped; the rest are lowercased.
 * @param {string} directory project working directory
 * @returns {{ search: string[], analyze: string[], ultrathink: string[] }}
 */
function loadCustomMagicKeywords(directory) {
  const configs = [
    loadJsoncConfig(join(directory || process.cwd(), '.claude', 'omc.jsonc')),
    loadJsoncConfig(join(getOmcUserConfigDir(), 'claude-omc', 'config.jsonc')),
  ];
  const custom = { search: [], analyze: [], ultrathink: [] };
  for (const category of Object.keys(custom)) {
    const words = configs.map((config) => config?.magicKeywords?.[category]).find(Array.isArray);
    if (!words) continue;
    custom[category] = words
      .filter((word) => typeof word === 'string')
      .map((word) => word.trim().toLowerCase())
      .filter((word) => word !== '' && !MAGIC_KEYWORD_DEFAULTS[category].includes(word));
  }
  return custom;
}

/**
 * Whole-word pattern for custom words. Each side follows its own edge character: an edge that is an ASCII letter, digit or underscore keeps \b, so a word next to
 * Hangul, Chinese or Japanese text still matches as the built-in words do; any other edge (a non-ASCII letter such as the "ź" of "znajdź", or ASCII punctuation such as the "#" of "#deep" or the "+" of "c++") uses
 * the Unicode letter test, since \b sees only ASCII letters. Returns null when there are no words.
 * @param {string[]} words lowercased custom words
 * @returns {RegExp | null}
 */
function customMagicKeywordPattern(words) {
  if (words.length === 0) return null;
  const alternatives = words.map((word) => {
    const start = /^[A-Za-z0-9_]/.test(word) ? '\\b' : '(?<![\\p{L}\\p{N}_])';
    const end = /[A-Za-z0-9_]$/.test(word) ? '\\b' : '(?![\\p{L}\\p{N}_])';
    return `${start}${escapeRegExp(word)}${end}`;
  }).join('|');
  return new RegExp(`(?:${alternatives})`, 'iu');
}

/**
 * Create a compact skill invocation guide without inlining SKILL.md bodies.
 * Full skill text remains available by path, avoiding UserPromptSubmit token blowups.
 */
function createSkillInvocation(skillName, originalPrompt, args = '', directory = '') {
  const argsSection = args ? `
Arguments: ${args}` : '';
  const skillPath = resolveSkillPath(skillName);
  const pathStatus = existsSync(skillPath)
    ? `Read fallback: open ${skillPath} and follow its SKILL.md instructions.`
    : `Read fallback: locate skills/${skillName}/SKILL.md in the active oh-my-claudecode plugin/install and follow it.`;
  const ralphLoopNotice = skillName === 'ralph' ? findOfficialRalphLoopNotice(directory) : '';

  return `[MAGIC KEYWORD: ${skillName.toUpperCase()}]

Skill routing detected: ${skillName}
Preferred invocation: /oh-my-claudecode:${skillName}${args ? ` ${args}` : ''}
${pathStatus}${argsSection}${ralphLoopNotice ? `

${ralphLoopNotice}` : ''}

User request (compact echo; original prompt remains authoritative):
${compactHookText(originalPrompt)}

IMPORTANT: Start the ${skillName} workflow immediately. If the slash invocation is unavailable, read the SKILL.md at the fallback path instead of relying on this compact guide.`;
}

/**
 * Create multi-skill invocation message for combined keywords
 */
function createMultiSkillInvocation(skills, originalPrompt, directory = '') {
  if (skills.length === 0) return '';
  if (skills.length === 1) {
    return createSkillInvocation(skills[0].name, originalPrompt, skills[0].args, directory);
  }

  const skillBlocks = skills.map((s, i) => {
    const skillPath = resolveSkillPath(s.name);
    const argsText = s.args ? ` ${s.args}` : '';
    const pathStatus = existsSync(skillPath)
      ? `Read fallback: ${skillPath}`
      : `Read fallback: locate skills/${s.name}/SKILL.md in the active oh-my-claudecode plugin/install`;
    return `### Skill ${i + 1}: ${s.name.toUpperCase()}
Preferred invocation: /oh-my-claudecode:${s.name}${argsText}
${pathStatus}`;
  }).join('\n\n');
  // Multi-skill routing (e.g. `/ralph deep-interview`) must carry the same
  // disambiguation notice as the single-skill path, or it becomes a bypass.
  const ralphLoopNotice = skills.some((s) => s.name === 'ralph')
    ? findOfficialRalphLoopNotice(directory)
    : '';

  return `[MAGIC KEYWORDS DETECTED: ${skills.map(s => s.name.toUpperCase()).join(', ')}]

Execute ALL detected workflows in order using compact invocation guidance. Do not inline full SKILL.md files into the prompt.

${skillBlocks}${ralphLoopNotice ? `

${ralphLoopNotice}` : ''}

User request (compact echo; original prompt remains authoritative):
${compactHookText(originalPrompt)}

IMPORTANT: Complete ALL skills listed above in order. Start with the first skill IMMEDIATELY.`;
}

/**
 * Resolve conflicts between detected keywords
 */
function resolveConflicts(matches) {
  const names = matches.map(m => m.name);

  // Cancel is exclusive
  if (names.includes('cancel')) {
    return [matches.find(m => m.name === 'cancel')];
  }

  let resolved = [...matches];

  // Team keyword detection removed — team is now explicit-only via /team skill.

  // Sort by priority order
  const priorityOrder = ['cancel','ralph','ultragoal','autopilot','ralplan',
    'deep-interview','ai-slop-cleaner','tdd','code-review','security-review','deepsearch','analyze'];
  resolved.sort((a, b) => priorityOrder.indexOf(a.name) - priorityOrder.indexOf(b.name));

  return resolved;
}

// Start notice of the task list for a prompt with no mode keyword (scripts/lib/task-list-notes.mjs). Off unless OMC_TASK_LIST=1 or
// OMC_TASK_LIST_EAGER=native; the library checks the rest. A failure gives no notice.
async function taskListPromptNotes(data, prompt, options) {
  const none = { text: '', commit() {} };
  if (process.env.OMC_TASK_LIST !== '1' && process.env.OMC_TASK_LIST_EAGER !== 'native') return none;
  try {
    const notes = await import('./lib/task-list-notes.mjs');
    return await notes.promptNotes(data, prompt, options, process.env);
  } catch {
    return none;
  }
}

/**
 * Create proper hook output with additionalContext (Claude Code hooks API)
 * The 'message' field is NOT a valid hook output - use hookSpecificOutput.additionalContext
 */
// Presence hint for this prompt, '' when none is due (set in main before any output).
let presenceHintForPrompt = '';
// Records the presence reading; runs only when an output is written (see presenceHintCheck).
let commitPresenceHintForPrompt = () => {};

function createHookOutput(additionalContext) {
  commitPresenceHintForPrompt();
  const context = presenceHintForPrompt
    ? [additionalContext, presenceHintForPrompt].filter(Boolean).join('\n')
    : additionalContext;
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: context
    }
  };
}

// ---------------------------------------------------------------------------
// Russian mode triggers.
// Stem families, so close paraphrases of a command fire:
//   ralph           «доведи до конца», «не останавливайся», «до победного»
//   autopilot       «сделай под ключ», «сделай целиком сам»
//   deep-interview  «разбери задачу со мной», «проведи уточняющее интервью»
//   ralplan         «составь план втроём», «консенсус-план»
//   ultragoal       «поставь большую цель», «цель на несколько дней: …»
//   cancel          «стоп режим», «отмени режим»
// Only command forms addressed to the agent fire. A content request
// («напиши КП на ремонт под ключ», «подготовь меня к интервью по требованиям») or
// a statement («мы втроём делали план») fires nothing; paraphrases without a
// command form are left to the semantic layer.
// Input: the lowercased cleanPrompt. ё folds to е here; the length stays the
// same, so match indexes stay valid. Every match then passes omcRuIsActionable:
// not inside «…» or "…", not negated («не», «нет», «без» right before it), no
// informational intent in its clause (OMC_RU_INFORMATIONAL_PATTERN),
// and a sentence that ends in "?" needs an imperative or a polite «можешь …?».
// Kinds:
//   imperative  the match is itself a command («доведи … до конца»)
//   infinitive  needs a modal such as «надо» before it, or the clause start
//   phrase+imp  needs an imperative in its clause («сделай это на автопилоте»)
//   name        a Cyrillic mode name: needs an activation verb, «через»/«в режиме»
//               before it, or «name:» opening the sentence
//   command     a noun phrase that is a command only in a command form: governed
//               by an addressed verb right before it in its clause (trigger.lead)
//               or right after it (trigger.trail), or a bare label that opens its
//               sentence and ends as trigger.label allows («большая цель: …»,
//               «план втроём»). A content verb (trigger.veto) earlier in the
//               sentence, or earlier in the paragraph before a «:», or a text
//               product such as «КП» or «смета» in its clause (trigger.object),
//               marks the match as requested content, and it does not fire.
// Cost stays linear in the prompt length: quoted spans are found once per prompt,
// spans stop OMC_RU_SPAN_LIMIT characters from a match, and a trigger
// examines at most OMC_RU_MAX_CANDIDATES matches.
// Shared with the informational guard above: OMC_RU_INFORMATIONAL_PATTERN, OMC_RU_IMPERATIVE_PATTERN,
// OMC_RU_POLITE_PATTERN, OMC_RU_SENTENCE_BREAK, OMC_RU_SPAN_LIMIT, omcRuSpan.
// ---------------------------------------------------------------------------
const OMC_RU_L = '\\p{L}\\p{N}_';
const OMC_RU_WORD = `(?!(?:не|нет)(?![${OMC_RU_L}]))[${OMC_RU_L}-]+`;

// ‹ and › are Cyrillic-aware word boundaries; § is one word other than «не».
function omcRuRe(source, flags = 'gu') {
  return new RegExp(
    source
      .replace(/‹/g, `(?<![${OMC_RU_L}])`)
      .replace(/›/g, `(?![${OMC_RU_L}])`)
      .replace(/§/g, OMC_RU_WORD),
    flags,
  );
}

// «до конца недели/файла» is a deadline or a place, not «finish it».
const OMC_RU_END_MODIFIER = '(?:следующ|текущ|ближайш|предстоящ|прошл|будущ|рабоч|календарн|сегодняшн|завтрашн|эт|данн|наш|ваш|мо|нов|последн|перв|втор|отчетн)(?:его|ого|ей|ой)';
const OMC_RU_END_NOUN = `до\\s+(?:самого\\s+|полного\\s+)?(?:конца›(?!(?:\\s+${OMC_RU_END_MODIFIER}){0,2}\\s+(?:недели|дня|месяца|года|спринта|квартала|часа|сессии|рабочего|сегодняшнего|сегодня|завтра|вечера|утра|файла|строки|списка|страницы|лога|документа|главы|таблицы|видео|ролика)›)|финала|финиша|результата|ума|упора|победного|победы|готовности|завершения|рабочего\\s+состояния|зелен\\p{L}*|прода)›`;
// «от начала до конца» is a span («сделай сам от начала до конца»), not «finish it».
const OMC_RU_END_TARGET = `(?<!‹от\\s+(?:самого\\s+)?начала\\s+)${OMC_RU_END_NOUN}`;
// Between the verb and its words: a space, or «, пожалуйста,» («доведи, пожалуйста, до конца»).
const OMC_RU_GAP = '(?:\\s*,\\s*(?:пожалуйста|плиз)\\s*(?:,\\s*)?|\\s+)';
const OMC_RU_FINISH_IMP = '(?:доведи(?:те)?|доводи(?:те)?|добей(?:те)?|добивай(?:те)?|дожми(?:те)?|дожимай(?:те)?|дотащи(?:те)?|дотяни(?:те)?|доделай(?:те)?|доделывай(?:те)?|сделай(?:те)?|делай(?:те)?|продолжай(?:те)?|продолжи(?:те)?|работай(?:те)?|чини(?:те)?|фикси(?:те)?|иди(?:те)?|копай(?:те)?|жми(?:те)?|гони(?:те)?)';
const OMC_RU_FINISH_INF = '(?:довести|доводить|добить|добивать|дожать|дожимать|дотащить|дотянуть|доделать|доделывать|сделать|делать|работать|чинить)';
const OMC_RU_SELF = '(?:сам|сама|сами|самостоятельно|автономно|без\\s+меня|без\\s+моего\\s+участия)';
const OMC_RU_WHOLE = '(?:целиком|полностью|от\\s+начала\\s+до\\s+конца|от\\s+а\\s+до\\s+я|от\\s+и\\s+до|с\\s+нуля\\s+до\\s+(?:конца|результата|релиза|прода|деплоя))';
const OMC_RU_BUILD_IMP = '(?:сделай|делай|реализуй|собери|построй|напиши|запили|разработай|создай)(?:те)?';
const OMC_RU_MODE_NAMES = '(?:ральф\\p{L}*|ralph|автопилот\\p{L}*|autopilot|ралплан\\p{L}*|ralplan|ultragoal|ультраго[аоу]?л\\p{L}*|ультрацел\\p{L}*|ultrawork|deep[\\s-]interview|дип[\\s-]?интервью|omc|омс)';
const OMC_RU_CANCEL_VERB = '(?:стоп|останови(?:те)?|отмени(?:те)?|выключи(?:те)?|выключай(?:те)?|отключи(?:те)?|отключай(?:те)?|прекрати(?:те)?|заверши(?:те)?|сбрось(?:те)?|сбрасывай(?:те)?|выруби(?:те)?|убери(?:те)?|сними(?:те)?|заглуши(?:те)?|хватит)';
// «режим» as the object of a cancel verb, not «режим отладки» or «тёмный режим».
const OMC_RU_MODE_WORD = `режим\\p{L}*›(?=\\s*(?:$|[.,!?;:)\\n—–-]|(?:и|а|но|пожалуйста|плиз|сейчас|срочно|немедленно|уже|тоже|целиком|полностью|все|${OMC_RU_MODE_NAMES})›))`;
const OMC_RU_PLAN = '(?:план|спланир|распланир|планир)\\p{L}*';

// Command forms for the noun-phrase families (kind 'command').
const OMC_RU_POLITE_VERB = '(?:можешь|можете|сможешь|сможете|мог(?:ла|ли)?\\s+бы)';
// A word between a verb and its object: not «не», a preposition or a conjunction.
const OMC_RU_OBJECT_WORD = `(?!(?:не|нет|на|для|про|о|об|обо|по|к|ко|в|во|из|от|с|со|у|за|под|над|при|через|что|чтобы|как|кто|где|и|или|а|но|либо)(?![${OMC_RU_L}]))[${OMC_RU_L}-]+`;
const OMC_RU_NOT_NEGATED = '(?<!‹(?:не|нет)\\s+)‹';
const OMC_RU_TURNKEY_VERB = '(?:сделай|делай|собери|реализуй|разработай|запили|доведи|построй|создай|сверстай|настрой|разверни|подними)(?:те)?';
const OMC_RU_TURNKEY_INF = '(?:сделать|собрать|реализовать|разработать|запилить|довести|построить|создать|сверстать|настроить|развернуть|поднять)';
const OMC_RU_WANT = '(?:нужен|нужна|нужно|нужны|надо|хочу|хотим|давай|давайте)';
// Between a build verb and «под ключ»: up to five words, prepositions included
// («сделай сайт для барбершопа под ключ»), but no conjunction that opens a new clause.
const OMC_RU_FILLER_WORD = `(?!(?:не|нет|что|чтобы|как|кто|где|и|или|а|но|либо)(?![${OMC_RU_L}]))[${OMC_RU_L}-]+`;
// Text products: «сделай КП на сайты под ключ», «нужна смета на ремонт под ключ».
const OMC_RU_CONTENT_NOUN = omcRuRe('‹(?:кп|коммерческ\\p{L}*|предложени\\p{L}*|текст\\p{L}*|пост|поста|посту|постом|посте|посты|постов|стать(?:я|ю|и|е|ей)|смет\\p{L}*|прайс\\p{L}*|оффер\\p{L}*|резюме|письм\\p{L}*|заголов\\p{L}*|описани\\p{L}*|презентаци\\p{L}*|слайд\\p{L}*|объявлени\\p{L}*|реклам\\p{L}*|баннер\\p{L}*|слоган\\p{L}*|рассылк\\p{L}*|расчет\\p{L}*|калькуляци\\p{L}*|договор\\p{L}*|отзыв\\p{L}*|кейс\\p{L}*|ваканси\\p{L}*|обзор\\p{L}*|отчет\\p{L}*|анализ\\p{L}*|перевод\\p{L}*|контент\\p{L}*)›', 'u');
// What may follow a bare label: the end of its clause, optionally after «со мной» and
// up to three «по/для/на … <one or two words>» complements («консенсус-план для миграции базы»).
const OMC_RU_TAIL_END = '(?:\\s*(?:$|[.!?…,;:—–\\n()])|\\s+-\\s)';
const OMC_RU_PREP = '(?:по|для|перед|прежде|про|о|об|на|с|со|к|в|во|из|от|через|до|после|под|без|между)›';
const OMC_RU_TAIL_COMPLEMENT = omcRuRe(`^(?:\\s+(?:со\\s+мной|мне|сначала|сперва|сейчас))?(?:\\s+${OMC_RU_PREP}(?:\\s+§){1,2}?){0,3}?${OMC_RU_TAIL_END}`, 'u');
// A bare label opens its sentence; only these words may come before it.
const OMC_RU_LABEL_LEAD = omcRuRe('^\\s*(?:(?:вот|итак|ок|окей|ладно|теперь|так|ну|короче|слушай|смотри|сначала|сперва|для\\s+начала|еще|новая|новую|новый|новое|следующая|следующую|следующий|следующее)›(?:\\s*[,:—–-])?\\s*)*$', 'u');
// Content verbs: the phrase is part of text the user asks for, not a mode to run.
const OMC_RU_CONTENT_VERBS = 'напиши|перепиши|допиши|дополни|опиши|проанализируй|посчитай|подсчитай|рассчитай|добавь|укажи|составь|подготовь|расшифруй|переведи|сформулируй|придумай|отредактируй|сократи|перескажи|резюмируй|вставь|впиши|пропиши|прочитай|прочти|оформи';
function omcRuContentVeto(...ownVerbs) {
  const verbs = OMC_RU_CONTENT_VERBS.split('|').filter((verb) => !ownVerbs.includes(verb));
  return omcRuRe(`‹(?:(?:${verbs.join('|')})(?:те)?|translate(?:\\s+§){0,8}?\\s+(?:to|into)\\s+english)›`, 'u');
}
const OMC_RU_CONTENT_VETO = omcRuContentVeto();
const OMC_RU_COMMAND = {
  turnkey: {
    lead: omcRuRe(`${OMC_RU_NOT_NEGATED}(?:${OMC_RU_TURNKEY_VERB}|${OMC_RU_WANT}|${OMC_RU_POLITE_VERB}\\s+${OMC_RU_TURNKEY_INF})(?:\\s+${OMC_RU_FILLER_WORD}){0,5}?\\s+$`, 'u'),
    trail: omcRuRe(`^(?:\\s+${OMC_RU_OBJECT_WORD}){0,3}?\\s+${OMC_RU_TURNKEY_VERB}›`, 'u'),
    label: omcRuRe('^(?:\\s*[:—–]|\\s+-\\s)', 'u'),
    object: OMC_RU_CONTENT_NOUN,
    veto: omcRuContentVeto(),
  },
  interview: {
    lead: omcRuRe(`${OMC_RU_NOT_NEGATED}(?:(?:проведи|проводи|устрой|начни|начинай|запусти|сделай|включи|организуй)(?:те)?|(?:начни|начинай)(?:те)?\\s+с|(?:начнем|начинаем)\\s+с|проведем|устроим|давай(?:те)?|хочу|хотим|нужно|нужен|надо|${OMC_RU_POLITE_VERB}\\s+(?:провести|устроить|начать|запустить|сделать|организовать))(?:\\s+(?:мне|нам|со\\s+мной|с\\s+нами|сначала|сперва|сейчас|еще|одно|короткое|небольшое|быстрое|новое))*\\s+$`, 'u'),
    label: OMC_RU_TAIL_COMPLEMENT,
    veto: omcRuContentVeto(),
  },
  plan: {
    lead: omcRuRe(`${OMC_RU_NOT_NEGATED}(?:(?:составь|сделай|подготовь|набросай|распиши|собери|построй|разработай|запусти|начни|оформи)(?:те)?|составим|сделаем|подготовим|набросаем|распишем|соберем|давай(?:те)?|нужен|нужна|нужно|надо|хочу|хотим|${OMC_RU_POLITE_VERB}\\s+(?:составить|сделать|подготовить|набросать|расписать|собрать|построить|разработать|запустить))(?:\\s+(?:мне|нам|сначала|сперва|сейчас|еще|один|новый))*\\s+$`, 'u'),
    label: OMC_RU_TAIL_COMPLEMENT,
    veto: omcRuContentVeto('составь', 'подготовь', 'оформи'),
  },
  goal: {
    lead: omcRuRe(`${OMC_RU_NOT_NEGATED}(?:(?:поставь|заведи|создай|запусти|оформи|зафиксируй|возьми|бери|начни|веди|включи|ставь)(?:те)?|поставим|заведем|зафиксируем|давай(?:те)?|новая|новую|ставим|ставлю|хочу|нужна|${OMC_RU_POLITE_VERB}\\s+(?:поставить|завести|создать|запустить|оформить|зафиксировать|взять|начать|вести))(?:\\s+(?:это|мне|нам|ее|его|как|себе|новую|одну|еще|в\\s+работу))*\\s+$`, 'u'),
    label: omcRuRe('^(?:(?:\\s+§){0,4}?(?:\\s*[:—–]|\\s+-\\s)|\\s*(?:$|[.!?…\\n]))', 'u'),
    veto: omcRuContentVeto('оформи'),
  },
  victory: {
    lead: omcRuRe(`${OMC_RU_NOT_NEGATED}(?:вперед|погнали|поехали|го|давай(?:те)?)\\s+$`, 'u'),
    label: omcRuRe(`^${OMC_RU_TAIL_END}`, 'u'),
    veto: omcRuContentVeto(),
  },
};

const OMC_RU_TRIGGERS = [
  { mode: 'cancel', kind: 'imperative', re: omcRuRe(`‹${OMC_RU_CANCEL_VERB}\\s+(?:(?:этот|текущий|активный|все|любой|омс|omc)\\s+)?${OMC_RU_MODE_WORD}`) },
  { mode: 'cancel', kind: 'imperative', re: omcRuRe(`‹(?:выйди|выйдите|выходи)\\s+из\\s+(?:(?:этого|текущего|всех)\\s+)?${OMC_RU_MODE_WORD}`) },
  { mode: 'cancel', kind: 'imperative', re: omcRuRe(`‹${OMC_RU_CANCEL_VERB}\\s+${OMC_RU_MODE_NAMES}›`) },
  { mode: 'cancel', kind: 'imperative', standalone: true, re: omcRuRe('‹отмена›(?=\s*(?:$|[.,!?;:)\n—–-]|(?:пожалуйста|плиз)›))') },

  { mode: 'ralph', kind: 'imperative', re: omcRuRe(`‹${OMC_RU_FINISH_IMP}(?:${OMC_RU_GAP}§){0,4}?${OMC_RU_GAP}${OMC_RU_END_TARGET}`) },
  { mode: 'ralph', kind: 'imperative', re: omcRuRe(`‹${OMC_RU_END_NOUN}(?:\\s+§){0,2}?\\s+${OMC_RU_FINISH_IMP}›`) },
  { mode: 'ralph', kind: 'infinitive', re: omcRuRe(`‹${OMC_RU_FINISH_INF}(?:${OMC_RU_GAP}§){0,4}?${OMC_RU_GAP}${OMC_RU_END_TARGET}`) },
  { mode: 'ralph', kind: 'imperative', re: omcRuRe('‹не\\s+(?:(?:надо|нужно|стоит)\\s+останавливаться|останавливайся|останавливайтесь)›') },
  { mode: 'ralph', kind: 'phrase+imp', re: omcRuRe('‹(?:не\\s+останавливаясь|без\\s+останов\\p{L}*)›') },
  { mode: 'ralph', kind: 'command', ...OMC_RU_COMMAND.victory, re: omcRuRe('‹до\\s+победного›') },
  { mode: 'ralph', kind: 'imperative', re: omcRuRe(`‹доде(?:лай|лывай)(?:те)?${OMC_RU_GAP}все›`) },
  { mode: 'ralph', kind: 'imperative', re: omcRuRe('‹(?:работай|продолжай|продолжи|итерируй|крути|долби|копай|чини|фикси|повторяй|гоняй|дорабатывай)(?:те)?›[^.!?;:\\n…]{0,60}‹пока(?:\\s+§){0,4}?\\s+не›') },
  { mode: 'ralph', kind: 'name', re: omcRuRe('‹ральф\\p{L}*›(?!\\s+лорен)') },

  { mode: 'autopilot', kind: 'command', ...OMC_RU_COMMAND.turnkey, re: omcRuRe(`‹под\\s+ключ›(?!\\s*[\`'"«]|\\s+[\\p{L}\\p{N}-]*[_.$/\\d])`) },
  { mode: 'autopilot', kind: 'phrase+imp', re: omcRuRe(`‹${OMC_RU_WHOLE}(?:\\s+§){0,3}?\\s+${OMC_RU_SELF}›|‹${OMC_RU_SELF}(?:\\s+§){0,3}?\\s+${OMC_RU_WHOLE}›`) },
  { mode: 'autopilot', kind: 'imperative', re: omcRuRe(`‹${OMC_RU_BUILD_IMP}(?:\\s+§){0,3}?\\s+(?:все(?:\\s+§){0,2}?\\s+${OMC_RU_SELF}|${OMC_RU_SELF}(?:\\s+§){0,2}?\\s+все)›|‹все\\s+${OMC_RU_BUILD_IMP}\\s+${OMC_RU_SELF}›`) },
  { mode: 'autopilot', kind: 'phrase+imp', re: omcRuRe('‹на\\s+автопилоте›') },
  { mode: 'autopilot', kind: 'name', re: omcRuRe('‹автопилот\\p{L}*›') },

  { mode: 'deep-interview', kind: 'command', ...OMC_RU_COMMAND.interview, re: omcRuRe('‹(?:(?:уточняющ|глубок)\\p{L}*\\s+интервью|дип[\\s-]?интервью)\\p{L}*›') },
  { mode: 'deep-interview', kind: 'command', ...OMC_RU_COMMAND.interview, re: omcRuRe('‹интервью(?:\\s+§){0,2}?\\s+(?:со\\s+мной|меня)›|‹интервью\\s+по\\s+(?:задач|требовани|фич|тз|техзадани|проект|иде|спек)\\p{L}*›') },
  { mode: 'deep-interview', kind: 'imperative', re: omcRuRe('‹(?:проведи|устрой|начни|сделай|давай)(?:те)?\\s+(?:со\\s+мной|мне)\\s+(?:§\\s+)?интервью›|‹(?:про)?интервьюируй(?:те)?\\s+меня›') },
  {
    mode: 'deep-interview',
    kind: 'imperative',
    re: omcRuRe('‹(?:разбери|разберите|разберем|разбирай|разбирайте|проработай|проработайте|проработаем|обсуди|обсудите|обсудим|уточни|уточните|уточним|продумай|продумайте|продумаем|распиши|распишем|разложи|разложим)›'),
    clause: [
      omcRuRe('‹(?:со\\s+мной|вместе|совместно)›', 'u'),
      omcRuRe('‹(?:задач|требовани|тз|техзадани|фич|иде|спек|постановк|скоуп)\\p{L}*›', 'u'),
    ],
  },

  // «план консенсуса» (genitive) is a plan to reach consensus with someone, not a mode.
  { mode: 'ralplan', kind: 'command', ...OMC_RU_COMMAND.plan, re: omcRuRe(`‹консенсус\\p{L}*[\\s-]+${OMC_RU_PLAN}›|‹${OMC_RU_PLAN}(?:\\s+(?:через|по|на|с|со|в|путем))?\\s+консенсус(?:ом|у|е)?›`) },
  { mode: 'ralplan', kind: 'command', ...OMC_RU_COMMAND.plan, re: omcRuRe(`‹втроем(?:\\s+§){0,3}?\\s+${OMC_RU_PLAN}›|‹${OMC_RU_PLAN}(?:\\s+§){0,3}?\\s+втроем›`) },
  { mode: 'ralplan', kind: 'imperative', re: omcRuRe('‹(?:с|рас)?планируй(?:те)?(?:\\s+§){0,3}?\\s+(?:втроем|консенсусом|через\\s+консенсус)›|‹(?:втроем|консенсусом)\\s+(?:с|рас)?планируй(?:те)?›') },
  { mode: 'ralplan', kind: 'name', re: omcRuRe('‹ралплан\\p{L}*›') },

  { mode: 'ultragoal', kind: 'command', ...OMC_RU_COMMAND.goal, re: omcRuRe('‹(?:больш\\p{L}*\\s+цел\\p{L}*|цел\\p{L}*\\s+на\\s+(?:неделю|месяц|спринт|квартал))›') },
  { mode: 'ultragoal', kind: 'command', ...OMC_RU_COMMAND.goal, re: omcRuRe('‹(?:цел\\p{L}*\\s+на\\s+(?:несколько|пару|много|\\d+|два|три|четыре|пять|шесть|семь)\\s+(?:дн|сут|недел|сесси)\\p{L}*|многоднев\\p{L}*\\s+цел\\p{L}*)›') },
  { mode: 'ultragoal', kind: 'name', re: omcRuRe('‹(?:ультраго[аоу]?л|ультрацел)\\p{L}*›') },
];

const OMC_RU_CLAUSE_BREAK = /[.!?\n…,;:()—–]/u;
const OMC_RU_QUOTED = /«[^»\n]{0,400}»|"[^"\n]{0,400}"|“[^”\n]{0,400}”|„[^“”\n]{0,400}[“”]|'[^'\n]{0,400}'|‘[^’\n]{0,400}’/gu;
const OMC_RU_PARAGRAPH_BREAK = /\n[^\S\n]*\n/gu;
const OMC_RU_MAX_CANDIDATES = 100;
const OMC_RU_NEGATED_BEFORE = /(?:^|[^\p{L}\p{N}_])(?:не|нет|без)(?:\s+(?:надо|нужно|стоит|будем|обязательно|пытайся|старайся|смей|вздумай))?\s+$/u;
// «под ключ не надо», «план втроём не нужен»: negated right after, with no comma.
const OMC_RU_NEGATED_AFTER = /^\s+(?:не\s+(?:надо|нужно|нужен|нужна|нужны|стоит|будем|требуется)|отменяется)(?![\p{L}\p{N}_])/u;
const OMC_RU_MODAL = omcRuRe('‹(?:надо|нужно|необходимо|хочу|хотим|хочется|давай|давайте|попробуй|попробуйте|постарайся|постарайтесь|прошу|требуется|пора|можешь|можете|сможешь|сможете|мог(?:ла|ли)?\\s+бы|важно|главное|задача)›', 'u');
const OMC_RU_ACTIVATION = omcRuRe(`${OMC_RU_NOT_NEGATED}(?:(?:запусти|запускай|включи|включай|вруби|активируй|используй|юзай|стартуй|начни|начинай|подключи|давай)(?:те)?|поехали|го)›`, 'u');
// Require the mode as the verb's object, not e.g. «запусти тесты без ralph».
const OMC_RU_ACTIVATION_PREFIX = `${OMC_RU_ACTIVATION.source}${OMC_RU_GAP}(?:режим\\s+)?`;
const OMC_RU_ACTIVATION_BEFORE = new RegExp(`${OMC_RU_ACTIVATION_PREFIX}$`, 'u');
const OMC_RU_MODE_REFERENCE = omcRuRe(`‹(?:${OMC_RU_MODE_NAMES}|эт(?:от|ого|им|ом)\\s+режим\\p{L}*|как\\s+(?:он|она|оно|это)|(?:использовать|запустить|включить|отменить|выключить|остановить)\\s+его|пользоваться\\s+им)›`, 'u');

// A comparison or embedded how-to can be the task rather than a mode query.
function omcRuIsExplicitTask(afterKeyword) {
  const task = afterKeyword.replace(/^\s*[:：]?\s*/u, '').split('\n', 1)[0];
  return !/[?？]/u.test(task) && !OMC_RU_MODE_REFERENCE.test(task) &&
    (OMC_RU_IMPERATIVE_PATTERN.exec(task)?.index === 0 || /^сравни(?:те)?\s/u.test(task));
}
const OMC_RU_NAME_PREFIX = omcRuRe('‹(?:через|в\\s+режиме|режимом|режим)\\s+$', 'u');

// Quoted spans, found once per prompt: sorted and disjoint, as matchAll returns them.
function omcRuQuotedSpans(text) {
  const spans = [];
  for (const quoted of text.matchAll(OMC_RU_QUOTED)) spans.push([quoted.index, quoted.index + quoted[0].length]);
  return spans;
}

function omcRuIsQuoted(spans, index) {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (index < spans[middle][0]) high = middle - 1;
    else if (index >= spans[middle][1]) low = middle + 1;
    else return true;
  }
  return false;
}

// «напиши» can govern a build task rather than introduce requested text.
const OMC_RU_WRITE_BUILD = omcRuRe('‹напиши(?:те)?(?:\\s+§){0,3}?\\s+(?:приложение|бота|сайт|сервис|код|скрипт|тесты|модуль|проект|программу|лендинг|api)›', 'u');
function omcRuIsRequestedContent(text, index, sentenceFrom, veto) {
  // A semicolon starts an independent instruction («напиши тесты; стоп режим»).
  const start = omcRuWordStart(text, Math.max(0, index - OMC_RU_SPAN_LIMIT));
  const from = start + text.slice(start, index).lastIndexOf(';') + 1;
  const before = text.slice(Math.max(sentenceFrom, from), index);
  if (veto.test(before) && (!OMC_RU_WRITE_BUILD.test(before) || OMC_RU_CONTENT_NOUN.test(before))) return true;
  // Colon-introduced content can span semicolons within the paragraph.
  const window = text.slice(start, index);
  let paragraph = 0;
  for (const blank of window.matchAll(OMC_RU_PARAGRAPH_BREAK)) paragraph = blank.index + blank[0].length;
  const colon = window.lastIndexOf(':');
  return colon >= paragraph && OMC_RU_CONTENT_VETO.test(window.slice(paragraph, colon));
}

function omcRuIsCommand(text, index, end, clause, sentence, trigger) {
  if (trigger.object && trigger.object.test(text.slice(clause.from, clause.to))) return false;
  if (trigger.lead && trigger.lead.test(text.slice(clause.from, index))) return true;
  if (trigger.trail && trigger.trail.test(text.slice(end, clause.to))) return true;
  return OMC_RU_LABEL_LEAD.test(text.slice(sentence.from, index)) &&
    trigger.label.test(text.slice(end, Math.min(text.length, sentence.to + 1)));
}

function omcRuIsActionable(text, index, length, trigger, quoted) {
  const end = index + length;
  if (omcRuIsQuoted(quoted, index)) return false;
  const clause = omcRuSpan(text, index, end, OMC_RU_CLAUSE_BREAK);
  const before = text.slice(clause.from, index);
  if (OMC_RU_NEGATED_BEFORE.test(before) || OMC_RU_NEGATED_AFTER.test(text.slice(end, end + 40))) return false;
  const clauseText = text.slice(clause.from, clause.to);
  if (OMC_RU_INFORMATIONAL_PATTERN.test(clauseText)) return false;
  const sentence = omcRuSpan(text, index, end, OMC_RU_SENTENCE_BREAK);
  const sentenceText = text.slice(sentence.from, sentence.to);
  if (INFORMATIONAL_INTENT_PATTERNS.some((pattern) => pattern.test(sentenceText)) &&
      isInformationalKeywordContext(sentenceText, index - sentence.from, length, text.slice(index, end))) return false;
  if (omcRuIsRequestedContent(text, index, sentence.from, trigger.veto ?? OMC_RU_CONTENT_VETO)) return false;
  const polite = OMC_RU_POLITE_PATTERN.test(sentenceText);
  const isQuestion = text.slice(sentence.to, sentence.to + 2).includes('?');
  if (isQuestion && trigger.kind !== 'imperative' && !polite && !OMC_RU_IMPERATIVE_PATTERN.test(sentenceText)) {
    return false;
  }
  if (trigger.clause && !trigger.clause.every((pattern) => pattern.test(clauseText))) return false;
  if (trigger.standalone && text.slice(clause.from, index).trim() &&
      !OMC_RU_LABEL_LEAD.test(text.slice(clause.from, index))) return false;
  switch (trigger.kind) {
    case 'infinitive': {
      if (!before.trim()) return true;
      const modal = OMC_RU_MODAL.exec(before);
      return !!modal && !OMC_RU_NEGATED_BEFORE.test(before.slice(0, modal.index));
    }
    case 'phrase+imp': {
      const verb = OMC_RU_IMPERATIVE_PATTERN.exec(clauseText);
      return verb ? !OMC_RU_NEGATED_BEFORE.test(clauseText.slice(0, verb.index)) : polite;
    }
    case 'name': {
      const verb = OMC_RU_IMPERATIVE_PATTERN.exec(before);
      const prefix = OMC_RU_NAME_PREFIX.exec(before);
      const negatedPrefix = !!prefix && (
        OMC_RU_NEGATED_BEFORE.test(before.slice(0, prefix.index)) ||
        /(?:^|[^\p{L}\p{N}_])(?:не|нет|без)\s+через(?:\s+режим\p{L}*)?\s+$/u.test(before)
      );
      if (OMC_RU_ACTIVATION_BEFORE.test(before) ||
          (prefix && verb && !OMC_RU_NEGATED_BEFORE.test(before.slice(0, verb.index)) && !negatedPrefix)) return true;
      const suffix = text.slice(end, end + OMC_RU_SPAN_LIMIT);
      if (text.slice(sentence.from, index).trim() || !/^\s*[:,—–]\s*\S/u.test(suffix)) return false;
      const request = suffix.replace(/^\s*[:,—–]\s*/u, '').split('\n', 1)[0];
      return !OMC_RU_INFORMATIONAL_PATTERN.test(request) || omcRuIsExplicitTask(request);
    }
    case 'command':
      return omcRuIsCommand(text, index, end, clause, sentence, trigger);
    default:
      return true;
  }
}

function detectRussianModeTriggers(prompt) {
  if (typeof prompt !== 'string' || !/[а-яё]/u.test(prompt)) return [];
  const text = prompt.replace(/ё/g, 'е');
  const quoted = omcRuQuotedSpans(text);
  const modes = [];
  for (const trigger of OMC_RU_TRIGGERS) {
    if (modes.includes(trigger.mode)) continue;
    let examined = 0;
    for (const match of text.matchAll(trigger.re)) {
      if (omcRuIsActionable(text, match.index, match[0].length, trigger, quoted)) {
        modes.push(trigger.mode);
        break;
      }
      examined += 1;
      if (examined >= OMC_RU_MAX_CANDIDATES) break;
    }
  }
  return modes;
}

const NO_RECALL_NOTE = 'OMC: no-recall: no learned skills for this prompt.';

/** The reason of the `omc: help` block: the forms of the record commands and the session's state. */
function recordHelpReason(offRecord) {
  return [
    'OMC record commands (OMC_OFF_RECORD=1, or OMC_MEMORY=1 with OMC_OFF_RECORD unset). Write one on the first line of a prompt:',
    '- omc: off-record: this session sends nothing out and writes no <remember> entry.',
    '- omc: on-record: this session sends again',
    '- omc: no-recall <prompt>: no learned skills for this prompt',
    '- omc: help: this list',
    `off-record: ${offRecord ? 'yes' : 'no'}`,
    'This prompt was not sent to the model. It stays in the host transcript.',
  ].join('\n');
}

/**
 * The no-recall note joins the single JSON this hook prints, as hookSpecificOutput.additionalContext. Output that is
 * not a JSON object is printed unchanged.
 */
function attachNoRecallNote() {
  const print = console.log.bind(console);
  console.log = (...args) => {
    let output;
    try { output = JSON.parse(args[0]); } catch { output = undefined; }
    if (args.length !== 1 || !output || typeof output !== 'object' || Array.isArray(output)) return print(...args);
    const specific = output.hookSpecificOutput ?? { hookEventName: 'UserPromptSubmit' };
    const existing = specific.additionalContext;
    specific.additionalContext = existing ? `${NO_RECALL_NOTE}\n\n${existing}` : NO_RECALL_NOTE;
    output.hookSpecificOutput = specific;
    return print(JSON.stringify(output));
  };
}

/**
 * Session ownership (OMC_SESSION_OWNERSHIP, scripts/lib/session-owner.mjs). Returns what this hook must say:
 * { block: true, text } for a live other host under enforce; { block: false, text } for a message that goes with the
 * prompt (a live other host under observe, or an owner that could not be probed); null when nothing is said.
 */
function sessionOwnershipNotice(sessionId) {
  const mode = ownershipMode(process.env);
  if (mode === 'off' || !sessionId) return null;
  let verdict;
  try {
    verdict = checkOwner(sessionId, resolveHostPid(process.env));
  } catch {
    verdict = 'unknown';
  }
  if (verdict === 'own' || verdict === 'invalid') return null;
  if (verdict === 'unknown') {
    return { block: false, text: `Session ${sessionId} could not be checked for another running host; this prompt goes on.` };
  }
  return {
    block: mode === 'enforce',
    text: `Session ${sessionId} is in use by another running Claude Code host. Continue it in a new session with: claude --resume ${sessionId} --fork-session`,
  };
}

/** Adds `text` as systemMessage to the single JSON this hook prints (once), as attachJevDeliveryGuardMessage does. */
function attachSystemMessage(text) {
  const print = console.log.bind(console);
  let pending = text;
  console.log = (...args) => {
    if (pending && typeof args[0] === 'string') {
      try {
        const output = JSON.parse(args[0]);
        if (output && typeof output === 'object' && !Array.isArray(output)) {
          output.systemMessage = [output.systemMessage, pending].filter(Boolean).join('\n');
          delete output.suppressOutput;
          args[0] = JSON.stringify(output);
          pending = null;
        }
      } catch { /* not JSON: printed as it is */ }
    }
    print(...args);
  };
}

const ALIAS_FLAG_ON = ['1', 'true', 'on', 'enabled'];

/**
 * Alias warning (src/workflow/alias-resolver.ts, registry in src/workflow/registry.ts). The dist modules load only when
 * OMC_ALIAS_RESOLVER_ENABLED or OMC_WORKFLOW_REGISTRY is 1, true, on or enabled. Each module reads its own variable: 0
 * turns it off. Only a slash command is resolved, by its first word. A name without the oh-my-claudecode: or omc: prefix that
 * the user defined as a command or skill is theirs and gets no warning. An off-record session writes nothing. The state goes
 * to the repository root, the root the rest of this hook uses.
 *
 * No alias in the current table shows a warning: release (no `omc release` command) and psm (kept by the owner) are listed
 * in UNWARNED_ALIASES in alias-resolver.ts. Today the only effect with the variable on is the alias-use counter in the state.
 * The warning path stays for an alias that has a real replacement. A shown warning joins the single JSON this hook prints,
 * as systemMessage, once per session. Any failure leaves the hook unchanged.
 */
async function attachAliasWarning(prompt, sessionId, directory) {
  const flagOn = (name) => ALIAS_FLAG_ON.includes(String(process.env[name] ?? '').trim().toLowerCase());
  if (!flagOn('OMC_ALIAS_RESOLVER_ENABLED') && !flagOn('OMC_WORKFLOW_REGISTRY')) return;
  const token = /^\s*\//.test(prompt) ? prompt.trim().split(/\s+/, 1)[0] : '';
  if (!token) return;
  try {
    const { offRecordEverSync } = await import('./lib/off-record-gate.mjs');
    if (offRecordEverSync(sessionId)) return;
    const worktree = await import('../dist/lib/worktree-paths.js');
    // Same root as resolveDistStateRoot in lib/state-root.mjs, so the alias state sits in the one .omc tree of the repository.
    const root = (process.env.OMC_STATE_DIR ? worktree.getGitTopLevel(directory) : worktree.getWorktreeRoot(directory)) ?? directory;
    const prefixed = /^\/(?:oh-my-claudecode|omc):/i.test(token);
    const bare = token.replace(/^\/(?:(?:oh-my-claudecode|omc):)?/i, '');
    if (!prefixed && userDefinedCommandOrSkill(bare, [directory, root])) return;
    const { resolveWorkflowInputWithWarning } = await import('../dist/workflow/alias-resolver.js');
    const { registryAliasLookup } = await import('../dist/workflow/registry.js');
    const { warningToEmit } = resolveWorkflowInputWithWarning(token, sessionId || undefined, root, registryAliasLookup);
    if (warningToEmit) attachSystemMessage(warningToEmit);
  } catch { /* the warning never breaks the hook */ }
}

/** A value for a message: control characters become spaces and the ends are trimmed. */
function plainText(value) {
  return String(value).replace(/\p{Cc}+/gu, ' ').trim();
}

/**
 * Work refs (opt-in: OMC_WORK_REFS=1). Records the issue or PR number that the prompt names, the one of the checked-out branch, and the
 * one the teleported worktree holding the directory names, for this session. When another live session holds the same number, the user gets one system message per pair; nothing is blocked.
 * An off-record session, and a prompt that is the off-record command, record nothing. The module loads only while the switch is on.
 * Any failure leaves the hook unchanged.
 */
async function attachWorkRefNotice(prompt, sessionId, directory) {
  // The rule of workRefsOn() in lib/work-refs.mjs, checked here so the module is not loaded while the switch is off.
  if (process.env.OMC_WORK_REFS !== '1') return;
  if (!sessionId) return;
  try {
    if (offRecordEverSync(sessionId) || offRecordCommand(prompt)) return;
    const work = await import('./lib/work-refs.mjs');
    const { checkedOutBranch } = await import('./lib/branch-note.mjs');
    const pid = resolveHostPid(process.env);
    const fromPrompt = work.refFromPrompt(prompt);
    const fromBranch = work.refFromBranch(checkedOutBranch(directory)?.branch ?? '');
    // One git call per run, and only when a ref of this prompt or branch has no repository name yet.
    const repo = fromBranch !== null || (fromPrompt !== null && fromPrompt.repo === null) ? work.repoName(directory) : null;
    const asked = [
      fromPrompt && { ...fromPrompt, repo: fromPrompt.repo ?? repo, source: 'prompt' },
      fromBranch && { ...fromBranch, repo, source: 'branch' },
      ...work.worktreeRefsOf(directory),
    ].filter(Boolean);
    if (asked.length === 0) {
      work.touchWorkSession({ sessionId, cwd: directory, pid });
      return;
    }
    const stored = asked.map((ref) => work.recordWorkRef({ sessionId, cwd: directory, pid, ref })).filter(Boolean);
    const conflicts = stored.length === 0 ? [] : work.claimConflicts({ sessionId, refs: stored });
    if (conflicts.length === 0) return;
    const names = await otherSessionNames(new Set(conflicts.map((conflict) => conflict.sessionId)));
    for (const conflict of conflicts) {
      const name = plainText(names.get(conflict.sessionId) ?? conflict.sessionId.slice(0, 8));
      const place = `session "${name}" (${plainText(conflict.cwd)})`;
      attachSystemMessage(conflict.theirIntent === 'work'
        ? `OMC: #${conflict.number} is already being worked on in ${place}. Nothing is blocked.`
        : `OMC: #${conflict.number} also came up in ${place}. Nothing is blocked.`);
    }
  } catch { /* the work refs never break the hook */ }
}

// The names of the sessions in `ids` from `claude agents --json`, read only for a conflict. A session that does not answer in time keeps its id prefix.
async function otherSessionNames(ids) {
  const names = new Map();
  const { readClaudeAgents } = await import('./lib/jev-pool.mjs');
  const read = readClaudeAgents({ env: process.env, timeoutMs: 1500 });
  if (read.error !== undefined) return names;
  for (const row of read.agents) {
    if (row === null || typeof row !== 'object' || !ids.has(row.sessionId)) continue;
    if (typeof row.name === 'string' && row.name.trim() !== '') names.set(row.sessionId, row.name.trim());
  }
  return names;
}

/** True when the user (project or Claude config dir) defined a command or skill with this bare name. */
function userDefinedCommandOrSkill(name, projectRoots) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return false;
  return [...projectRoots.map((root) => join(root, '.claude')), getClaudeConfigDir()].some((base) =>
    existsSync(join(base, 'commands', `${name}.md`)) || existsSync(join(base, 'skills', name, 'SKILL.md')));
}

/**
 * Jev delivery guard (scripts/lib/jev-delivery-guard.mjs). Loaded only when OMC_JEV_GUARD is 1 or
 * true. A message for the user joins the single JSON this hook prints, as systemMessage
 * (suppressOutput would hide it, so it is dropped from that output); it counts as shown only once
 * printed. Any failure leaves the hook unchanged.
 */
async function attachJevDeliveryGuardMessage(data, omcRoot) {
  if (!['1', 'true'].includes(String(process.env.OMC_JEV_GUARD ?? '').trim().toLowerCase())) return;
  try {
    const { promptCheck } = await import('./lib/jev-delivery-guard.mjs');
    let pending = promptCheck(data, { logDir: process.env.OMC_JEV_LOG_DIR || join(omcRoot, 'state', 'jev') });
    if (!pending) return;
    const print = console.log.bind(console);
    console.log = (...args) => {
      let shown = null;
      if (pending && typeof args[0] === 'string') {
        try {
          const output = JSON.parse(args[0]);
          if (output && typeof output === 'object' && !Array.isArray(output)) {
            output.systemMessage = [output.systemMessage, pending.text].filter(Boolean).join('\n');
            delete output.suppressOutput;
            args[0] = JSON.stringify(output);
            shown = pending;
            pending = null;
          }
        } catch { /* not JSON: printed as it is */ }
      }
      print(...args);
      if (shown) {
        try { shown.confirm(); } catch { /* the guard never breaks the hook */ }
      }
    };
  } catch { /* the guard never breaks the hook */ }
}

/**
 * Time envelope (opt-in: OMC_TIME_ENVELOPE=1; the zone comes from OMC_USER_TIMEZONE). The line goes to
 * hookSpecificOutput.additionalContext, the text the model sees. It wraps console.log as the Jev delivery
 * guard does, so both messages land in the one JSON this hook prints. Any failure leaves the hook unchanged.
 */
function attachTimeEnvelope(data, omcRoot) {
  if (process.env.OMC_TIME_ENVELOPE !== '1') return;
  let line;
  try {
    const now = Date.now();
    const stateFile = timeEnvelopeFile(omcRoot, data.session_id || data.sessionId || '');
    const previousMs = stateFile ? readPromptMs(stateFile) : null;
    line = formatTimeEnvelope({ now, timeZone: process.env.OMC_USER_TIMEZONE, previousMs });
    if (stateFile) writePromptMs(stateFile, now);
  } catch { return; }
  const print = console.log.bind(console);
  let added = false;
  console.log = (...args) => {
    if (!added && typeof args[0] === 'string') {
      try {
        const output = JSON.parse(args[0]);
        if (output && typeof output === 'object' && !Array.isArray(output)) {
          addTimeLine(output, line);
          args[0] = JSON.stringify(output);
          added = true;
        }
      } catch { /* not JSON: printed as it is */ }
    }
    print(...args);
  };
}

function addTimeLine(output, line) {
  const specific = output.hookSpecificOutput;
  if (specific && typeof specific === 'object' && !Array.isArray(specific)) {
    specific.additionalContext = typeof specific.additionalContext === 'string' && specific.additionalContext
      ? `${specific.additionalContext}\n${line}`
      : line;
  } else {
    output.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: line };
  }
  delete output.suppressOutput;
}

/**
 * Plan attestation notice (scripts/lib/plan-attestation-guard.mjs). Off unless OMC_PLAN_ATTEST_GUARD is 1: the check returns before
 * it loads anything. The notice joins the single JSON this hook prints, as additionalContext, and is printed on its own when the
 * hook prints nothing else. It counts as told only once printed. Any failure gives no notice.
 */
let finishPlanAttestationNotice = null;

/**
 * `omc: off-record` that recorded nothing (the off-record switch is off, or no session id). The notice joins the single JSON this
 * hook prints, as systemMessage (suppressOutput is dropped so it shows), and is printed on its own when the hook prints
 * nothing else. It is shown once. Returns the function that prints it when nothing else was printed.
 */
const OFF_RECORD_NOT_STARTED = 'omc: off-record did not start: this session still sends as usual. Off-record needs OMC_OFF_RECORD=1 (or OMC_MEMORY=1 with OMC_OFF_RECORD unset) and a session id.';
// A near miss of the command in a session that is already off-record: nothing changes, and the session stays off-record.
const OFF_RECORD_NEAR_MISS_STAYS = 'omc: off-record was not read as the command (the first line must be exactly `omc: off-record`). This session is already off-record and stays so.';
let finishOffRecordNotice = null;

function attachOffRecordNotice(text = OFF_RECORD_NOT_STARTED) {
  const print = console.log.bind(console);
  let pending = text;
  console.log = (...args) => {
    if (pending && typeof args[0] === 'string') {
      let output = null;
      try { output = JSON.parse(args[0]); } catch { output = null; }
      if (output && typeof output === 'object' && !Array.isArray(output)) {
        output.systemMessage = [output.systemMessage, pending].filter(Boolean).join('\n');
        delete output.suppressOutput;
        pending = null;
        args[0] = JSON.stringify(output);
      }
    }
    print(...args);
  };
  return () => {
    if (!pending) return;
    const text = pending;
    pending = null;
    print(JSON.stringify({ continue: true, systemMessage: text }));
  };
}

async function attachPlanAttestationNotice(data, omcRoot) {
  if (process.env.OMC_PLAN_ATTEST_GUARD !== '1') return null;
  try {
    const { planAttestationNotice } = await import('./lib/plan-attestation-guard.mjs');
    let pending = planAttestationNotice(data, omcRoot);
    if (!pending) return null;
    const print = console.log.bind(console);
    console.log = (...args) => {
      let output = null;
      if (pending && typeof args[0] === 'string') {
        try { output = JSON.parse(args[0]); } catch { output = null; }
      }
      if (pending && output && typeof output === 'object' && !Array.isArray(output)) {
        const shown = pending;
        pending = null;
        output.hookSpecificOutput = {
          ...output.hookSpecificOutput,
          hookEventName: 'UserPromptSubmit',
          additionalContext: [output.hookSpecificOutput?.additionalContext, shown.text].filter(Boolean).join('\n'),
        };
        delete output.suppressOutput; // the notice is meant to be seen
        print(JSON.stringify(output));
        shown.confirm();
        return;
      }
      print(...args);
    };
    return () => {
      if (!pending) return;
      const shown = pending;
      pending = null;
      print(JSON.stringify(createHookOutput(shown.text)));
      shown.confirm();
    };
  } catch {
    return null; // the notice never breaks the hook
  }
}

// The skipped paths below never record the off-record switch, so an off-record command must say that it did not start.
const OFF_RECORD_SKIPPED = 'omc: off-record did not start: keyword detection is skipped in this process, so this session still sends as usual.';

async function answerSkipped(fallback) {
  let prompt;
  try { prompt = extractPrompt(await readStdin()); } catch { prompt = undefined; }
  console.log(JSON.stringify(offRecordCommand(prompt) === 'off' || offRecordNearMiss(prompt) ? { continue: true, systemMessage: OFF_RECORD_SKIPPED } : fallback));
}

// Main
// The answers to the questions the agents asked (ask_later, OMC_WISHLIST=1) that are due for the main conversation. Each is
// confirmed once this hook wrote its output (printHookOutput). Loaded only with the switch on.
let askConfirm = null;

function printHookOutput(text) {
  console.log(text);
  // A zero-length write completes after the writes before it, so the answers are confirmed once the output is written. Going through
  // console.log keeps the wrappers that add systemMessage or additionalContext in the output.
  if (askConfirm !== null) process.stdout.write('', () => askConfirm());
}

async function askAnswerNotice(directory, sessionId) {
  if (process.env.OMC_WISHLIST !== '1' || !sessionId) return '';
  try {
    const wishlist = await import('./lib/wishlist.mjs');
    const omcRoot = await resolveOmcStateRoot(wishlist.sharedProjectDir(directory));
    wishlist.reviveSession(omcRoot, sessionId);
    const due = wishlist.takeAskAnswers(omcRoot, { sessionId, agentId: null });
    if (due.length === 0) return '';
    askConfirm = () => wishlist.confirmAskClaims();
    return `[OMC ANSWERS]\n${due.map(wishlist.askAnswerText).join('\n')}\n\n`;
  } catch (error) {
    return `[OMC ANSWERS]\nOMC: the questions cannot be read or handed over (${error?.message ?? error}).\n\n`;
  }
}

// Task-size filter, mirroring getAllKeywordsWithSizeCheck in src/hooks/keyword-detector/index.ts (src/hooks/bridge.ts calls it). It applies only when a raw config file sets
// taskSizeDetection.enabled to true: the project file decides first, then the user file. The classifier is the built module, so
// without dist every prompt passes. A prompt starting with `force:` or `!` passes. A prompt starting with `/` passes too, unless
// OMC_SLASH_SEED_AFTER_FILTERS=1 and the slash is an explicit ralph or autopilot (omc: and oh-my-claudecode: prefixes count).
// quick:, simple: and tiny: classify as small through the module. The text classified has code blocks and inline code removed,
// as the bridge does. A prompt that the Ralph gate redirects is not filtered (see main).
const SLASH_SEED_WORKFLOW_PATTERN = /^\/(?:omc:|oh-my-claudecode:)?(ralph|autopilot)(?=\s|$|:)/i;

// Mirrors removeCodeBlocks in src/hooks/keyword-detector/index.ts: fenced blocks and inline code are dropped before the size count.
function removeCodeBlocksForSize(text) {
  return text.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '').replace(/`[^`]+`/g, '');
}

function taskSizeSettings(directory) {
  const sections = [
    join(directory || process.cwd(), '.claude', 'omc.jsonc'),
    join(getOmcUserConfigDir(), 'claude-omc', 'config.jsonc'),
  ].map((path) => loadJsoncConfig(path)?.taskSizeDetection)
    .filter((section) => section !== null && typeof section === 'object' && !Array.isArray(section));
  const decisive = sections.find((section) => typeof section.enabled === 'boolean');
  if (decisive?.enabled !== true) return null;
  // The user section comes first, so the project section wins key by key.
  return Object.assign({}, ...sections.reverse());
}

// A configured limit must be a finite number of zero or more; anything else keeps the default of DEFAULT_THRESHOLDS.
const taskSizeLimit = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback);

async function loadTaskSizeDetector() {
  try {
    return await import(pathToFileURL(join(_omcRoot, 'dist', 'hooks', 'task-size-detector', 'index.js')).href);
  } catch {
    return null;
  }
}

// Same threshold as STALE_STATE_THRESHOLD_MS in scripts/persistent-mode.mjs.
const TASK_SIZE_STATE_STALE_MS = 2 * 60 * 60 * 1000;

// Mirrors isStaleState in scripts/persistent-mode.mjs: the newest of last_checked_at, updated_at and started_at decides, and a state
// older than the threshold is stale. Workflow states are exempt, as in the Stop hook.
function stateIsLive(state) {
  if (state.workflow) return true;
  const times = [state.last_checked_at, state.updated_at, state.started_at]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .map((value) => new Date(value).getTime())
    .filter(Number.isFinite);
  if (times.length === 0) return false;
  return Date.now() - Math.max(...times) <= TASK_SIZE_STATE_STALE_MS;
}

// True while this session's own state of the mode is active and not stale: the filter never mutes a run that is already going on.
async function modeStateActive(directory, sessionId, name) {
  try {
    if (!sessionId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId)) return false;
    const { readPath } = await resolveSessionStatePathsForHook(directory, name, sessionId);
    const state = JSON.parse(readFileSync(readPath, 'utf8'));
    return state?.active === true && state.session_id === sessionId && stateIsLive(state);
  } catch {
    return false;
  }
}

// The filter for this prompt: { reason, slashName, muted } when a small classification mutes some of the matched modes, otherwise
// null. `muted` holds the matched heavy modes with no active state of this session; slashName is set when the prompt is an explicit
// slash the filter applies to. Fails open.
async function taskSizeFilter(prompt, directory, sessionId, names) {
  try {
    const settings = taskSizeSettings(directory);
    if (!settings || settings.suppressHeavyModesForSmallTasks === false) return null;
    const trimmed = prompt.trim();
    if (RALPH_GATE_BYPASS_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return null;
    const slash = process.env.OMC_SLASH_SEED_AFTER_FILTERS === '1' ? SLASH_SEED_WORKFLOW_PATTERN.exec(trimmed) : null;
    if (trimmed.startsWith('/') && !slash) return null;
    const detector = await loadTaskSizeDetector();
    if (!detector) return null;
    const result = detector.classifyTaskSize(removeCodeBlocksForSize(prompt), {
      smallWordLimit: taskSizeLimit(settings.smallWordLimit, 50),
      largeWordLimit: taskSizeLimit(settings.largeWordLimit, 200),
    });
    if (result.size !== 'small') return null;
    const muted = new Set();
    for (const name of names) {
      if (detector.isHeavyMode(name) && !(await modeStateActive(directory, sessionId, name))) muted.add(name);
    }
    if (muted.size === 0) return null;
    return { reason: result.reason, slashName: slash ? slash[1].toLowerCase() : null, muted };
  } catch {
    return null;
  }
}

// The note for the model. A muted slash still runs as a skill, so its note says that and how to start the mode with its state.
function taskSizeNote(names, reason, slashName) {
  if (slashName) {
    return `[TASK-SIZE: SMALL] /${slashName} runs as a skill, but the hooks did not start the state of ${names.join(', ')}: the prompt is small (${reason}).\n` +
      `The Stop hook does not hold this run. To start it with its state, send the task without the slash, prefixed with \`force:\`, for example \`force: ${slashName} <task>\`.`;
  }
  return `[TASK-SIZE: SMALL] Heavy orchestration mode(s) suppressed: ${names.join(', ')}.\n` +
    `Reason: ${reason}\n` +
    `To run ${names.join(', ')} anyway, prefix the prompt with \`force:\` or \`!\`.`;
}

// Saves the prompt's prerequisites for the runs that start (promptPrerequisites.enabled: true). Fail-open; without the key it writes nothing.
async function startPromptPrerequisites(directory, sessionId, prompt, keywords) {
  try {
    const { activatePromptPrerequisites } = await import('./lib/prompt-prerequisites.mjs');
    await activatePromptPrerequisites({ directory, sessionId, prompt, keywords });
  } catch { /* fail-open: a prerequisite never breaks the hook */ }
}

const REQUIREMENT_NOTICE_MODES = new Set(['ralph', 'autopilot', 'team']);

// Push check (OMC_PUSH_CHECK=1, scripts/lib/push-check.mjs): the texts for a run that must push. It runs only for a push prompt and a
// mode that ends with a push. Its time is the hook deadline less 1.5 s, at most 5 s. Under 1 s it is skipped, and it says so.
const PUSH_CHECK_MODES = new Set(['ralph', 'autopilot', 'ultragoal', 'team']);
const PUSH_CHECK_MAX_MS = 5000;
const PUSH_CHECK_MIN_MS = 1000;
const PUSH_CHECK_ANSWER_MS = 1500;
const PUSH_CHECK_NO_TIME = 'Push check: skipped, there was no time left. Run omc doctor push.';
const PUSH_CHECK_GUARD = 'Push check: in this mode the git guardrail refuses git push from the agent. Push the branch yourself at the end, or start Claude Code with OMC_GIT_GUARDRAILS=0.';

// The push check texts of one run, empty when the check does not apply. A check that ran shows the guardrail text too, whether the push
// worked or not, because the guardrail refuses the push from the agent either way.
async function pushCheckTexts(directory, modes, prompt) {
  if (process.env.OMC_PUSH_CHECK !== '1' || !modes.some(mode => PUSH_CHECK_MODES.has(mode))) return [];
  const { checkPush, pushCheckWarnings, wantsPr, wantsPush } = await import('./lib/push-check.mjs');
  if (!wantsPush(prompt)) return [];
  const deadline = Number(process.env.OMC_HOOK_DEADLINE_MS);
  const timeoutMs = deadline > 0 ? Math.min(PUSH_CHECK_MAX_MS, deadline - Date.now() - PUSH_CHECK_ANSWER_MS) : PUSH_CHECK_MAX_MS;
  if (timeoutMs < PUSH_CHECK_MIN_MS) return [PUSH_CHECK_NO_TIME];
  const result = await checkPush({ cwd: directory, pr: wantsPr(prompt), env: process.env, timeoutMs });
  const texts = pushCheckWarnings(result);
  if (result.push !== 'skipped' && process.env.OMC_GIT_GUARDRAILS !== '0') texts.push(PUSH_CHECK_GUARD);
  return texts;
}

// Notices for the runs that start, as a text for the additionalContext ("" when there is none). Each part has its own try/catch, so a
// failing part is empty and the others still run. The notice is also set as systemMessage and its shown time is recorded per session.
// The push check follows the notice in its own try/catch, and its texts are a block of their own. Never throws.
async function startNotices(directory, sessionId, modes, prompt) {
  const parts = [];
  try {
    if (modes.some(mode => REQUIREMENT_NOTICE_MODES.has(mode))) {
      const { projectRequirementsNotice } = await import('./lib/project-requirements.mjs');
      parts.push(projectRequirementsNotice(directory, process.env, process.platform));
    }
  } catch { /* fail-open: this part is empty */ }
  const notice = parts.filter(Boolean).join('\n');
  let text = '';
  if (notice) {
    attachSystemMessage(notice);
    try {
      if (typeof sessionId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId)) {
        const { recordNotice } = await import('./lib/project-requirements.mjs');
        const { writePath } = await resolveSessionStatePathsForHook(directory, 'requirements-notice', sessionId);
        recordNotice(writePath, notice, Date.now());
      }
    } catch { /* fail-open: the notice is shown again next time */ }
    text = `[OMC CHECK] ${notice} Tell the user this first, before other work.\n\n`;
  }
  try {
    const pushTexts = await pushCheckTexts(directory, modes, prompt);
    if (pushTexts.length > 0) {
      const pushText = pushTexts.join(' ');
      attachSystemMessage(pushText);
      text += `[OMC CHECK] ${pushText} Tell the user this first, before other work.\n\n`;
    }
  } catch { /* fail-open: the push check gives no text */ }
  return text;
}

// Memory history (OMC_MEMORY_HISTORY=1, scripts/lib/memory-history.mjs). The switch is read here, before any module loads, so with the
// switch off no file is loaded. The rule is the one of memoryHistoryOn in that module. Best-effort: a failure never changes the answer,
// and the detached child of a hook writes nothing.
async function recordMemoryHistoryAtPrompt(directory, sessionId) {
  if (process.env.OMC_MEMORY_HISTORY !== '1' || process.env.OMC_HOOK_BACKGROUND_CHILD === '1') return;
  try {
    const { nativeMemoryDir } = await import(new URL('./lib/native-memory-dir.mjs', import.meta.url));
    const memoryDir = nativeMemoryDir(process.env.CLAUDE_PROJECT_DIR || directory);
    if (!memoryDir) return;
    const { recordMemoryChanges } = await import(new URL('./lib/memory-history.mjs', import.meta.url));
    recordMemoryChanges({ memoryDir, sessionId, event: 'prompt' });
  } catch {
    // best-effort: the prompt goes on
  }
}

async function main() {
  // Skip guard: check OMC_SKIP_HOOKS env var (see issue #838)
  const _skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(s => s.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    _skipHooks.includes('keyword-detector')
  ) {
    await answerSkipped({ continue: true });
    return;
  }

  // Renew this session's cache-occupancy record while its owner runs, so a foreign reader does not expire an occupied root after 30 days.
  try {
    if (process.env.CLAUDE_PLUGIN_ROOT) renewCacheOccupancy(process.env.CLAUDE_PLUGIN_ROOT, getClaudeConfigDir());
  } catch { /* occupancy renewal is best-effort */ }

  // Team worker guard: prevent keyword detection inside team workers to avoid
  // infinite spawning loops (worker detects "team" -> invokes team skill -> spawns more workers)
  if (process.env.OMC_TEAM_WORKER) {
    await answerSkipped({ continue: true, suppressOutput: true });
    return;
  }

  try {
    const input = await readStdin();
    if (!input.trim()) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    let data = {};
    try { data = JSON.parse(input); } catch {}
    if (process.env.OMC_HERDR_BRIDGE === '1') await import('./lib/herdr-bridge.mjs').then((m) => m.reportHerdrHook('UserPromptSubmit', data), () => {});
    const directory = data.cwd || data.directory || process.cwd();
    const sessionId = data.session_id || data.sessionId || '';
    // Open questions (OMC_NOTIFY_OUTBOX=1): a new prompt drops the idle notes this session queued. Not part of the recovery switch.
    if (process.env.OMC_NOTIFY_OUTBOX === '1' && typeof sessionId === 'string' && sessionId) {
      try {
        const { dropQueuedIdle } = await import(new URL('./lib/settle-ask.mjs', import.meta.url));
        dropQueuedIdle(sessionId);
      } catch {
        // Advisory: a queued note never blocks a prompt.
      }
    }
    // Turn start for the interrupted-session scan. Gated like recoverEnabled() in lib/session-recover.mjs, so no git probe runs without it.
    if (process.env.OMC_RECOVER === '1') {
      try {
        const { recordTurnStart } = await import(new URL('./lib/session-recover.mjs', import.meta.url));
        recordTurnStart(await resolveOmcStateRoot(directory), sessionId);
      } catch {
        // Advisory: a turn record never blocks a prompt.
      }
    }
    // OpenClaw wake for every prompt (non-blocking; loaded only when OMC_OPENCLAW=1, never awaited).
    if (sessionId && process.env.OMC_OPENCLAW === '1') import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('keyword-detector', { sessionId, projectPath: directory, prompt: process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(data.prompt) : data.prompt }), () => {});
    if (process.env.OMC_KEEP_AWAKE === '1') {
      try {
        const { touchLease, deliverSystemMessage } = await import('./lib/keep-awake.mjs');
        const notice = touchLease(sessionId, 900);
        if (notice) deliverSystemMessage(notice);
      } catch { /* keep-awake never breaks the hook */ }
    }
    const omcRoot = await resolveOmcStateRoot(directory);
    // A new prompt starts a new turn: a run that was kept live by tool calls of the last turn is live only by its state now.
    clearToolActivity(omcRoot, sessionId || undefined);
    // One wish turn per user prompt (OMC_WISHLIST=1). Counted before any early return below.
    if (process.env.OMC_WISHLIST === '1') {
      try { advanceWishTurn(omcRoot); } catch { /* the counter never breaks the hook */ }
    }
    const ownership = sessionOwnershipNotice(sessionId);
    if (ownership?.block) {
      console.log(JSON.stringify({ decision: 'block', reason: ownership.text }));
      return;
    }
    clearDeckEntry(sessionId); // a prompt answers the pending permission, question or idle prompt (Stream Deck entry)
    if (ownership) attachSystemMessage(ownership.text);
    const presence = await presenceHintCheck(join(omcRoot, 'state'), sessionId);
    presenceHintForPrompt = presence.line;
    commitPresenceHintForPrompt = presence.commit;
    await attachJevDeliveryGuardMessage(data, omcRoot);
    attachTimeEnvelope(data, omcRoot);
    // Opt-in plan turn guard (OMC_PLAN_TURN_GUARD=1): records the prompt before the early exits below.
    await recordPromptShape(data);
    finishPlanAttestationNotice = await attachPlanAttestationNotice(data, omcRoot);

    // With OMC_PRIVATE_TAGS=1 the private text is removed once, here, so the workflow state never keeps it.
    let prompt = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(extractPrompt(input)) : extractPrompt(input);
    if (!prompt) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }
    await recordMemoryHistoryAtPrompt(directory, sessionId);
    // A cancel ends this session's prompt prerequisites before any early return below. Without the key there is no state file, and nothing is read.
    try {
      const { endPromptPrerequisitesOnExit } = await import('./lib/prompt-prerequisites.mjs');
      await endPromptPrerequisitesOnExit({ omcRoot, directory, sessionId, prompt });
    } catch { /* fail-open: the exit never breaks the hook */ }
    await attachAliasWarning(prompt, sessionId, directory);
    await attachWorkRefNotice(prompt, sessionId, directory);
    // The off-record switch is written here; the session's later hooks read it. A failed write never breaks the hook.
    const recordCommand = offRecordCommand(prompt);
    // A near miss of the command (`omc: off-record.`) records nothing, so it is said out loud like an off command that recorded nothing.
    if (offRecordNearMiss(prompt)) finishOffRecordNotice = attachOffRecordNotice(offRecordMarkedSync(sessionId) ? OFF_RECORD_NEAR_MISS_STAYS : OFF_RECORD_NOT_STARTED);
    if (recordCommand) {
      let recorded = false;
      try {
        recorded = setOffRecord({ sessionId, offRecord: recordCommand === 'off' });
      } catch {
        // The switch stays as it was.
      }
      // An off-record command that recorded nothing is said out loud: the session would otherwise be taken for private.
      if (recordCommand === 'off' && !recorded) finishOffRecordNotice = attachOffRecordNotice();
    }

    // Record commands act only with the off-record switch (OMC_OFF_RECORD=1, or OMC_MEMORY=1 with OMC_OFF_RECORD unset). `omc: help` blocks the prompt with the list of forms; the host
    // keeps the prompt in its transcript. `omc: no-recall` adds a note to this hook's output and the prompt goes on.
    const recordSwitch = offRecordSwitchOn() ? parseRecordSwitch(prompt) : { command: null, rest: '' };
    if (recordSwitch.command === 'help') {
      const offRecord = offRecordMarkedSync(sessionId);
      console.log(JSON.stringify({
        decision: 'block',
        reason: recordHelpReason(offRecord),
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
      }));
      return;
    }
    if (recordSwitch.command === 'no-recall') {
      attachNoRecallNote();
      // The rest of the prompt is what the detectors read, so its own prefixes (quick:, force:, !, /ralplan) count from its start.
      prompt = recordSwitch.rest;
    }

    // Automatic checkpoints (on in a git repository unless OMC_AUTO_CHECKPOINT=0) and turn commits (OMC_AUTO_COMMIT=1): start the turn. Fail-open.
    const { autoCheckpointsOn } = await import('./lib/auto-checkpoint-switch.mjs');
    if (autoCheckpointsOn(directory) || process.env.OMC_AUTO_COMMIT === '1') {
      try {
        const { onTurn } = await import('./lib/auto-checkpoint.mjs');
        await onTurn({ sessionId, prompt, cwd: directory, stateDir: join(omcRoot, 'state') });
      } catch { /* fail-open */ }
    }

    // Session journal (OMC_COMPACT_STATE=1): the prompt the user typed, unless it is not the user's words (see session-journal.mjs).
    if (process.env.OMC_COMPACT_STATE === '1') {
      try {
        (await import('./lib/session-journal.mjs')).recordPrompt(omcRoot, sessionId, data.agent_id || data.agentId, prompt);
      } catch { /* never breaks the hook */ }
    }

    // Strip pasted system-echo blocks BEFORE any mode-keyword dispatch runs.
    // This covers both the hasActionableKeyword() call sites AND alternative
    // matchers (e.g. isAntiSlopCleanupRequest) that bypass it. The helper
    // inside hasActionableKeyword also strips defensively, which stays as
    // belt-and-suspenders.
    const cleanPrompt = stripSystemEchoes(
      sanitizeForKeywordDetection(prompt).toLowerCase(),
    );

    // Knowledge Work context (OMC_KNOWLEDGE_MODE=1): a note for document work, given once per session and context change.
    // It is computed before the early-return paths (named workflows, explicit ralplan, team and ralph follow-ups), which
    // include it in their output; its seen record is committed only when that output is emitted. A retired or /ask prompt
    // gets no output from this hook and is not counted, so it writes no record.
    let workContextNoteText = '';
    let commitWorkContextNote = () => {};
    if (process.env.OMC_KNOWLEDGE_MODE === '1' && !isRetiredSlashInvocation(prompt) && !isExplicitAskSlashInvocation(prompt)) {
      const workContext = detectWorkContext({
        prompt: cleanPrompt,
        files: () => scanProjectFiles(projectScanDirectory(directory)),
        state: readWorkContextMode(omcRoot),
      });
      const safeSessionId = sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId) ? sessionId : '';
      let seenPaths = null;
      if (safeSessionId) {
        try {
          seenPaths = await resolveSessionStatePathsForHook(directory, 'work-context', safeSessionId, { fileName: 'work-context-seen.json' });
        } catch {
          // The hook fails open: without paths the note may repeat, which is bounded by the block size.
        }
      }
      const workContextNote = workContextNoteFor(seenPaths, workContext);
      workContextNoteText = workContextNote.text;
      commitWorkContextNote = workContextNote.commit;
    }

    // Channel stream (OMC_CHANNEL_STREAM): the turn starts; the reply daemon draws its progress draft from these rows.
    if (process.env.OMC_CHANNEL_STREAM) {
      try {
        (await import('./lib/progress-draft.mjs')).recordChannelStreamRow('UserPromptSubmit', data, directory);
      } catch { /* never breaks the hook */ }
    }

    // Named profiles are an explicit command surface. Handle them before generic
    // autopilot keyword activation so only a complete, validated state is written.
    const workflowInvocation = parseWorkflowInvocation(prompt);
    if (workflowInvocation.kind === 'invalid-explicit-workflow-invocation') {
      console.log(JSON.stringify(createHookOutput(
        `[AUTOPILOT WORKFLOW ERROR] ${workflowInvocation.error} No autopilot state was activated.`
      )));
      return;
    }
    if (workflowInvocation.kind === 'valid' && keywordSkillOff('autopilot', directory)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }
    if (workflowInvocation.kind === 'valid') {
      try {
        if (!isWorkflowRuntimeSupported()) throw new Error('named autopilot workflow profiles require Linux with flock');
        const resumedPrompt = resumeWorkflowProfile(directory, sessionId, workflowInvocation.workflowName, omcRoot);
        if (resumedPrompt === false) throw new Error('workflow_descriptor_integrity_failed');
        if (resumedPrompt) {
          // A paused named run is active again: it saves the prompt's prerequisites as a new start does.
          await startPromptPrerequisites(directory, sessionId, prompt, ['autopilot']);
          const requirementsNotice = await startNotices(directory, sessionId, ['autopilot'], prompt);
          commitWorkContextNote();
          console.log(JSON.stringify(createHookOutput(requirementsNotice + workContextNoteText + resumedPrompt)));
          return;
        }
        const workflow = selectWorkflowProfile(directory, workflowInvocation.workflowName);
        const stagePrompt = activateWorkflowProfile(directory, sessionId, workflowInvocation.task, workflow, omcRoot, data.transcript_path || data.transcriptPath);
        if (!stagePrompt) {
          throw new Error('Could not persist workflow state.');
        }
        // A new named autopilot run starts here, so it saves the prompt's prerequisites.
        await startPromptPrerequisites(directory, sessionId, prompt, ['autopilot']);
        const requirementsNotice = await startNotices(directory, sessionId, ['autopilot'], prompt);
        commitWorkContextNote();
        console.log(JSON.stringify(createHookOutput(requirementsNotice + workContextNoteText + stagePrompt)));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Workflow activation failed.';
        console.log(JSON.stringify(createHookOutput(
          `[AUTOPILOT WORKFLOW ERROR] ${message} No autopilot state was activated.`
        )));
      }
      return;
    }

    if (isRetiredSlashInvocation(prompt)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    // `/ask <provider> ...` delegates the remainder of the prompt to an
    // advisor process. Magic keywords inside that delegated payload must not
    // activate modes in the current Claude Code session.
    if (isExplicitAskSlashInvocation(prompt)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    if (isExplicitRalplanSlashInvocation(prompt) && keywordSkillOff('ralplan', directory)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }
    if (isExplicitRalplanSlashInvocation(prompt)) {
      const activationError = activateRalplanStartupState(directory, prompt, sessionId, omcRoot);
      if (activationError) {
        commitWorkContextNote();
        console.log(JSON.stringify(createHookOutput(
          workContextNoteText + `[OMC STATE ERROR] ${activationError} No ralplan state was activated.`,
        )));
        return;
      }
      // The explicit /ralplan run is started here, so it saves the prompt's prerequisites like the keyword path does.
      await startPromptPrerequisites(directory, sessionId, prompt, ['ralplan']);
      commitWorkContextNote();
      // The explicit slash form returns here, before the keyword path, so its gate line is added here too.
      const ralplanGate = knowledgeGateLine(['ralplan'], cleanPrompt, directory, omcRoot);
      console.log(JSON.stringify(createHookOutput(
        workContextNoteText +
        (ralplanGate ? `[OMC CONTEXT: knowledge]\n${ralplanGate}\n\n` : '') +
        `[RALPLAN INIT]\n` +
        `Explicit /ralplan invoke detected during UserPromptSubmit.\n` +
        `ralplan state has been initialized immediately and marked awaiting confirmation so the stop hook will not block this startup path.\n\n` +
        replanHintsBlockFor(omcRoot) +
        createSkillInvocation('ralplan', prompt, '', directory)
      )));
      return;
    }

    // Collect all matching keywords
    const matches = [];

    // Cancel keywords
    if (hasActionableKeyword(cleanPrompt, /\b(cancelomc|stopomc)\b/i)) {
      matches.push({ name: 'cancel', args: '' });
    }

    // Ralph keywords
    if (hasActionableRalphKeyword(cleanPrompt, /\b(ralph)\b|(랄프)(?!로렌)|(ラルフ)(?!・?ローレン)/i)) {
      matches.push({ name: 'ralph', args: '' });
    }

    // Autopilot keywords
    // "autonomous" intentionally excluded — it is too common in technical and
    // research prose (e.g. "autonomous driving", "autonomous agent") to be a
    // reliable trigger. Aligns with src/hooks/keyword-detector/index.ts and
    // templates/hooks/keyword-detector.mjs, which already exclude it.
    if (hasActionableAutopilotKeyword(cleanPrompt, /\b(autopilot|auto pilot|auto-pilot|full auto|fullsend)\b/i) ||
        hasActionableKeyword(cleanPrompt, /(오토파일럿)|(オートパイロット)/i) ||
        hasActionableAutopilotKeyword(cleanPrompt, /\b(build|create|make)\s+me\s+(an?\s+)?(app|feature|project|tool|plugin|website|api|server|cli|script|system|service|dashboard|bot|extension)\b/i) ||
        hasActionableAutopilotKeyword(cleanPrompt, /\bi\s+want\s+a\s+(app|feature|project|tool|plugin|website|api|server|cli|script|system|service|dashboard|bot|extension)\b/i) ||
        hasActionableAutopilotKeyword(cleanPrompt, /\bi\s+want\s+an\s+(app|feature|project|tool|plugin|website|api|server|cli|script|system|service|dashboard|bot|extension)\b/i)) {
      matches.push({ name: 'autopilot', args: '' });
    }

    // Ultragoal keywords
    if (hasExplicitActionableKeyword(cleanPrompt, /\b(ultragoal)\b/i)) {
      matches.push({ name: 'ultragoal', args: '' });
    }

    // Ultrapilot keywords removed — routed to team which is now explicit-only (/team).

    // Team keyword detection removed — team mode is now explicit-only via /team skill.
    // This prevents infinite spawning when Claude workers receive prompts containing "team".

    // Ralplan keyword
    if (hasActionableRalplanKeyword(cleanPrompt, /\b(ralplan)\b|(랄플랜)|(ラルプラン)/i)) {
      matches.push({ name: 'ralplan', args: '' });
    }

    // Deep interview keywords
    if (hasActionableKeyword(cleanPrompt, /\b(deep[\s-]interview|ouroboros)\b|(딥인터뷰)|(ディープインタビュー)/i)) {
      matches.push({ name: 'deep-interview', args: '' });
    }

    // AI slop cleanup keywords
    if (isAntiSlopCleanupRequest(cleanPrompt)) {
      matches.push({ name: 'ai-slop-cleaner', args: '' });
    }

    // TDD keywords
    if (hasActionableKeyword(cleanPrompt, /\b(tdd)\b|(테스트\s?퍼스트)|(テスト\s?ファースト)/i) ||
        hasActionableKeyword(cleanPrompt, /\btest\s+first\b/i) ||
        hasActionableKeyword(cleanPrompt, /\bred\s+green\b/i)) {
      matches.push({ name: 'tdd', args: '' });
    }

    // Code review keywords — skip when the prompt is echoed review-instruction text
    if (!isReviewSeedContext(cleanPrompt) &&
        hasActionableKeyword(cleanPrompt, /\b(code\s+review|review\s+code)\b|(코드\s?리뷰)(?!어)|(コード\s?レビュー)(?!ア)/i)) {
      matches.push({ name: 'code-review', args: '' });
    }

    // Security review keywords — skip when the prompt is echoed review-instruction text
    if (!isReviewSeedContext(cleanPrompt) &&
        hasActionableKeyword(cleanPrompt, /\b(security\s+review|review\s+security)\b|(보안\s?리뷰)(?!어)|(セキュリティ[ー]?\s?レビュー)(?!ア)/i)) {
      matches.push({ name: 'security-review', args: '' });
    }

    // Deepsearch keywords
    if (hasActionableKeyword(cleanPrompt, /\b(deepsearch)\b|(딥\s?서치)|(ディープ\s?サーチ)/i) ||
        hasActionableKeyword(cleanPrompt, /\bsearch\s+(the\s+)?(codebase|code|files?|project)\b/i) ||
        hasActionableKeyword(cleanPrompt, /\bfind\s+(in\s+)?(codebase|code|all\s+files?)\b/i)) {
      matches.push({ name: 'deepsearch', args: '' });
    }

    // Analyze keywords
    if (hasActionableKeyword(cleanPrompt, /\b(deep[\s-]?analyze|deepanalyze)\b|(딥\s?분석)|(ディープ\s?アナライズ)/i)) {
      matches.push({ name: 'analyze', args: '' });
    }

    // Custom magicKeywords words join the built-in trigger of their mode. Code blocks and inline code do not count,
    // as in src/features/magic-keywords.ts. keywordDetector.disabled still applies below, by mode name.
    const customMagicKeywords = loadCustomMagicKeywords(directory);
    const customPromptText = cleanPrompt.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]+`/g, ' ');
    for (const [category, name] of [['search', 'deepsearch'], ['analyze', 'analyze'], ['ultrathink', 'ultrathink']]) {
      const pattern = customMagicKeywordPattern(customMagicKeywords[category]);
      if (pattern && hasActionableKeyword(customPromptText, pattern)) {
        matches.push({ name, args: '' });
      }
    }

    // Wiki keywords
    if (hasActionableKeyword(cleanPrompt, /\b(wiki(?:\s+(?:this|add|lint|query))?)\b/i)) {
      matches.push({ name: 'wiki', args: '' });
    }

    // Russian mode triggers; the English ones above stay as they are.
    for (const name of detectRussianModeTriggers(cleanPrompt)) {
      matches.push({ name, args: '' });
    }

    // Drop user-disabled keywords, then dedupe before conflict resolution.
    // This chokepoint covers both magic-keyword and mode-injection keywords.
    const disabledKeywords = loadDisabledKeywords(directory);
    const seen = new Set();
    const uniqueMatches = [];
    for (const m of matches) {
      if (disabledKeywords.has(m.name)) {
        continue;
      }
      if (!seen.has(m.name)) {
        seen.add(m.name);
        uniqueMatches.push(m);
      }
    }

    // The task-size filter decides on the matched keywords; a muted mode starts nothing, and that includes its prerequisites (below).
    const sizeFilter = await taskSizeFilter(prompt, directory, sessionId, uniqueMatches.map((m) => m.name));
    // Resolve conflicts
    let resolved = resolveConflicts(uniqueMatches);
    if (NO_IMPLEMENT_PATTERN.test(cleanPrompt) && !/^\s*\//.test(prompt)) {
      resolved = resolved.filter((m) => !CODE_EDITING_SKILLS.has(m.name));
    }
    resolved = resolved.filter((m) => !keywordSkillOff(m.name, directory));

    const hookNotes = [];
    const hookNoteCommits = [];
    const commitHookNotes = () => {
      for (const commit of hookNoteCommits) commit();
    };

    if (workContextNoteText) {
      hookNotes.push(workContextNoteText);
      hookNoteCommits.push(commitWorkContextNote);
    }

    // RALPLAN gate (issue #997), applied as in the TypeScript bridge: an underspecified
    // ralph prompt is redirected to ralplan.
    const ralphGated = applyRalphRalplanGate(resolved, sanitizeForRalplanGate(prompt), disabledKeywords.has('ralplan') || keywordSkillOff('ralplan', directory));
    if (ralphGated) {
      resolved = ralphGated.matches;
      hookNotes.push(`${ralphGated.note}\n\n`);
    }
    // The task-size filter stands after the Ralph gate: a gated prompt keeps what the gate made of it.
    if (!ralphGated && sizeFilter) {
      const dropped = resolved.map((m) => m.name).filter((name) => sizeFilter.muted.has(name));
      if (dropped.length > 0) {
        resolved = resolved.filter((m) => !sizeFilter.muted.has(m.name));
        const note = taskSizeNote(dropped, sizeFilter.reason, sizeFilter.slashName);
        hookNotes.push(`${note}\n\n`);
        // A muted slash still runs as a skill, so the user is told here too; the note above tells the model the same.
        if (sizeFilter.slashName) attachSystemMessage(note);
      }
    }

    // Import flow tracer once (best-effort)
    let tracer = null;
    try { tracer = await import('../dist/hooks/subagent-tracker/flow-tracer.js'); } catch { /* silent */ }

    // Import follow-up planner modules (best-effort — requires npm run build)
    let followupPlanner = null;
    let planningArtifacts = null;
    try {
      followupPlanner = await import('../dist/team/followup-planner.js');
      planningArtifacts = await import('../dist/planning/artifacts.js');
    } catch { /* silent — dist/ may not exist yet */ }

    // Check for approved follow-up shortcut: bypass ralplan gate when a prior ralplan
    // cycle completed and left an approved plan with a launch hint.
    if (followupPlanner && planningArtifacts) {
      // Detect if ralplan state exists (was recently active) — serves as "prior skill = ralplan" signal
      const ralplanStatePaths = sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId)
        ? [
            join(omcRoot, 'state', 'sessions', sessionId, 'ralplan-state.json'),
            join(directory, '.omx', 'state', 'sessions', sessionId, 'ralplan-state.json'),
          ]
        : [
            join(omcRoot, 'state', 'ralplan-state.json'),
            join(directory, '.omx', 'state', 'ralplan-state.json'),
          ];
      const ralplanState = readRalplanFollowupState(ralplanStatePaths, sessionId);
      const ralplanTerminal = isRalplanFollowupTerminal(ralplanState);

      if (ralplanState) {
        const artifacts = planningArtifacts.readPlanningArtifacts(directory);
        const planningComplete = planningArtifacts.isPlanningComplete(artifacts);
        const teamHint = planningArtifacts.readApprovedExecutionLaunchHint?.(directory, 'team');
        const ralphHint = planningArtifacts.readApprovedExecutionLaunchHint?.(directory, 'ralph');

        const isTeamFollowup = followupPlanner.isApprovedExecutionFollowupShortcut('team', prompt, {
          planningComplete,
          priorSkill: 'ralplan',
          ralplanTerminal,
          approvedExecutionLaunchHint: Boolean(teamHint),
        });
        const isRalphFollowup = followupPlanner.isApprovedExecutionFollowupShortcut('ralph', prompt, {
          planningComplete,
          priorSkill: 'ralplan',
          ralplanTerminal,
          approvedExecutionLaunchHint: Boolean(ralphHint),
        });

        if (isTeamFollowup && !keywordSkillOff('team', directory)) {
          const requirementsNotice = await startNotices(directory, sessionId, ['team'], prompt);
          commitWorkContextNote();
          console.log(JSON.stringify(createHookOutput(requirementsNotice + workContextNoteText + createSkillInvocation('team', prompt, '', directory))));
          return;
        }
        if (isRalphFollowup && !keywordSkillOff('ralph', directory)) {
          const requirementsNotice = await startNotices(directory, sessionId, ['ralph'], prompt);
          commitWorkContextNote();
          console.log(JSON.stringify(createHookOutput(requirementsNotice + workContextNoteText + createSkillInvocation('ralph', prompt, '', directory))));
          return;
        }

        const isShortTeamRequest = followupPlanner.isShortTeamFollowupRequest?.(prompt) === true;
        const isShortRalphRequest = followupPlanner.isShortRalphFollowupRequest?.(prompt) === true;
        if (isShortTeamRequest || isShortRalphRequest) {
          // A compact continuation can echo the saved plan and a terse lane hint.
          // Unless the ralplan state is terminal and a launch hint is present,
          // keep ralplan read-only instead of falling through to generic ralph.
          console.log(JSON.stringify({ continue: true, suppressOutput: true }));
          return;
        }
      }
    }

    const listNotes = await taskListPromptNotes(data, prompt, { keywords: resolved.length, omcRoot });

    // Nothing left to act on (no keywords, or all opted out) - pass through.
    // Keep this after approved follow-up handling so short post-ralplan
    // prompts like "team" can launch the approved execution path even
    // though generic team keyword auto-detection is disabled.
    // @alias mentions of project references (OMC_REFERENCES=1). They are added on the keyword and pass-through paths below;
    // the workflow-stage, ralplan and approved follow-up outputs above return earlier and do not carry them.
    const referenceNotes = referenceMentionNotes(prompt, directory);
    if (resolved.length === 0) {
      // An explicit /team starts the team skill without a keyword: its requires notice goes with this answer.
      if (isExplicitTeamSlashInvocation(prompt) && !keywordSkillOff('team', directory)) {
        const requirementsNotice = await startNotices(directory, sessionId, ['team'], prompt);
        if (requirementsNotice) hookNotes.push(requirementsNotice);
      }
      // Stage hint (OMC_STAGE_HINTS=1): one line naming the skill that fits a plain prompt, once per session and skill.
      // It needs a valid session id to record the shown skills. A failure gives no hint and leaves the output as it is.
      const stageSessionId = sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId) ? sessionId : undefined;
      // A prompt that no stage rule of either work context matches gets no hint, so the state path and the work context
      // (which may scan the project tree) are not needed for it.
      const stageRuleCouldMatch = ['dev', 'knowledge'].some((context) => suggestStageSkill({ prompt: cleanPrompt, context }) !== null);
      if (process.env.OMC_STAGE_HINTS === '1' && stageSessionId && stageRuleCouldMatch) {
        try {
          const { writePath } = await resolveSessionStatePathsForHook(directory, 'stage-hints', stageSessionId);
          const stageContext = detectWorkContext({
            prompt: cleanPrompt,
            files: () => scanProjectFiles(projectScanDirectory(directory)),
            state: readWorkContextMode(omcRoot),
          }).context;
          const stageNote = stageHintNoteFor(writePath, { prompt: cleanPrompt, context: stageContext });
          if (stageNote) hookNotes.push(stageNote);
        } catch {
          // Fail open: the prompt gets no stage hint.
        }
      }
      const idleQuota = quotaHorizonNote({ omcRoot, sessionId });
      // This branch ends the prompt before the claim below, so the PR watch events are claimed here too.
      const watchText = await prWatchInboxText(data);
      const idleAskNotes = await askAnswerNotice(directory, sessionId);
      const notes = [watchText, idleQuota ? `${idleQuota.text}\n\n` : '', listNotes.text, ...hookNotes, referenceNotes, idleAskNotes].filter(Boolean);
      if (listNotes.text) listNotes.commit();
      printHookOutput(JSON.stringify(notes.length > 0 || presenceHintForPrompt
        ? createHookOutput(notes.join(''))
        : { continue: true, suppressOutput: true }));
      idleQuota?.commit();
      commitHookNotes();
      return;
    }

    // Record detected keywords to flow trace
    if (tracer) {
      for (const match of resolved) {
        try { tracer.recordKeywordDetected(directory, sessionId, match.name); } catch { /* silent */ }
      }
    }

    // Route cancellation without mutating state; the cancel workflow commits the primary mode first.
    if (resolved.length > 0 && resolved[0].name === 'cancel') {
      console.log(JSON.stringify(createHookOutput(createSkillInvocation('cancel', prompt, '', directory))));
      return;
    }

    // Activate states for modes that need them (team removed — explicit-only via /team skill)
    // A prompt that sanitizes to the pasted-echo sentinel has no recoverable
    // user request, so a state armed from it can never be attributed or
    // confirmed and would block every Stop after the confirmation TTL (#4250).
    const isPastedEchoPrompt = sanitizePromptForState(prompt) === PASTED_ECHO_PROMPT_SENTINEL;
    const stateModes = isPastedEchoPrompt
      ? []
      : resolved.filter(m => ['ralph', 'ultragoal', 'autopilot', 'ralplan'].includes(m.name));
    const activatedModes = [];
    for (const mode of stateModes) {
      const activationError = await activateState(directory, prompt, mode.name, sessionId, {
        // Only a slash command at the start of the raw prompt counts as the user's
        // confirmation; the sanitized prompt is not used, which would make a command
        // that follows inline code look leading.
        // A mention inside prose keeps the awaiting-confirmation window.
        confirmedBySlash: mode.name === 'ralph' &&
          isExplicitRalphSlashInvocation(prompt),
      });
      if (activationError === 'workflow_descriptor_integrity_failed') {
        console.log(JSON.stringify(createHookOutput('workflow_descriptor_integrity_failed')));
        return;
      }
      if (activationError === 'state_not_written') continue;
      if (activationError) {
        console.log(JSON.stringify(createHookOutput(
          hookNotes.join('') + `[OMC STATE ERROR] ${activationError} No ${mode.name} state was activated.`,
        )));
        commitHookNotes();
        return;
      }
      activatedModes.push(mode.name);
    }

    // The prompt's prerequisites are saved only for the runs whose state the loop above has written, so the state of the run exists when the
    // first tool call is checked. A mode whose state was kept (a named workflow run) starts nothing. A ralph the gate redirected or the size
    // filter dropped is not in stateModes and starts nothing either.
    await startPromptPrerequisites(directory, sessionId, prompt, activatedModes);
    // The requires notice for the modes that started, and for an explicit /team.
    const noticeModes = isExplicitTeamSlashInvocation(prompt) && !keywordSkillOff('team', directory) ? [...activatedModes, 'team'] : activatedModes;
    const requirementsNotice = await startNotices(directory, sessionId, noticeModes, prompt);
    if (requirementsNotice) hookNotes.push(requirementsNotice);

    // Record mode changes to flow trace
    if (tracer) {
      for (const mode of stateModes) {
        try { tracer.recordModeChange(directory, sessionId, 'none', mode.name); } catch { /* silent */ }
      }
    }

    // PR watch events pending for this session go first. A prompt with no keyword returned above, with its own claim.
    const prWatchText = await prWatchInboxText(data);
    // The quota horizon follows; it is recorded as sent only after the answer that carries it is printed.
    const quota = quotaHorizonNote({ omcRoot, sessionId });
    const askNotes = await askAnswerNotice(directory, sessionId);
    const additionalContextParts = [prWatchText, quota ? `${quota.text}\n\n` : '', listNotes.text, ...hookNotes, referenceNotes, askNotes].filter(Boolean);
    if (resolved.some(m => m.name === 'ralplan')) {
      const replanBlock = replanHintsBlockFor(omcRoot);
      if (replanBlock) additionalContextParts.push(replanBlock);
    }
    for (const [keywordName, message] of MODE_MESSAGE_KEYWORDS) {
      const index = resolved.findIndex(m => m.name === keywordName);
      if (index !== -1) {
        resolved.splice(index, 1);
        additionalContextParts.push(message);
      }
    }

    const transcriptPath = data.transcript_path || data.transcriptPath || '';
    if (resolved.length === 0 && additionalContextParts.length > 0) {
      if (listNotes.text) listNotes.commit();
      const fresh = undeliveredParts(additionalContextParts, transcriptPath, 'UserPromptSubmit');
      printHookOutput(JSON.stringify(fresh.length > 0
        ? createHookOutput(fresh.join(''))
        : { continue: true, suppressOutput: true }));
      quota?.commit();
      commitHookNotes();
      return;
    }

    // Quality gate for knowledge work (OMC_KNOWLEDGE_GATES=1): a workflow started on document work names its completion
    // criteria (knowledgeGateLine).
    const gate = knowledgeGateLine(resolved.map((match) => match.name), cleanPrompt, directory, omcRoot);
    if (gate) additionalContextParts.push(`[OMC CONTEXT: knowledge]\n${gate}\n\n`);

    if (resolved.length > 0) {
      additionalContextParts.push(createMultiSkillInvocation(resolved, prompt, directory));
    }

    if (additionalContextParts.length > 0) {
      if (listNotes.text) listNotes.commit();
      const fresh = undeliveredParts(additionalContextParts, transcriptPath, 'UserPromptSubmit');
      printHookOutput(JSON.stringify(fresh.length > 0
        ? createHookOutput(fresh.join(''))
        : { continue: true, suppressOutput: true }));
      quota?.commit();
      commitHookNotes();
      return;
    }
  } catch (error) {
    // On any error, allow continuation
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
  }
}

main().then(() => {
  finishOffRecordNotice?.();
  finishPlanAttestationNotice?.();
});
