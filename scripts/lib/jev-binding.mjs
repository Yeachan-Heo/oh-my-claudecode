/**
 * The owner's prohibitions a host summary would replace (OMC_JEV_COMPACT_BINDING=active), as the text the next SessionStart puts back into the
 * context (scripts/lib/jev-compaction-state.mjs) or, with BINDING_INLINE in hooks/jev-compaction.mjs, as a user row of the summary's messages.
 * A leaf module: the hook loads it and so does the hook's classic side, with no import of its own.
 */

export const BINDING_HEADER = '[OMC: instructions of the user from before the compaction, word for word; a newer message of the user overrides an older one]';
const BINDING_CHARS = 1500;

/** The text of the saved blocks: the newest that fit BINDING_CHARS, in conversation order, one line each. `text` is '' for none; `kept` counts the blocks in it. */
export function renderBinding(blocks) {
  if (!Array.isArray(blocks)) return { text: '', kept: 0 };
  const lines = [];
  let size = BINDING_HEADER.length;
  for (let k = blocks.length - 1; k >= 0; k--) {
    const b = blocks[k];
    if (!b || typeof b.text !== 'string' || !Number.isInteger(b.row)) continue;
    const line = `- (message ${b.row + 1}) ${b.text}`;
    if (size + line.length + 1 > BINDING_CHARS) break;
    lines.unshift(line);
    size += line.length + 1;
  }
  return lines.length ? { text: [BINDING_HEADER, ...lines].join('\n'), kept: lines.length } : { text: '', kept: 0 };
}
