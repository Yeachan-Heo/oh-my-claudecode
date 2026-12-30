import type { MigrationFileWrite, MigrationItem, MigrationPlanOptions } from './types.js';
/**
 * Makes sure a command or skill has `name` and `description` in its frontmatter.
 * A missing name comes from the file name; a missing description comes from the
 * first heading, or the name when there is none.
 */
export declare function withFrontmatter(source: string, name: string): string;
export declare function fileItem(base: Pick<MigrationItem, 'kind' | 'origin' | 'scope' | 'source'>, name: string, target: string, writes: MigrationFileWrite[]): MigrationItem;
/** Commands and skills, planned from the sources native to the requested scope. */
export declare function planFileItems(options: MigrationPlanOptions): MigrationItem[];
