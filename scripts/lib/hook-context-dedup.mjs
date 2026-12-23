// Context dedup for the UserPromptSubmit and PostToolUse hooks (opt-in: OMC_CONTEXT_DEDUP=1, off by default).
// Idea and behaviour tests from qwen-code docs/design/user-prompt-submit-context-dedup.md (Apache-2.0); the code is our own.
//
// The host runs UserPromptSubmit also on turns it starts itself (scheduled tasks, /loop, background subagent reports), so a
// hook can write the same context again. With the switch on, a part is skipped when the transcript already holds it byte for
// byte in a hook_additional_context attachment of the same hook event after the last compact_boundary: the text is still in
// the history, so writing it again only adds tokens. A read error, a missing file and a scan past the byte budget count as
// "not in the history", so the part is written and no context is lost because of the check.

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export const CONTEXT_DEDUP_MIN_CHARS = 40;
export const CONTEXT_DEDUP_MAX_BYTES = 8 * 1024 * 1024;

const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

function isOn(value) {
  return ['1', 'true'].includes(String(value ?? '').trim().toLowerCase());
}

/**
 * The switch is OMC_CONTEXT_DEDUP. It stays off while OMC_JEV_COMPACT_HOST_ATTACHMENTS is on: the Jev module rebuilds the
 * host's attachments, so the transcript on disk does not yet show what the host sends (see docs/HOOKS.md).
 */
export function isContextDedupEnabled(env = process.env) {
  return isOn(env.OMC_CONTEXT_DEDUP) && !isOn(env.OMC_JEV_COMPACT_HOST_ATTACHMENTS);
}

function elementText(element) {
  if (typeof element === 'string') return element;
  if (element && typeof element.text === 'string') return element.text;
  return '';
}

function attachmentHolds(record, text, hookEvent) {
  const attachment = record.attachment;
  if (record.type !== 'attachment' || !attachment || attachment.type !== 'hook_additional_context') return false;
  if (attachment.hookEvent !== hookEvent) return false;
  const elements = Array.isArray(attachment.content) ? attachment.content : [attachment.content];
  return elements.some((element) => elementText(element).includes(text));
}

// 'boundary' for a compact_boundary record, 'held' for an attachment of this hook event that holds the text, else null.
function classifyLine(bytes, text, hookEvent) {
  const line = bytes.toString('utf8');
  if (!line.includes('compact_boundary') && !line.includes('hook_additional_context')) return null;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object') return null;
  if (record.type === 'system' && record.subtype === 'compact_boundary') return 'boundary';
  return attachmentHolds(record, text, hookEvent) ? 'held' : null;
}

/**
 * True when the transcript holds `text` (byte for byte, as a part of an element) in a hook_additional_context attachment of
 * `hookEvent` written after the last compact_boundary. The file is read backwards in chunks and the scan stops at the first
 * boundary; it reads at most `maxBytes` from the end.
 */
export function historyHasContext(transcriptPath, text, { hookEvent, maxBytes = CONTEXT_DEDUP_MAX_BYTES } = {}) {
  if (!transcriptPath || typeof text !== 'string' || text.length < CONTEXT_DEDUP_MIN_CHARS) return false;
  let fd = -1;
  try {
    fd = openSync(transcriptPath, 'r');
    let position = fstatSync(fd).size;
    let budget = maxBytes;
    let carry = Buffer.alloc(0);
    while (position > 0) {
      if (budget <= 0) return false;
      const length = Math.min(CHUNK_BYTES, position, budget);
      position -= length;
      budget -= length;
      const chunk = Buffer.alloc(length);
      if (readSync(fd, chunk, 0, length, position) !== length) return false;
      const data = Buffer.concat([chunk, carry]);
      let end = data.length;
      let newline = end > 0 ? data.lastIndexOf(NEWLINE, end - 1) : -1;
      while (newline !== -1) {
        const verdict = classifyLine(data.subarray(newline + 1, end), text, hookEvent);
        if (verdict) return verdict === 'held';
        end = newline;
        newline = end > 0 ? data.lastIndexOf(NEWLINE, end - 1) : -1;
      }
      carry = data.subarray(0, end);
    }
    return classifyLine(carry, text, hookEvent) === 'held';
  } catch {
    return false;
  } finally {
    if (fd !== -1) closeSync(fd);
  }
}

/** The parts the transcript does not hold; every part when the switch is off. */
export function undeliveredParts(parts, transcriptPath, hookEvent, env = process.env) {
  if (!isContextDedupEnabled(env)) return parts;
  return parts.filter((part) => !historyHasContext(transcriptPath, part, { hookEvent }));
}
