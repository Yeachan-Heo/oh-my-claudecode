/* global crypto, TextEncoder */
/**
 * Message groups of a conversation, the units the /cut command of the Jev compaction module removes.
 *
 * A group is a user row with text and every row after it up to the next such row: the answer, its tool
 * calls, their results and errors. A row that holds tool results does not open a group, even when it also has text (a host or an earlier compaction can add text to such a row; it stays with the group of its call). A group is
 * locked, so it cannot be cut, when it holds the first row, when it is the last group, or when a call and
 * its result are not both inside it (a pair must never be split).
 *
 * The principles come from the design note 2026-10-15-web-shell-message-group-deletion.md of qwen-code
 * (Apache-2.0): the group is the unit of deletion, a group that cannot be cut cleanly is refused, and a
 * selection is checked against a digest of the groups it was made on. The code is written for this module.
 *
 * Pure functions over the row shape of the compaction module: text, toolUses ({tool_use_id, tool, input})
 * and toolResults ({tool_use_id, text, isError}).
 */

const PREVIEW_CHARS = 80;

const opensGroup = (row) => row?.role === 'user' && (row.toolResults ?? []).length === 0 && typeof row.text === 'string' && row.text.trim().length > 0;

const rowChars = (row) => {
  let n = typeof row.text === 'string' ? row.text.length : 0;
  for (const use of row.toolUses ?? []) n += String(use.tool ?? '').length + JSON.stringify(use.input ?? null).length;
  for (const result of row.toolResults ?? []) n += typeof result.text === 'string' ? result.text.length : 0;
  return n;
};

const previewOf = (text) => text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS);

/**
 * The groups of the rows, in order. `id` counts from 1, `from` and `to` are the row indexes (inclusive),
 * `chars` the characters of the rows, `preview` one line of the opening text, `kind` `locked` or `free`.
 */
export function messageGroups(rows) {
  const openers = [];
  rows.forEach((row, index) => { if (opensGroup(row)) openers.push(index); });
  return openers.map((from, k) => {
    const to = (openers[k + 1] ?? rows.length) - 1;
    const calls = new Set();
    const answers = new Set();
    let chars = 0;
    for (let i = from; i <= to; i++) {
      const row = rows[i];
      chars += rowChars(row);
      for (const use of row.toolUses ?? []) calls.add(use.tool_use_id);
      for (const result of row.toolResults ?? []) answers.add(result.tool_use_id);
    }
    const paired = [...calls].every((id) => answers.has(id)) && [...answers].every((id) => calls.has(id));
    const locked = from === 0 || k === openers.length - 1 || !paired;
    return { id: k + 1, from, to, chars, preview: previewOf(rows[from].text), kind: locked ? 'locked' : 'free' };
  });
}

/** SHA-256 (hex) over the ids and previews of the groups: a selection made on one digest is stale on another. */
export async function groupsDigest(groups) {
  const bytes = new TextEncoder().encode(JSON.stringify(groups.map((g) => [g.id, g.preview])));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
