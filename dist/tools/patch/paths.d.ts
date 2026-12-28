/**
 * The files a patch may name. A path is relative to the project root (an absolute path is read the same way). The file
 * must stay inside the real project root, also through symlinks, and must not be inside `.git`. These checks run
 * whatever OMC_RESTRICT_TOOL_PATHS says: the Edit(...) permission rules cover built-in tools only, so this is the
 * boundary for patches.
 */
import type { PatchTarget } from './plan.js';
/**
 * Resolves a path of a patch to the file it names. `mustExist` is set for Delete File and Update File. For a file that
 * does not exist yet, the nearest existing directory above it is resolved through its symlinks, and the file is the path
 * below that real directory, so the checks and the write see the same place.
 * @throws PatchError when the path is outside the project, inside `.git`, or (with mustExist) missing.
 */
export declare function resolvePatchTarget(file: string, mustExist: boolean): PatchTarget;
/**
 * The nearest proper ancestor of `path` that `holds` accepts, found by walking `parentOf` upwards.
 * @throws PatchError when the walk reaches a fixed point of `parentOf` first. On Windows `dirname('Z:\\')` is `Z:\\`
 * again, so a drive or share that does not exist would never end the walk.
 */
export declare function nearestAncestor(path: string, holds: (candidate: string) => boolean, parentOf: (candidate: string) => string, file: string): string;
