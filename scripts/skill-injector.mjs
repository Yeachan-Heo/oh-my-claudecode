#!/usr/bin/env node

/**
 * Skill Injector Hook (UserPromptSubmit)
 * Injects relevant learned skills into context based on prompt triggers.
 * With OMC_TOP_OF_MIND_* set, the top-of-mind block (lib/top-of-mind.mjs) goes into the same context, first.
 * With OMC_MESSAGE_REF=1 it resolves #<id> references to earlier replies and answers a prompt of #? (lib/message-ref.mjs).
 * With OMC_MEDIA_UNDERSTANDING=1 it also adds the media context of the prompt (scripts/lib/media-understanding.mjs).
 *
 * STANDALONE SCRIPT - uses compiled bridge bundle from dist/hooks/skill-bridge.cjs
 * Without the bundle (dist/ missing or broken) it answers continue without injection and reports on stderr.
 *
 * Enhancement in v3.5: Now uses RECURSIVE discovery (skills in subdirectories included)
 */

import { readStdin } from './lib/stdin.mjs';
import { createRequire } from 'module';
import { loadContextText, loadEnvelope } from './lib/context-text-loader.mjs';
import { undeliveredParts } from './lib/hook-context-dedup.mjs';
import { promptPointerBlock } from './lib/code-pointers.mjs';
import { isNoRecallPrompt, offRecordSwitchOn } from './lib/off-record-gate.mjs';

const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(token => token.trim());
const isDisabled = process.env.DISABLE_OMC === '1' ||
  process.env.DISABLE_OMC === 'true' ||
  skipHooks.includes('skill-injector');

let bridge = null;
let MAX_SKILLS_PER_SESSION;
let MAX_LEARNED_SKILL_DESCRIPTOR_CHARS;
let MAX_LEARNED_SKILLS_CONTEXT_CHARS;


// ============================================================================
// Session ID resolution (mirrors src/lib/session-id.ts — inlined for .mjs)
// Precedence in hook context: payload wins over env var.
// ============================================================================

/**
 * Resolve the session id for hook context.
 * Payload session_id takes priority; falls back to OMC_SESSION_ID env var.
 *
 * @param {object|null} hookPayload - Parsed stdin payload (may be null)
 * @returns {string|undefined}
 */
function resolveHookSessionId(hookPayload) {
  const payloadId =
    hookPayload &&
    typeof hookPayload === 'object' &&
    typeof hookPayload.session_id === 'string' &&
    hookPayload.session_id.trim()
      ? hookPayload.session_id.trim()
      : undefined;

  const envId =
    process.env.OMC_SESSION_ID && process.env.OMC_SESSION_ID.trim()
      ? process.env.OMC_SESSION_ID.trim()
      : undefined;

  return payloadId ?? envId;
}

// ============================================================================
// Session ID validation (mirrors src/lib/worktree-paths.ts)
// ============================================================================

const SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

/**
 * Validate session id to prevent path traversal.
 * Returns the id if valid, undefined otherwise.
 *
 * @param {string|undefined} sessionId
 * @returns {string|undefined}
 */
function validateSessionId(sessionId) {
  if (!sessionId) return undefined;
  if (sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) return undefined;
  if (!SESSION_ID_REGEX.test(sessionId)) return undefined;
  return sessionId;
}

// =============================================================================
// Main Logic (uses the bridge bundle)
// =============================================================================

// Find matching skills via the bridge (RECURSIVE discovery, persistent session cache)
function findMatchingSkills(prompt, directory, sessionId) {
  return bridge.matchSkillsForInjection(prompt, directory, sessionId, {
    maxResults: MAX_SKILLS_PER_SESSION
  });
}

function compactText(text, maxChars) {
  if (!text || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function summarizeSkillContent(content) {
  if (!content) return '';
  const firstUsefulLine = content
    .split(/\r?\n/)
    .map(line => line.replace(/^#+\s*/, '').trim())
    .find(line => line && !line.startsWith('---'));
  return compactText(firstUsefulLine || content.replace(/\s+/g, ' ').trim(), 240);
}

// With a cleaner (`sanitize` is the cleaning module: the switch's, or the envelope's when only the envelope is on). The name, the
// scope and the summary are prose and are cleaned. The path is an identifier: it is written exactly, never cleaned and never cut, with each character that cleaning
// removes as a \uXXXX escape (see escapeIdentifier), and a path whose written form is over 2000 characters is replaced by a
// notice. The descriptor limit counts the text as written, after the escapes: the heading and the load line with the whole
// path stay; the metadata tag stays whole or is left out, so it is never cut off before its closing tag; the summary takes
// the room that is left. If the heading and the load line alone are over the limit, the limit yields and the budget of the
// whole message decides whether the descriptor fits.
function formatCleanedSkillDescriptor(skill, metadata, summary, sanitize, max = MAX_LEARNED_SKILL_DESCRIPTOR_CHARS) {
  const path = sanitize.escapeIdentifier(skill.path, 2000);
  const heading = `### ${sanitize.cleanHostText(skill.name, 200)} (${sanitize.cleanHostText(skill.scope, 50)})`;
  const load = `Load instructions: if this skill is needed, read ${path}${path.startsWith('"') ? ' (a JSON string: decode its escapes to get the exact path)' : ''} and follow the full instructions there.`;
  const tag = `<skill-metadata>${sanitize.escapeRemovedCharacters(JSON.stringify(metadata))}</skill-metadata>`;
  const parts = [heading];
  let room = max - heading.length - load.length - 1;
  if (tag.length + 1 <= room) {
    parts.push(tag);
    room -= tag.length + 1;
  }
  if (summary && room - 1 >= 40) parts.push(compactText(`Summary: ${sanitize.cleanTextBlock(summary)}`, room - 1));
  parts.push(load);
  return parts.join('\n');
}

function formatPlainSkillDescriptor(skill, metadata, summary, max) {
  return compactText([
    `### ${skill.name} (${skill.scope})`,
    `<skill-metadata>${JSON.stringify(metadata)}</skill-metadata>`,
    summary ? `Summary: ${summary}` : '',
    `Load instructions: if this skill is needed, read ${skill.path} and follow the full instructions there.`,
  ].filter(Boolean).join('\n'), max);
}

// A project-scoped descriptor is text read from the repository. Its untrusted parts are cleaned by formatCleanedSkillDescriptor, and
// the descriptor is framed as a whole without a second cleaning, so its own `</skill-metadata>` stays whole. The frame counts against
// the descriptor limit: the body gets the room that the frame leaves. Escaping a closing marker in the body makes the frame longer,
// so the room shrinks by the overflow and the body is built again until the whole descriptor fits.
function formatFramedSkillDescriptor(skill, metadata, summary, cleaner, envelope) {
  const frameLength = envelope.untrustedEnvelopeOfCleaned('', 'file-content').length;
  let room = MAX_LEARNED_SKILL_DESCRIPTOR_CHARS - frameLength;
  for (;;) {
    const framed = envelope.untrustedEnvelopeOfCleaned(
      formatCleanedSkillDescriptor(skill, metadata, summary, cleaner, room),
      'file-content',
    );
    if (framed.length <= MAX_LEARNED_SKILL_DESCRIPTOR_CHARS || room <= 0) return framed;
    room -= framed.length - MAX_LEARNED_SKILL_DESCRIPTOR_CHARS;
  }
}

function formatSkillDescriptor(skill, sanitize = null, envelope = null) {
  const metadata = {
    path: skill.path,
    triggers: skill.triggers,
    score: skill.score,
    scope: skill.scope
  };
  const summary = skill.description || skill.summary || summarizeSkillContent(skill.content);
  if (envelope && skill.scope === 'project') return formatFramedSkillDescriptor(skill, metadata, summary, sanitize ?? envelope, envelope);
  if (sanitize) return formatCleanedSkillDescriptor(skill, metadata, summary, sanitize);
  return formatPlainSkillDescriptor(skill, metadata, summary, MAX_LEARNED_SKILL_DESCRIPTOR_CHARS);
}

// Format skills for injection, returning only the skills whose descriptors fit the context budget.
function formatSkillsMessage(skills, sanitize = null, envelope = null) {
  const header = [
    '<mnemosyne>',
    '',
    '## Relevant Learned Skills',
    '',
    'Compact descriptors only; full learned skill bodies stay on disk to avoid prompt bloat.',
    ''
  ].join('\n');
  const footer = '\n</mnemosyne>';
  const budget = MAX_LEARNED_SKILLS_CONTEXT_CHARS - header.length - footer.length;
  const descriptors = [];
  const emitted = [];
  let used = 0;

  for (const skill of skills) {
    const descriptor = formatSkillDescriptor(skill, sanitize, envelope);
    const separator = descriptors.length > 0 ? '\n\n---\n\n' : '';
    if (used + separator.length + descriptor.length > budget) {
      const omission = `${separator}[Additional learned skills omitted due to ${MAX_LEARNED_SKILLS_CONTEXT_CHARS}-character context budget; use skill metadata paths if needed.]`;
      const remainingBudget = budget - used;
      if (remainingBudget > 0) {
        descriptors.push(compactText(omission, remainingBudget));
      }
      break;
    }
    descriptors.push(`${separator}${descriptor}`);
    emitted.push(skill);
    used += separator.length + descriptor.length;
  }

  return { message: `${header}${descriptors.join('')}${footer}`, emitted };
}

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the skill descriptors read from skill files are cleaned
// before they are injected. The module is loaded only when the switch is on; with the switch off the text is unchanged.
// The learned-skill descriptors that match the prompt, or '' when none match or the bridge is missing.
async function learnedSkillsContext(data) {
  const prompt = data.prompt || '';
  if (!bridge || !prompt) return '';
  // `omc: no-recall <prompt>` (OMC_OFF_RECORD=1): this prompt gets no learned skill.
  if (offRecordSwitchOn() && isNoRecallPrompt(prompt)) return '';
  const directory = data.cwd || process.cwd();

  // Resolve session id: payload wins over env var (hook context)
  const rawSessionId = resolveHookSessionId(data);
  const sessionId = validateSessionId(rawSessionId) ?? (data.session_id || data.sessionId || 'unknown');

  const matchingSkills = findMatchingSkills(prompt, directory, sessionId);

  // Record skill activations to flow trace (best-effort)
  if (matchingSkills.length > 0) {
    try {
      const { recordSkillActivated } = await import('../dist/hooks/subagent-tracker/flow-tracer.js');
      for (const skill of matchingSkills) {
        recordSkillActivated(directory, sessionId, skill.name, skill.scope || 'learned');
      }
    } catch { /* silent - trace is best-effort */ }
  }

  if (matchingSkills.length === 0) return '';
  const sanitize = await loadContextText();
  const envelope = await loadEnvelope();
  const { message, emitted } = formatSkillsMessage(matchingSkills, sanitize, envelope);
  if (emitted.length > 0) {
    bridge.markSkillsInjected(sessionId, emitted.map(skill => skill.path), directory);
  }
  // The top-of-mind block is meant to repeat, so only the learned skills are checked against the transcript.
  return undeliveredParts([message], data.transcript_path || data.transcriptPath, 'UserPromptSubmit').length > 0 ? message : '';
}

// Top-of-mind is off unless one of its sources is set. Its module is loaded only then, so with the switches off this
// hook reads these variables and loads nothing else.
function topOfMindRequested() {
  return (process.env.OMC_TOP_OF_MIND_TEXT || '').trim() !== '' ||
    (process.env.OMC_TOP_OF_MIND_FILE || '').trim() !== '' ||
    process.env.OMC_TOP_OF_MIND_DIRECTIVES === '1';
}

// The blocks of one additionalContext field are joined with this separator.
const CONTEXT_SEPARATOR = '\n\n';

// The host field of one additionalContext is HOST_LIMIT of lib/top-of-mind.mjs. With the top-of-mind switch on, the media
// step keeps TOP_OF_MIND_RESERVE_CHARS free (the default size of that block), so long transcripts cannot squeeze it out.
const CONTEXT_CHARS = 9500;
const TOP_OF_MIND_RESERVE_CHARS = 4000;

// A failing top-of-mind block must not take the learned skills down with it.
async function topOfMindContextFor(data, reservedChars) {
  try {
    const { topOfMindContext } = await import('./lib/top-of-mind.mjs');
    return await topOfMindContext(data, reservedChars);
  } catch (error) {
    console.error(`[omc top-of-mind] ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}

// Main
// The media step (OMC_MEDIA_UNDERSTANDING=1) is one more source of context in this hook. Its module is loaded only while the
// switch is on, so with the switch off this costs one environment check. A failing source contributes nothing, and the hook
// still answers.
async function main() {
  try {
    const topOfMindOn = topOfMindRequested();
    const mediaOn = process.env.OMC_MEDIA_UNDERSTANDING === '1';
    const messageRefOn = process.env.OMC_MESSAGE_REF === '1' && !skipHooks.includes('message-ref');
    if (!bridge && !topOfMindOn && !mediaOn && !messageRefOn) {
      console.log(JSON.stringify({ continue: true }));
      return;
    }
    const input = await readStdin();

    let data = {};
    try { data = JSON.parse(input) ?? {}; } catch { /* ignore parse errors */ }

    // A prompt of `#?` lists the recent replies and never reaches the model, so nothing else runs for it.
    const messageRef = messageRefOn ? await import('./lib/message-ref.mjs').catch(() => null) : null;
    const isList = messageRefOn && typeof data.prompt === 'string' && data.prompt.trim() === '#?';
    const list = isList ? messageRef?.replyList(data) ?? 'The reply list is not available.' : null;
    if (list !== null) {
      console.log(JSON.stringify({ decision: 'block', reason: list }));
      return;
    }

    // One additionalContext: the top-of-mind block first, then the learned skills, the code pointers and the media
    // context. The host caps the field, so the block gets the room that the others leave.
    const learned = await learnedSkillsContext(data).catch(() => '');
    const learnedUsed = learned ? learned.length + CONTEXT_SEPARATOR.length : 0;
    const topReserved = topOfMindOn ? TOP_OF_MIND_RESERVE_CHARS + CONTEXT_SEPARATOR.length : 0;
    // The code-pointers block (OMC_CODE_POINTERS=1) follows the skill descriptors in the same additionalContext.
    const pointers = data.prompt ? await promptPointerBlock(data.cwd || process.cwd(), data.prompt) : '';
    const pointersUsed = pointers ? pointers.length + CONTEXT_SEPARATOR.length : 0;
    // The replies the user named come before the media context, which gets the room they leave.
    const refs = messageRef ? messageRefContextOf(messageRef, data, CONTEXT_CHARS - learnedUsed - pointersUsed - topReserved) : '';
    const refsUsed = refs ? refs.length + CONTEXT_SEPARATOR.length : 0;
    const media = (mediaOn ? await mediaContextOf(data, CONTEXT_CHARS - learnedUsed - pointersUsed - refsUsed - topReserved) : null) || '';
    const rest = [learned, pointers, refs, media].filter(Boolean).join(CONTEXT_SEPARATOR);
    const topOfMind = topOfMindOn
      ? await topOfMindContextFor(data, rest ? rest.length + CONTEXT_SEPARATOR.length : 0)
      : '';
    const context = [topOfMind, rest].filter(Boolean).join(CONTEXT_SEPARATOR);
    if (!context) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    console.log(JSON.stringify({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: context
      }
    }));
  } catch (error) {
    // On any error, allow continuation
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
  }
}

// A transcript that cannot be read contributes no references; the other sources still go out.
function messageRefContextOf(messageRef, data, maxChars) {
  try {
    return messageRef.messageRefContext(data, maxChars);
  } catch (error) {
    console.error(`[omc message-ref] ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}

// The media text stays within maxChars; a failure is logged and contributes nothing.
async function mediaContextOf(data, maxChars) {
  try {
    const { mediaContext } = await import('./lib/media-understanding.mjs');
    return await mediaContext(data, maxChars);
  } catch (error) {
    console.error(`[omc media] ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

if (isDisabled) {
  console.log(JSON.stringify({ continue: true }));
} else {
  const require = createRequire(import.meta.url);
  try {
    bridge = require('../dist/hooks/skill-bridge.cjs');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? `${error.code}: ` : '';
    console.error(`[omc skill-injector] dist/ unavailable: ${code}${error instanceof Error ? error.message : String(error)}`);
  }

  MAX_SKILLS_PER_SESSION = 5;
  MAX_LEARNED_SKILL_DESCRIPTOR_CHARS = 1000;
  MAX_LEARNED_SKILLS_CONTEXT_CHARS = 3000;
  main();
}
