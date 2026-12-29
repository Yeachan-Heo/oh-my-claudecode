import type { CustomNote, UserDirective } from '../../hooks/project-memory/types.js';
import { type BundleElement } from './bundle.js';
export interface CollectOptions {
    /** Mask the text of the elements (default true). The conflict copies of a sync keep the unmasked local text. */
    masked?: boolean;
    /** Read the observations and summaries (default true). */
    events?: boolean;
    /** Receives what the bundle does not carry, as `path: reason`. */
    skipped?: string[];
    /** Receives the locations of the skill files and folders and of the notepad that cannot be read, instead of failing the collection. */
    unreadable?: string[];
}
/** The ISO time of a stored time (epoch milliseconds or an ISO string); the epoch when it cannot be read. */
export declare function isoOf(value: unknown): string;
/** The text as it leaves the project: private blocks removed, then the known credential shapes masked. */
export declare function maskBundleText(text: string): string;
/**
 * A note's id is derived from its time, category and text, so two notes never share an id. A changed note is a new element; an import
 * with prune removes the old one.
 */
export declare function noteId(entry: Pick<CustomNote, 'timestamp' | 'category' | 'content'>): string;
/** The id of a note as the bundle sees it: derived from its masked text. */
export declare function noteElementId(entry: Pick<CustomNote, 'timestamp' | 'category' | 'content'>): string;
export declare function directiveElementId(directive: UserDirective): string;
/** The id of a directive as the bundle sees it: derived from its masked text. */
export declare function directiveBundleId(directive: UserDirective): string;
/** The folder of the project skills: `.omc/skills` under the root of the working tree, also when OMC_STATE_DIR moves the state. */
export declare function skillsDirOf(projectRoot: string): string;
/**
 * The path segments of a skill location from a bundle: a skill folder, then the file inside it, for example `.omc/skills/deploy/SKILL.md`.
 * Throws for anything else, so an import never writes outside the skill folders.
 */
export declare function skillSegmentsOf(location: unknown): string[];
/**
 * The file a skill location names under the project root. Throws when a path component on the way is a symbolic link, so a write
 * cannot leave the skill folder.
 */
export declare function skillPathOf(projectRoot: string, location: unknown): string;
/** The skill folders under the project root that are symbolic links themselves: the bundle leaves them out whole. */
export declare function leftOutSkillRoots(projectRoot: string): string[];
/** The text fields of an element, or of a live directive or wiki frontmatter, masked at any depth. */
export declare function maskValue(value: unknown): unknown;
export declare function maskElement(element: BundleElement): BundleElement;
/** Every element of the memory set of `projectRoot`. Order: notes, directives, wiki, skills, notepad, observations. */
export declare function collectElements(projectRoot: string, options?: CollectOptions): Promise<BundleElement[]>;
/** Whether a symbolic link stands in a skill folder now: a skill folder itself, or a link at any depth the learner searches. */
export declare function hasSkillLink(projectRoot: string): boolean;
/**
 * The bundle files of the memory set of `projectRoot`: one concept file per element, the indexes and the log. Element ids are
 * unique within their folder; a repeated id gets a numeric suffix.
 */
export declare function buildMemoryBundle(options: {
    projectRoot: string;
    bundleId: string;
    now?: Date;
    skipped?: string[];
    /** The bundle this one replaces in the same folder. Its skills under a skill folder that is now left out are carried over, not dropped. */
    previous?: Map<string, string>;
}): Promise<Map<string, string>>;
