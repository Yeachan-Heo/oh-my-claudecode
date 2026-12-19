/**
 * Hot Path Tracker
 * Tracks frequently accessed files and directories
 */
import { HotPath, ProjectMemoryContext } from "./types.js";
/**
 * Track file or directory access
 */
export declare function trackAccess(hotPaths: HotPath[] | null | undefined, filePath: string, projectRoot: string, type: "file" | "directory"): HotPath[];
/**
 * Get top hot paths for display
 */
export declare function getTopHotPaths(hotPaths: HotPath[] | null | undefined, limit?: number, context?: ProjectMemoryContext): HotPath[];
/**
 * Decay old hot paths (reduce access count over time)
 *
 * @deprecated No production caller in this repository. No replacement; removal in the next major.
 */
export declare function decayHotPaths(hotPaths: HotPath[] | null | undefined): HotPath[];
