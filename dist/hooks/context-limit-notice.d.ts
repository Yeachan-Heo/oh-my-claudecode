/**
 * Notice for context files that did not fit into one PostToolUse output.
 *
 * Claude Code caps one hook's additionalContext, so an injector packs whole context entries into its budget.
 * An entry that does not fit is not marked as injected, and the notice names its path so the model can read it.
 * The notice never exceeds maxChars: when the paths do not fit, it counts them instead, and it is empty when even the count does not fit.
 */
export declare function skippedContextNotice(paths: readonly string[], maxChars?: number, measure?: (text: string) => number): string;
export declare function packContext<T extends {
    path: string;
    block: string;
}>(entries: T[], maxChars: number, measure: (text: string) => number): {
    text: string;
    accepted: T[];
};
