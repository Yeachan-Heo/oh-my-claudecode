/**
 * Directory Mapper
 * Detects and maps project directory structure and purposes
 */
import { DirectoryInfo } from './types.js';
/**
 * Detect directory structure and purposes
 */
export declare function mapDirectoryStructure(projectRoot: string): Promise<Record<string, DirectoryInfo>>;
/**
 * Update directory last accessed time
 *
 * @deprecated No production caller in this repository. No replacement; removal in the next major.
 */
export declare function updateDirectoryAccess(directoryMap: Record<string, DirectoryInfo>, dirPath: string): void;
