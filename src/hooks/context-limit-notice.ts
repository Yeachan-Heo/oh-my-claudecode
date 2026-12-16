/**
 * Notice for context files that did not fit into one PostToolUse output.
 *
 * Claude Code caps one hook's additionalContext, so an injector packs whole context entries into its budget.
 * An entry that does not fit is not marked as injected, and the notice names its path so the model can read it.
 * The notice never exceeds maxChars: when the paths do not fit, it counts them instead, and it is empty when even the count does not fit.
 */
export function skippedContextNotice(
  paths: readonly string[],
  maxChars = Infinity,
  measure: (text: string) => number = text => text.length,
): string {
  if (paths.length === 0) return '';
  const named = `\n\n[Not injected to fit the context limit; read these files directly: ${paths.join(', ')}]`;
  if (measure(named) <= maxChars) return named;
  const counted = `\n\n[${paths.length} context files not injected to fit the context limit; read them directly]`;
  return measure(counted) <= maxChars ? counted : '';
}

export function packContext<T extends { path: string; block: string }>(
  entries: T[], maxChars: number, measure: (text: string) => number,
): { text: string; accepted: T[] } {
  // Only reserve space for a notice if some content really must be omitted.
  const full = entries.map(entry => entry.block).join('');
  if (measure(full) <= maxChars) return { text: full, accepted: entries };

  const paths = entries.map(entry => entry.path);
  const budget = maxChars - measure(skippedContextNotice(paths, maxChars, measure));
  const skipped: string[] = [];
  const accepted: T[] = [];
  let text = '';
  for (const entry of entries) {
    if (measure(text + entry.block) > budget) {
      skipped.push(entry.path);
    } else {
      text += entry.block;
      accepted.push(entry);
    }
  }
  // A list of every pending path can crowd out every block. Retry one
  // block with only its actual rejections, allowing a counted notice.
  if (!accepted.length && entries.length > 1) {
    for (const [index, entry] of entries.entries()) {
      if (measure(entry.block) > maxChars) continue;
      const remaining = paths.filter((_, i) => i !== index);
      const notice = skippedContextNotice(remaining, maxChars, suffix => measure(entry.block + suffix));
      if (notice) return { text: entry.block + notice, accepted: [entry] };
    }
  }
  text += skippedContextNotice(skipped, maxChars, notice => measure(text + notice));
  return { text, accepted };
}
