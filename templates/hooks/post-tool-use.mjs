#!/usr/bin/env node
// OMC Post-Tool-Use Hook (Node.js)
// Processes <remember> tags from Task/Agent subagent output
// Saves to .omc/notepad.md for compaction-resilient memory

import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { scanConflictLines } from './lib/conflict-scan.mjs';
import { isToolGroupEnabled } from './lib/tool-groups.mjs';
import { escapeIdentifier } from './lib/context-text-sanitize.mjs';
import { MASKED_WRITE_WARNING, redactToolResponse } from './lib/tool-output-redact.mjs';
import { existsSync, readFileSync, mkdirSync, writeFileSync, unlinkSync, statSync } from 'fs';
import { join, dirname, isAbsolute } from 'path';
import { homedir } from 'os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'url';

hardenWindowsExeSearch();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Dynamic imports for shared modules (use pathToFileURL for Windows compatibility, #524)
const { readStdin } = await import(pathToFileURL(join(__dirname, 'lib', 'stdin.mjs')).href);
const { atomicWriteFileSync } = await import(pathToFileURL(join(__dirname, 'lib', 'atomic-write.mjs')).href);
const { resolveSessionStatePathsForHook, resolveOmcStateRoot } = await import(pathToFileURL(join(__dirname, 'lib', 'state-root.mjs')).href);
const { memoryOmcRoot } = await import(pathToFileURL(join(__dirname, 'lib', 'memory-root.mjs')).href);
const { memorySwitch } = createRequire(import.meta.url)('./lib/memory-switch.cjs');
const { clearFailureSeriesOnSuccess } = await import(pathToFileURL(join(__dirname, 'lib', 'jev-failure-series.mjs')).href);
const { offRecordMarkedSync } = await import(pathToFileURL(join(__dirname, 'lib', 'off-record-gate.mjs')).href);

// The stored secret values (secret-literals.mjs, read the way the PostToolUse verifier reads them). Without the file, with the store
// empty or with the secrets group off, nothing is masked and the hook answers as it always did. With the group on and no usable
// module, this throws and the caller withholds the result.
async function loadSecretMask() {
  try {
    const { loadSecretLiterals, maskStoredSecretsIn } = await import(pathToFileURL(join(__dirname, 'lib', 'secret-literals.mjs')).href);
    const { literals, notice } = loadSecretLiterals();
    return { literals, notice, mask: (value) => maskStoredSecretsIn(value, literals) };
  } catch (error) {
    if (isToolGroupEnabled('secrets', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) throw error;
    return { literals: [], notice: '', mask: (value) => value };
  }
}

// Text that replaces a result stored secrets could not be masked out of. Same shape as replacementShape: an MCP result takes a content list.
const SECRET_MASK_WITHHELD = 'Tool output withheld: it cannot be masked for stored secrets, so it is not passed on. Run "omc update" or reinstall OMC to fix it.';

function withheldShape(toolName) {
  const isMcp = typeof toolName === 'string' && toolName.startsWith('mcp__');
  return isMcp ? [{ type: 'text', text: SECRET_MASK_WITHHELD }] : SECRET_MASK_WITHHELD;
}


// Writes the answer. A masked result goes out as hookSpecificOutput.updatedToolOutput, the field the verifier uses; a store that cannot be
// read goes out as a notice. Without either, the answer is the one the hook always wrote.
function answerHook(response, notice, replacement) {
  if (!notice && replacement === undefined) {
    console.log(JSON.stringify(response));
    return;
  }
  const hookSpecificOutput = { hookEventName: 'PostToolUse', ...response.hookSpecificOutput };
  const context = [hookSpecificOutput.additionalContext, notice].filter(Boolean).join('\n\n');
  if (context) hookSpecificOutput.additionalContext = context;
  if (replacement !== undefined) hookSpecificOutput.updatedToolOutput = replacement;
  console.log(JSON.stringify({ ...response, hookSpecificOutput }));
}

// Constants
const NOTEPAD_TEMPLATE = '# Notepad\n' +
  '<!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->\n\n' +
  '## Priority Context\n' +
  '<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->\n\n' +
  '## Working Memory\n' +
  '<!-- Session notes. Removed only by notepad_prune. -->\n\n' +
  '## MANUAL\n' +
  '<!-- User content. Never auto-pruned. -->\n';

// Spaces that make part of a note look like a section or an entry are written as
// tabs. Keep in sync with keepInsideNote() in src/hooks/notepad/index.ts.
const NOTE_STRUCTURE_SPACES =
  /(?<=^\s*##) (?!#)|(?<=##) (?=Working Memory|MANUAL)|(?<=###) (?=\d{4}-\d{2}-\d{2} \d{2}:\d{2})/gm;

// Initialize notepad.md if needed. Under OMC_MEMORY=1 it is in the memory location of the directory; null when that is refused.
async function initNotepad(directory) {
  const omcDir = memorySwitch('memory', process.env) ? await memoryOmcRoot(directory) : await resolveOmcStateRoot(directory);
  if (omcDir === null) return null;
  const notepadPath = join(omcDir, 'notepad.md');

  if (!existsSync(omcDir)) {
    try { mkdirSync(omcDir, { recursive: true }); } catch {}
  }

  if (!existsSync(notepadPath)) {
    try { atomicWriteFileSync(notepadPath, NOTEPAD_TEMPLATE); } catch {}
  }

  return notepadPath;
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

const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

async function getSkillActiveStatePaths(directory, sessionId) {
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';
  const { writePath: sessionPath } = await resolveSessionStatePathsForHook(directory, 'skill-active', safeSessionId || undefined);
  const { writePath: legacyPath } = await resolveSessionStatePathsForHook(directory, 'skill-active', undefined);
  return [
    safeSessionId ? sessionPath : null,
    legacyPath,
  ].filter(Boolean);
}

async function readSkillActiveState(directory, sessionId) {
  for (const statePath of await getSkillActiveStatePaths(directory, sessionId)) {
    try {
      if (!existsSync(statePath)) continue;
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (state && typeof state === 'object') return state;
    } catch {}
  }
  return null;
}

async function clearSkillActiveState(directory, sessionId) {
  for (const statePath of await getSkillActiveStatePaths(directory, sessionId)) {
    try {
      unlinkSync(statePath);
    } catch {}
  }
}

async function getRalplanStatePaths(directory, sessionId) {
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';
  const { writePath: sessionPath } = await resolveSessionStatePathsForHook(directory, 'ralplan', safeSessionId || undefined);
  const { writePath: legacyPath } = await resolveSessionStatePathsForHook(directory, 'ralplan', undefined);
  return [
    safeSessionId ? sessionPath : null,
    legacyPath,
  ].filter(Boolean);
}

async function deactivateRalplanState(directory, sessionId) {
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';
  const terminalPhases = new Set(['complete', 'completed', 'failed', 'cancelled', 'done']);
  const now = new Date().toISOString();

  for (const statePath of await getRalplanStatePaths(directory, sessionId)) {
    try {
      if (!existsSync(statePath)) continue;
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (!state || typeof state !== 'object') continue;
      if (safeSessionId && typeof state.session_id === 'string' && state.session_id !== safeSessionId) {
        continue;
      }
      const currentPhase = typeof state.current_phase === 'string' ? state.current_phase : '';
      const nextPhase = terminalPhases.has(currentPhase.toLowerCase()) ? currentPhase : 'complete';
      atomicWriteFileSync(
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
    } catch {}
  }
}

async function activateState(directory, stateName, state, sessionId) {
  const safeSessionId = sessionId && SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : '';
  const { writePath } = await resolveSessionStatePathsForHook(directory, stateName, safeSessionId || undefined);
  const targetDir = join(writePath, '..');

  try {
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    atomicWriteFileSync(writePath, JSON.stringify(state, null, 2));
  } catch {}

  // Also write to global fallback
  const globalDir = join(homedir(), '.omc', 'state');
  try {
    if (!existsSync(globalDir)) mkdirSync(globalDir, { recursive: true });
    atomicWriteFileSync(join(globalDir, `${stateName}-state.json`), JSON.stringify(state, null, 2));
  } catch {}
}

// Priority Context keeps what the user wrote. An agent note is appended to it while the section stays within
// PRIORITY_MAX_CHARS; otherwise it goes to MANUAL. Keep in sync with addPriorityNote in src/hooks/notepad/index.ts.
const PRIORITY_MAX_CHARS = 500;

// Agent output is untrusted text: a remember tag is stored with its source and a frame that says so.
function framedAgentText(text, source) {
  return `[untrusted agent output from ${source}]\n${text}`;
}

// True when the body already holds the note as whole lines; line endings do not matter.
function holdsNote(body, note) {
  return `\n${body.replace(/\r\n/g, '\n')}\n`.includes(`\n${note.replace(/\r\n/g, '\n')}\n`);
}

function addPriorityNote(notepadPath, content) {
  try {
    const notepad = readFileSync(notepadPath, 'utf-8');
    const match = notepad.match(/## Priority Context\r?\n(<!--[\s\S]*?-->\r?\n)?([\s\S]*?)(?=## Working Memory)/);
    const body = match ? match[2].replace(/\s+$/, '') : '';
    if (match && holdsNote(body, content)) return;
    const next = body ? `${body}\n${content}` : content;
    if (match && next.length <= PRIORITY_MAX_CHARS) {
      // The header and the comment keep their own line endings; only the body is rewritten.
      const head = match[0].slice(0, match[0].length - match[2].length);
      const replaced = `${head}${next}\n\n`;
      atomicWriteFileSync(notepadPath, notepad.slice(0, match.index) + replaced + notepad.slice(match.index + match[0].length));
    } else if (notepad.includes('## MANUAL')) {
      const timestamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      atomicWriteFileSync(notepadPath, notepad.replace(/\s*$/, '\n') + `### ${timestamp}\n${content}\n`);
    }
  } catch {}
}

// The session id of a Working Memory entry marker. Same pattern as SESSION_ID_PATTERN in src/hooks/notepad/index.ts; keep in sync.
const WORKING_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

// Add working memory entry
function addWorkingMemoryEntry(notepadPath, content, sessionId) {
  try {
    let notepad = readFileSync(notepadPath, 'utf-8');

    const timestamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    // Under OMC_MEMORY=1 a valid session id goes in a hidden marker line, as addWorkingMemoryEntry in src/hooks/notepad/index.ts does.
    const owner = memorySwitch('memory', process.env) && typeof sessionId === 'string' && WORKING_SESSION_ID.test(sessionId)
      ? `<!-- S:${sessionId} -->\n`
      : '';
    const entry = '### ' + timestamp + '\n' + owner + content.trim() + '\n\n';

    // Insert before MANUAL section
    const manualIndex = notepad.indexOf('## MANUAL');
    if (manualIndex !== -1) {
      notepad = notepad.slice(0, manualIndex) + entry + notepad.slice(manualIndex);
      atomicWriteFileSync(notepadPath, notepad);
    }
  } catch {}
}

// The text of a tool result that <remember> tags are read from: a string as it is; an object only through the text blocks of its
// content, never its prompt or other fields.
function agentResultText(response) {
  if (typeof response === 'string') return response;
  if (!response || typeof response !== 'object' || !Array.isArray(response.content)) return '';
  return response.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Process remember tags
function processRememberTags(output, notepadPath, source, sessionId) {
  if (!output) return;

  // Process priority remember tags
  const priorityRegex = /<remember\s+priority>([\s\S]*?)<\/remember>/gi;
  let match;
  while ((match = priorityRegex.exec(output)) !== null) {
    const content = match[1].trim().replace(NOTE_STRUCTURE_SPACES, '\t');
    if (content) {
      addPriorityNote(notepadPath, framedAgentText(content, source));
    }
  }

  // Process regular remember tags
  const regularRegex = /<remember>([\s\S]*?)<\/remember>/gi;
  while ((match = regularRegex.exec(output)) !== null) {
    const content = match[1].trim().replace(NOTE_STRUCTURE_SPACES, '\t');
    if (content) {
      addWorkingMemoryEntry(notepadPath, framedAgentText(content, source), sessionId);
    }
  }
}

// Conflict hint (opt-in, OMC_CONFLICT_HINT=1): a Read of a file with git conflict markers gets one line with its block count
// and line ranges. The text and limits are those of conflictHintFor() in scripts/post-tool-rules-injector.mjs; change both together.
const CONFLICT_SCAN_MAX_BYTES = 2 * 1024 * 1024;
const CONFLICT_HINT_RANGES = 10;
const CONFLICT_HINT_PATH_MAX = 300;

function conflictHintFor(toolName, toolInput, cwd) {
  if (process.env.OMC_CONFLICT_HINT !== '1' || toolName !== 'Read') return '';
  const rawPath = toolInput.file_path || toolInput.path || null;
  if (!rawPath) return '';
  const offset = toolInput.offset;
  if (offset !== undefined && offset !== null && offset !== '' && Number(offset) !== 1) return '';
  const filePath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
  let content;
  try {
    // Only a regular file is read: a named pipe or a device can report size 0 and would block the read.
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > CONFLICT_SCAN_MAX_BYTES) return '';
    content = readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
  // A bare marker (no label) is a valid conflict too; the same pre-check as conflictHintFor in post-tool-rules-injector.mjs.
  if (!content.includes('<<<<<<<')) return '';
  const lines = content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const blocks = scanConflictLines(lines, 1);
  if (blocks.length === 0) return '';
  // A removed character or a structure marker in the path is escaped, not written (see escapeIdentifier).
  const shown = escapeIdentifier(rawPath.length > CONFLICT_HINT_PATH_MAX
    ? `...${rawPath.slice(-(CONFLICT_HINT_PATH_MAX - 3))}`
    : rawPath);
  const ranges = blocks.slice(0, CONFLICT_HINT_RANGES).map((block) => `L${block.startLine}-${block.endLine}`).join(', ');
  const more = blocks.length > CONFLICT_HINT_RANGES ? ` and ${blocks.length - CONFLICT_HINT_RANGES} more` : '';
  const word = blocks.length === 1 ? 'conflict' : 'conflicts';
  const next = isToolGroupEnabled('conflict', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)
    ? 'Use conflict_list to see the blocks and conflict_resolve to replace one.'
    : 'Load fix-merge-conflicts through the skill-router skill for the procedure.';
  return `Merge conflict markers: ${blocks.length} ${word} in ${shown}, at ${ranges}${more}. ${next}`;
}

// The string values of a tool input, masked the way the PostToolUseFailure template masks them before it keys the call (the same form).
function maskInputStrings(toolInput, mask) {
  if (typeof toolInput === 'string') return mask(toolInput);
  if (!toolInput || typeof toolInput !== 'object') return toolInput;
  return Object.fromEntries(
    Object.entries(toolInput).map(([key, value]) => [key, typeof value === 'string' ? mask(value) : value]),
  );
}

// The requires notice (project-requirements.mjs) of a run that starts through the Skill tool (ralph, autopilot, team). It is shown once
// per session: the keyword detector records the notice it shows under the same name, and this hook records the one it shows. Without a
// valid session id the notice is shown and nothing is recorded. Returns '' when there is nothing to show. Never throws.
async function requirementsSkillNotice(directory, rawSessionId) {
  try {
    const { projectRequirementsNotice, noticeShown, recordNotice } = await import(pathToFileURL(join(__dirname, 'lib', 'project-requirements.mjs')).href);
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
  try {
    const input = await readStdin();
    const data = JSON.parse(input);

    // Official SDK fields (snake_case) with legacy fallback
    const toolName = data.tool_name || data.toolName || '';
    const toolInput = data.tool_input || data.toolInput || {};
    // tool_response may be a string or an object (an agent result carries its text in content)
    const rawResponse = data.tool_response || data.toolOutput || '';
    // The stored secret values and, with OMC_REDACT_TOOL_OUTPUT=1, the credential patterns are masked, as the plugin masks a result.
    // They are masked in the result, and so in the notes and the state written from it. An unusable store withholds the result.
    const patterns = process.env.OMC_REDACT_TOOL_OUTPUT === '1';
    let secrets;
    let redacted;
    try {
      secrets = await loadSecretMask();
      redacted = redactToolResponse(toolName, rawResponse, { literals: secrets.literals, patterns });
    } catch {
      // The result cannot be checked for credentials: it is withheld, and neither passed on nor written to the notes.
      answerHook({ continue: true, suppressOutput: true }, undefined, withheldShape(toolName));
      return;
    }
    const maskedResponse = redacted.value;
    const replacement = redacted.changed ? maskedResponse : undefined;
    const redactNotice = redacted.changed && patterns
      ? `[REDACT] Masked credential values (tokens, keys, passwords) in this output; to read it unmasked, start the session without OMC_REDACT_TOOL_OUTPUT=1. ${MASKED_WRITE_WARNING}`
      : '';
    const answerNotice = [secrets.notice, redactNotice].filter(Boolean).join('\n') || undefined;
    const directory = data.cwd || data.directory || process.cwd();
    const sessionId = data.session_id || data.sessionId || data.sessionid || '';

    // OpenClaw wake (OMC_OPENCLAW=1 only; not awaited). AskUserQuestion has its own event.
    if (sessionId && toolName !== 'AskUserQuestion' && process.env.OMC_OPENCLAW === '1') {
      import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('post-tool-use', { sessionId, projectPath: directory, toolName, toolInput }), () => {});
    }

    // Research gate (OMC_RESEARCH_GATE=1): the research_* tools refresh the marker that the Stop hook reads.
    if (process.env.OMC_RESEARCH_GATE === '1') {
      const { syncResearchGateMarker } = await import(pathToFileURL(join(__dirname, 'lib', 'research-gate.mjs')).href);
      await syncResearchGateMarker(directory, sessionId, toolName, toolInput);
    }

    // Repeated-failure series (on unless OMC_JEV_FAILURE_SERIES=0): a successful call ends the series of its own command; the other
    // series stay. The call key is built from the masked name and input, as the failure hook stores it. Best-effort: the series stays on error.
    if (String(process.env.OMC_JEV_FAILURE_SERIES ?? '').trim() !== '0' && toolName) {
      try {
        await clearFailureSeriesOnSuccess(
          directory,
          sessionId || process.env.OMC_SESSION_ID,
          secrets.mask(toolName),
          maskInputStrings(data.tool_input, secrets.mask),
        );
      } catch { /* the series stays as it is */ }
    }

    // Handle Skill("...:ralph") invocations so ralph handoffs activate persistent states.
    if (String(toolName).toLowerCase() === 'skill') {
      const skillName = getInvokedSkillName(toolInput);
      const currentState = await readSkillActiveState(directory, sessionId);
      const completingSkill = (skillName || '').replace(/^oh-my-claudecode:/, '');
      if (!currentState || !currentState.active || currentState.skill_name === completingSkill) {
        await clearSkillActiveState(directory, sessionId);
      }
      if (isConsensusPlanningSkillInvocation(skillName, toolInput)) {
        await deactivateRalplanState(directory, sessionId);
      }
      const requirementsNotice = ['ralph', 'autopilot', 'team'].includes(completingSkill) ? await requirementsSkillNotice(directory, sessionId) : '';
      if (skillName === 'ralph') {
        const now = new Date().toISOString();
        const promptText = secrets.mask(data.prompt || data.message || 'Ralph loop activated via Skill tool');
        await activateState(directory, 'ralph', {
          active: true,
          iteration: 1,
          max_iterations: 100,
          started_at: now,
          prompt: promptText,
          session_id: sessionId || undefined,
          project_path: directory,
        }, sessionId);
      }
      answerHook(requirementsNotice
        ? { continue: true, systemMessage: requirementsNotice, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `[OMC CHECK] ${requirementsNotice} Tell the user this first, before other work.` } }
        : { continue: true, suppressOutput: true }, answerNotice, replacement);
      return;
    }

    // Conflict hint for a Read (OMC_CONFLICT_HINT=1). Without the switch or a conflict the output stays as before.
    const conflictHint = secrets.mask(conflictHintFor(toolName, toolInput, directory));
    if (conflictHint) {
      answerHook({ continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: conflictHint } }, answerNotice, replacement);
      return;
    }

    // Only process the output of a subagent call (Task is the older name of the Agent tool)
    if (
      toolName !== 'Task' &&
      toolName !== 'task' &&
      toolName !== 'Agent' &&
      toolName !== 'agent' &&
      toolName !== 'TaskCreate' &&
      toolName !== 'TaskUpdate'
    ) {
      answerHook({ continue: true, suppressOutput: true }, answerNotice, replacement);
      return;
    }

    // Check for remember tags in the agent's text (masked), never in the prompt of the result
    const rememberText = agentResultText(maskedResponse);
    // An off-record session saves no tag, as the SubagentStop path does (scripts/lib/remember-tags.mjs).
    if (!rememberText.includes('<remember') || offRecordMarkedSync(sessionId)) {
      answerHook({ continue: true, suppressOutput: true }, answerNotice, replacement);
      return;
    }

    // Initialize notepad and process tags
    const notepadPath = await initNotepad(directory);
    if (notepadPath) processRememberTags(rememberText, notepadPath, toolName, sessionId);

    answerHook({ continue: true, suppressOutput: true }, answerNotice, replacement);
  } catch (error) {
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
  }
}

main();
