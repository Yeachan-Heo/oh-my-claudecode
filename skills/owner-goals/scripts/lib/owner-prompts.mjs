// Rules for the owner's own prompts, shared by the owner-goals scripts. Ported from the owner-goals export of claude-mem
// (plugin/skills/owner-goals/scripts/export_owner_prompts.py, Apache-2.0): the owner-typed test, the provenance check that drops prompts an
// agent wrote first, and the stripping of memory tags before anything is stored.

export const OWNER_ENTRYPOINTS = ['cli', 'claude-desktop', 'claude-vscode'];
export const CODEX_INJECTED_PREFIXES = ['# AGENTS.md', '<environment_context', '<user_instructions', '<permissions', '<INSTRUCTIONS', '<turn_aborted', '<user_shell_command', '<skill', '<subagent_notification'];
export const MINIMUM_CHECKABLE_LENGTH = 160;
export const FINGERPRINT_LENGTH = 120;
export const LONG_ROLE_PROMPT_LENGTH = 400;
export const MAXIMUM_PROMPT_CHARACTERS = 3000;
const INDEX_KEY_LENGTH = 24;

const ROLE_ASSIGNMENT_OPENING = /^(You are (the|a|an|one|on|in) |Task: |Branch: )/;
const MEMORY_TAG_BLOCK = /<(private|claude-mem-context|system_instruction|system-instruction|persisted-output|system-reminder)>[\s\S]*?<\/\1>/g;
// Records the host or another agent writes as user text, not the owner: task and teammate messages, interrupts, local command output.
const HOST_RECORD_PREFIXES = ['<task-notification', '<teammate-message', '<agent-message', '<cross-session-message', '<system-reminder', '<local-command-stdout', '<local-command-stderr', '[Request interrupted by user', 'Another Claude session sent a message:'];
const COMMAND_RECORD_PREFIXES = ['<command-name>', '<command-message>'];
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

export function stripMemoryTags(text) {
  return text.replace(MEMORY_TAG_BLOCK, '').trim();
}

// Unicode letters and numbers in lower case, separated by single spaces: the form in which provenance is compared.
export function normalizeText(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// A user entry the owner typed: the host labels it a human prompt (when it carries the label), it comes from an interactive entrypoint
// (when it carries one), it is neither a subagent nor a meta record, and its text is not host or agent text (see ownerTextOf). A record
// without the label or the entrypoint is judged by the other rules alone.
export function isOwnerTyped(entry, entrypoints = OWNER_ENTRYPOINTS) {
  if (entry.kind !== 'user' || entry.isSidechain || entry.isMeta) return false;
  if (entry.origin && typeof entry.origin.kind === 'string' && entry.origin.kind !== 'human') return false;
  if (entry.entrypoint !== null && !entrypoints.includes(entry.entrypoint)) return false;
  return ownerTextOf(entry.text ?? '') !== null;
}

// The text of a user record the owner typed, or null when the record is host or agent text. A slash command carries the owner's text only in
// its arguments, so it yields those, and null when it has none.
export function ownerTextOf(text) {
  const trimmed = text.trimStart();
  if (COMMAND_RECORD_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    const args = COMMAND_ARGS.exec(trimmed);
    const argText = args ? args[1].trim() : '';
    return argText === '' ? null : argText;
  }
  return HOST_RECORD_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ? null : text;
}

// The fingerprint a prompt is checked by: the first FINGERPRINT_LENGTH characters of its normalized text. Null when the prompt is too short
// to check or opens in lower case (agents do not write that way).
function fingerprintOf(prompt) {
  const normalized = normalizeText(prompt.text);
  const first = prompt.text.charAt(0);
  const lowercaseOpening = first === first.toLowerCase() && first !== first.toUpperCase();
  return normalized.length >= MINIMUM_CHECKABLE_LENGTH && !lowercaseOpening ? normalized.slice(0, FINGERPRINT_LENGTH) : null;
}

// The prompts an agent wrote first, as a Set of the prompt objects. A prompt is agent-written when its fingerprint appears in an agent chunk
// written before it, or when it opens with a role assignment and is long. `prompts` are { epoch, text }; `agentChunks` are [{ epoch, text }]
// with the text normalized. The chunks are scanned once: each position of a chunk is looked up by its first INDEX_KEY_LENGTH characters, so
// the work follows the size of the text, not the number of prompts times the text.
export function agentWrittenPrompts(prompts, agentChunks) {
  const written = new Set(prompts.filter((prompt) => ROLE_ASSIGNMENT_OPENING.test(prompt.text) && prompt.text.length > LONG_ROLE_PROMPT_LENGTH));
  const byKey = new Map();
  for (const prompt of prompts) {
    const fingerprint = fingerprintOf(prompt);
    if (fingerprint === null || written.has(prompt)) continue;
    const key = fingerprint.slice(0, INDEX_KEY_LENGTH);
    byKey.set(key, [...(byKey.get(key) ?? []), { prompt, fingerprint }]);
  }
  for (const chunk of agentChunks) {
    for (let at = 0; at + INDEX_KEY_LENGTH <= chunk.text.length; at += 1) {
      const candidates = byKey.get(chunk.text.slice(at, at + INDEX_KEY_LENGTH));
      if (candidates === undefined) continue;
      for (const { prompt, fingerprint } of candidates) {
        if (!written.has(prompt) && chunk.epoch < prompt.epoch && chunk.text.startsWith(fingerprint, at)) written.add(prompt);
      }
    }
  }
  return written;
}

// Local time as YYYY-MM-DD HH:MM, the form of the prompt headers and of --since.
export function localMinute(epochMs) {
  const date = new Date(epochMs);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
