/**
 * Standing-principles projection shared by the native guidance generator and
 * the agent prompt loader.
 *
 * The canonical principle library is `skills/principles/SKILL.md`. This module
 * reads it through one bounded, contained parser, composes one lane's block, and
 * owns the marker-aware rule that keeps the block exactly once in a prompt body.
 */
export declare const PRINCIPLES_START_MARKER = "<!-- omc-native-guidance:principles:start -->";
export declare const PRINCIPLES_END_MARKER = "<!-- omc-native-guidance:principles:end -->";
/** Read a bounded regular file only when its real path stays inside root. */
export declare function readContainedFile(root: string, path: string): string | undefined;
/**
 * Read the installed canonical principles resource from an explicit package
 * root. Compaction replaces the skill with a shim and keeps its full body in
 * `skill-bodies/`; the shim's `omc-full-body` pointer is followed only through
 * the same containment check.
 */
export declare function readCanonicalPrinciples(packageRoot: string): string;
/** Strip YAML frontmatter and surrounding whitespace from markdown content. */
export declare function stripFrontmatter(content: string): string;
export interface PrincipleLibrary {
    /** Section text (`### Title` through the section body), in canonical order. */
    readonly sections: ReadonlyMap<string, string>;
    /** Lane to principle titles, in distribution-map order. */
    readonly lanes: ReadonlyMap<string, readonly string[]>;
}
/** Parse the canonical library exactly: 24 sections, a distribution map, one common row. */
export declare function parsePrincipleLibrary(source: string): PrincipleLibrary;
/** Compose one lane's standing block from an already parsed library. */
export declare function composeStandingPrinciples(library: PrincipleLibrary, agentName: string): string;
/** Read and parse the canonical library from an explicit package root. */
export declare function loadPrincipleLibrary(packageRoot: string): PrincipleLibrary;
/** The one lane block for an agent, read from the installed canonical resource. */
export declare function loadStandingPrinciples(agentName: string, packageRoot: string): string;
export interface UnwrappedPrinciples {
    /** The composed block without markers. */
    readonly principles: string;
    /** The prompt with a leading marker-delimited or bare block removed. */
    readonly rest: string;
}
/**
 * The one marker-aware rule for a composed block: strip an optional leading
 * marker pair (rejecting malformed or duplicated markers), then an optional
 * bare block, and return what remains. Prompt bodies, esbuild-injected raw
 * prompts and archived bodies all pass through here, so the block is never
 * counted twice.
 */
export declare function unwrapStandingPrinciples(prompt: string, principles: string): UnwrappedPrinciples;
/** Wrap a composed block between the generator's markers. */
export declare function wrapStandingPrinciples(principles: string): string;
