// Shared SessionStart block budget. A block that a SessionStart step wants to inject is an object
//   { id, full, short, commit }
// full: the block text in its complete form (each step caps it to its own limit);
// short: one line of at most 200 characters (a path or a name) for the case where the full form does not fit;
// commit(text): a function that records the delivery of `text` (the full or the short form, a marker); the caller runs it only after
// the final context carries the block.
//
// The budget is the aggregate one of buildSessionStartAdditionalContext: texts are joined with one newline.

function joinedLength(texts) {
  let total = 0;
  for (const text of texts) total += text.length;
  return total + Math.max(0, texts.length - 1);
}

// Returns the texts to append to `messages`, in block order: the full form when it fits the aggregate budget, otherwise the
// short form when that fits, otherwise nothing for that block.
export function fitStartBlocks(messages, blocks, budget) {
  const present = [...messages];
  const delivered = [];
  for (const block of blocks) {
    for (const text of [block.full, block.short]) {
      if (!text) continue;
      if (joinedLength([...present, text]) <= budget) {
        present.push(text);
        delivered.push(text);
        break;
      }
    }
  }
  return delivered;
}

// Runs commit() for each block whose delivered text is wholly in the final context. The whole text must appear in the context, so a block
// cut by the budget after delivery does not count as delivered, even when its first line survives, and it is offered again at the next start.
export function commitDeliveredStartBlocks(blocks, delivered, additionalContext) {
  for (const block of blocks) {
    const text = delivered.find((candidate) => candidate === block.full || candidate === block.short);
    if (text === undefined) continue;
    if (additionalContext.includes(text)) block.commit(text);
  }
}
