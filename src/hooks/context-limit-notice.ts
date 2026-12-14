/**
 * Notice for context files that did not fit into one PostToolUse output.
 *
 * Claude Code caps one hook's additionalContext, so an injector packs whole context entries into its budget.
 * An entry that does not fit is not marked as injected, and the notice names its path so the model can read it.
 */
export function skippedContextNotice(paths: readonly string[]): string {
  if (paths.length === 0) return '';
  return `\n\n[Not injected to fit the context limit; read these files directly: ${paths.join(', ')}]`;
}
