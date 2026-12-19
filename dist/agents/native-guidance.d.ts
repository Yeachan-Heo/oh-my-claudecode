/**
 * Native guidance projections shared by the skill loader, the compact-shim
 * installer, and the build generator.
 *
 * The canonical sources stay `skills/principles/SKILL.md` and
 * `skills/map/playbooks/index.json`. Marker handling lives here; the principle
 * library parser and composition live in `standing-principles.ts` and are
 * reused, never duplicated.
 */
import type { PlaybookCatalog } from '../features/builtin-skills/playbooks.js';
import { type PrincipleLibrary } from './standing-principles.js';
export { PRINCIPLES_END_MARKER, PRINCIPLES_START_MARKER } from './standing-principles.js';
export declare const PLAYBOOKS_START_MARKER = "<!-- omc-native-guidance:playbooks:start -->";
export declare const PLAYBOOKS_END_MARKER = "<!-- omc-native-guidance:playbooks:end -->";
/** The marker-wrapped principles block for one lane. */
export declare function projectStandingPrinciples(library: PrincipleLibrary, agentName: string): string;
export interface GuidanceBlock {
    /** Block text between the marker lines. */
    readonly content: string;
    /** Everything before the opening marker line. */
    readonly before: string;
    /** Everything after the closing marker line. */
    readonly after: string;
}
/**
 * Split one marker-delimited block out of a document. Missing, duplicated,
 * nested, reordered, or half marker pairs throw, so a malformed projection is
 * a hard error instead of a silent rewrite.
 */
export declare function parseGuidanceBlock(document: string, startMarker: string, endMarker: string): GuidanceBlock | undefined;
/** Replace or append one marker-delimited block, preserving all authored text around it. */
export declare function writeGuidanceBlock(document: string, startMarker: string, endMarker: string, content: string): string;
/**
 * Read a projected block from a body and verify it is not stale against the
 * canonical content. Returns undefined when the body has no block.
 */
export declare function readGuidanceBlock(document: string, startMarker: string, endMarker: string, canonical: string): string | undefined;
/**
 * The full catalog section for one owner's uncompressed body. Recipe paths are
 * relative to that skill's directory: an owner reads `../map/playbooks/<id>.md`,
 * and map itself reads `playbooks/<id>.md`.
 */
export declare function renderPlaybookCatalogSection(owner: string, catalog: PlaybookCatalog): string;
/**
 * The bounded selector kept in a compacted shim: both selector forms, which
 * task text stays literal, the error and ordinary-behavior rules, the catalog
 * and resource pointers relative to this skill directory, and the
 * non-execution and scope rules. Only catalog-owning skills get it; the shim
 * frontmatter carries the skill name.
 */
export declare function renderPlaybookSelector(owner: string, catalog: PlaybookCatalog): string;
