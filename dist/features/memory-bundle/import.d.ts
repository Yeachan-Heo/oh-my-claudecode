import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { type BundleElement } from './bundle.js';
import { type LintResult } from './lint.js';
export interface ImportOptions {
    projectRoot: string;
    /** The bundle files, from a directory or from the JSON form. */
    files: Map<string, string>;
    dryRun?: boolean;
    prune?: boolean;
}
export interface ImportReport {
    /** 0 done, 1 done with warnings or a prune was refused, 2 the bundle was refused. */
    code: 0 | 1 | 2;
    /** Why the bundle was refused (a critical lint issue or an unreadable bundle). */
    refused?: string;
    /** Why the prune was refused. */
    pruneRefused?: string;
    /** Elements created or updated (a dry run: the ones it would write is in `wouldWrite`). */
    written: number;
    unchanged: number;
    /** The elements a real import would write (dry run only). */
    wouldWrite: number;
    /** Elements removed by --prune, or null when no prune ran. */
    removed: number | null;
    /** Skill and notepad elements whose file could not be written: the file is left as it was. */
    failed: BundleElement[];
    /** Parts of the bundle that were not imported, and why. */
    warnings: string[];
    lint: LintResult;
}
/**
 * Why the blacklist refuses the bundle, or undefined when it does not. The sync asks before it writes any conflict copy.
 */
export declare function blacklistRefusalOf(projectRoot: string, files: Map<string, string>): string | undefined;
/**
 * The key of an element in the comparisons and in the sync state: `kind:id`, except a skill, which is keyed by its location. The bundle
 * gives a second skill file with the same folder name a suffixed id, so the id would not pair the same file on two devices.
 */
export declare function syncKeyOf(element: Pick<BundleElement, 'kind' | 'id' | 'meta'>): string;
/** An empty project memory, as a new project gets it. Its scan time is old, so the project is scanned on first use. */
export declare function emptyProjectMemory(projectRoot: string): ProjectMemory;
/**
 * The file name of a conflict copy: the run, the device, the side the text is from, and the element. The digest keeps two names apart
 * when the readable part is cut short. The sync and the import name their copies alike.
 */
export declare function copyName(stamp: string, device: string, side: 'local' | 'incoming', key: string): string;
/**
 * Why a bundle cannot be read as elements: a malformed concept, a skill location outside the skill folders, or a wiki page without
 * frontmatter. Undefined when it can be read. The sync checks this before it writes any conflict copy.
 */
export declare function unreadableReason(files: Map<string, string>): string | undefined;
/**
 * Imports a bundle into the project. Returns the report; the CLI prints it. Every check that can refuse the bundle, or part of it, runs
 * before the first write, so a refused import leaves the project as it was.
 */
export declare function importMemoryBundle(options: ImportOptions): Promise<ImportReport>;
