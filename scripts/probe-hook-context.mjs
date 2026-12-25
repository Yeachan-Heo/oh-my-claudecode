#!/usr/bin/env node
// Probe for OMC_CONTEXT_DEDUP (see docs/HOOKS.md, "Context dedup"). Reads a transcript the host wrote and reports how hook
// context is recorded: hook_additional_context attachments per hook event, every attachment type that starts with hook_
// (and whether it carries hookEvent), compact_boundary records, and, with a text file, whether an attachment holds that
// text byte for byte.
//
// Usage: node scripts/probe-hook-context.mjs <transcript.jsonl> [<text-file>]

import { readFileSync } from 'node:fs';

const [transcriptPath, textPath] = process.argv.slice(2);
if (!transcriptPath) {
  console.error('usage: node scripts/probe-hook-context.mjs <transcript.jsonl> [<text-file>]');
  process.exit(2);
}

const text = textPath ? readFileSync(textPath, 'utf8') : null;
const perEvent = {};
let boundaries = 0;
let holdsText = 0;
let malformed = 0;
const hookAttachmentTypes = {};

for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    malformed += 1;
    continue;
  }
  if (record.type === 'system' && record.subtype === 'compact_boundary') boundaries += 1;
  const attachment = record.type === 'attachment' ? record.attachment : null;
  if (attachment && typeof attachment.type === 'string' && attachment.type.startsWith('hook_')) {
    const seen = (hookAttachmentTypes[attachment.type] ??= { records: 0, withHookEvent: 0 });
    seen.records += 1;
    if (typeof attachment.hookEvent === 'string') seen.withHookEvent += 1;
  }
  if (!attachment || attachment.type !== 'hook_additional_context') continue;
  const event = String(attachment.hookEvent);
  perEvent[event] = (perEvent[event] ?? 0) + 1;
  const elements = Array.isArray(attachment.content) ? attachment.content : [attachment.content];
  if (text !== null && elements.some((element) => (typeof element === 'string' ? element : element?.text) === text)) {
    holdsText += 1;
  }
}

console.log(JSON.stringify({
  hookAdditionalContextByEvent: perEvent,
  hookAttachmentTypes,
  compactBoundaries: boundaries,
  malformedLines: malformed,
  ...(text === null ? {} : { attachmentsHoldingTextExactly: holdsText }),
}, null, 2));
