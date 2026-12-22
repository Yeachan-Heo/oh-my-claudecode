/**
 * Identity of the working tree: the HEAD commit and a digest of the uncommitted content.
 *
 * Two values are read, both bounded by one budget: `git rev-parse HEAD`, and a SHA-256 over the
 * binary diff against HEAD plus the path and content digest of every untracked file. `.omc/` is
 * left out, as the state and ledger files live there. Outside git both values are null; past the
 * budget or on a git failure the dirty hash is null.
 */
export interface TreeBinding {
    head: string | null;
    dirtyHash: string | null;
}
/** Budget of one binding read, in ms. */
export declare const TREE_BINDING_BUDGET_MS = 1200;
/**
 * Reads the tree binding of `cwd` within `budgetMs`. Never throws.
 */
export declare function currentTreeBinding(cwd: string, budgetMs: number): TreeBinding;
