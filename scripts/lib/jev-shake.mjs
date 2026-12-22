// Pure helpers of /omc-shake (OMC_SHAKE=1): the mode the command names and the candidates a compaction traces. The idea (a deterministic
// compaction that moves old results to files and asks no model) comes from the documentation of oh-my-pi (MIT), its /shake command.
// No imports: the compaction module reads these with nothing else in reach.

/** The modes of /omc-shake. Without an argument the mode is `elide`. */
export const SHAKE_MODES = Object.freeze(['elide', 'images', 'thinking']);

/** The mode the arguments name (case and surrounding spaces do not matter); no argument is `elide`; any other text is no mode (undefined). */
export function shakeModeOf(args) {
  const word = String(args ?? '').trim().toLowerCase();
  if (word === '') return 'elide';
  return SHAKE_MODES.includes(word) ? word : undefined;
}

/**
 * The candidates a shake traces. `elide`: the text results that have a file (`archivePath`), the oldest first, until the characters of the messages
 * (`before`) are at most `target` of `before`; a task result or one a trace would not shorten stays whole. `images`: every non-text result (its trace names
 * no file). `thinking`: none, the rows are rebuilt without their thinking only. Costs are those of the candidate after its archive path was set.
 */
export function shakeSelection(candidates, mode, before, target) {
  if (mode === 'images') return candidates.filter((c) => !c.textOnly);
  if (mode !== 'elide') return [];
  const pool = candidates
    .filter((c) => c.textOnly && c.archivePath && !c.task && c.fullCost > c.traceCost)
    .sort((a, b) => a.resIdx - b.resIdx);
  const chosen = [];
  let chars = before;
  for (const c of pool) {
    if (chars <= before * target) break;
    chosen.push(c);
    chars -= c.fullCost - c.traceCost;
  }
  return chosen;
}
