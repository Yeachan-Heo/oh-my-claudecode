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
