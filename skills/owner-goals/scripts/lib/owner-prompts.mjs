// Rules for the owner's own prompts, shared by the owner-goals scripts. Ported from the owner-goals export of claude-mem
// (plugin/skills/owner-goals/scripts/export_owner_prompts.py, Apache-2.0): the owner-typed test, the provenance check that drops prompts an
// agent wrote first, and the stripping of memory tags before anything is stored.

export const OWNER_ENTRYPOINTS = ['cli', 'claude-desktop', 'claude-vscode'];
export const CODEX_INJECTED_PREFIXES = ['# AGENTS.md', '<environment_context', '<user_instructions', '<permissions', '<INSTRUCTIONS', '<turn_aborted'];
export const MINIMUM_CHECKABLE_LENGTH = 160;
export const FINGERPRINT_LENGTH = 120;
export const LONG_ROLE_PROMPT_LENGTH = 400;
export const MAXIMUM_PROMPT_CHARACTERS = 3000;

const ROLE_ASSIGNMENT_OPENING = /^(You are (the|a|an|one|on|in) |Task: |Branch: )/;
const MEMORY_TAG_BLOCK = /<(private|claude-mem-context|system_instruction|system-instruction|persisted-output|system-reminder)>[\s\S]*?<\/\1>/g;

export function stripMemoryTags(text) {
  return text.replace(MEMORY_TAG_BLOCK, '').trim();
}

// Unicode letters and numbers in lower case, separated by single spaces: the form in which provenance is compared.
export function normalizeText(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// A user entry the owner typed: the host labels it a human prompt (when it carries the label), it comes from an interactive entrypoint
// (when it carries one), and it is neither a subagent nor a meta record. A record without the label or the entrypoint is judged by the
// other rules alone.
export function isOwnerTyped(entry, entrypoints = OWNER_ENTRYPOINTS) {
  if (entry.kind !== 'user' || entry.isSidechain || entry.isMeta) return false;
  if (entry.origin && typeof entry.origin.kind === 'string' && entry.origin.kind !== 'human') return false;
  if (entry.entrypoint !== null && !entrypoints.includes(entry.entrypoint)) return false;
  return true;
}

// A prompt is agent-written when its opening text already appears in text an agent wrote earlier, or when it opens with a role
// assignment and is long. A prompt that opens in lower case is kept: agents do not write that way.
// `prompt` is { epoch, text }; `agentChunks` is [{ epoch, text }] with the text normalized.
export function isAgentWritten(prompt, agentChunks) {
  const normalized = normalizeText(prompt.text);
  const first = prompt.text.charAt(0);
  const lowercaseOpening = first === first.toLowerCase() && first !== first.toUpperCase();
  if (normalized.length >= MINIMUM_CHECKABLE_LENGTH && !lowercaseOpening) {
    const fingerprint = normalized.slice(0, FINGERPRINT_LENGTH);
    if (agentChunks.some((chunk) => chunk.epoch < prompt.epoch && chunk.text.includes(fingerprint))) return true;
  }
  return ROLE_ASSIGNMENT_OPENING.test(prompt.text) && prompt.text.length > LONG_ROLE_PROMPT_LENGTH;
}

// Local time as YYYY-MM-DD HH:MM, the form of the prompt headers and of --since.
export function localMinute(epochMs) {
  const date = new Date(epochMs);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
