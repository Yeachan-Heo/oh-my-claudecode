import * as fs from "fs";
import * as path from "path";
import { GLOBAL_STATE_DIR, getLocalStateDir } from "./state-paths.js";
import {
  StateLocation,
  type ListStatesOptions,
  type StateFileInfo,
} from "./types.js";

/**
 * Compile a simple glob (`*` matches anything) into an anchored RegExp.
 * Every other character is matched literally, so names like `a.b` and
 * `state(1)` do not match unintended names or create invalid regexes.
 */
function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp("^" + source + "$");
}

/**
 * List all state files
 *
 * Returns information about all state files in the specified location(s).
 */
export function listStates(options?: ListStatesOptions): StateFileInfo[] {
  const results: StateFileInfo[] = [];
  const includeLegacy = options?.includeLegacy ?? false;
  const pattern = options?.pattern;

  // Helper to check whether a state name matches the requested pattern.
  const matchesPattern = (name: string): boolean => {
    if (!pattern) return true;
    return globToRegExp(pattern).test(name);
  };

  // Helper to add state files from one directory.
  const addStatesFromDir = (
    dir: string,
    location: StateLocation,
    isLegacy: boolean = false,
  ) => {
    if (!fs.existsSync(dir)) return;

    try {
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;

        const name = file.slice(0, -5); // Remove .json
        if (!matchesPattern(name)) continue;

        const filePath = path.join(dir, file);
        const stats = fs.statSync(filePath);

        results.push({
          name,
          path: filePath,
          location,
          size: stats.size,
          modified: stats.mtime,
          isLegacy,
        });
      }
    } catch (error) {
      console.warn(`Failed to list states from ${dir}:`, error);
    }
  };

  // Check standard locations.
  if (!options?.location || options.location === StateLocation.LOCAL) {
    addStatesFromDir(getLocalStateDir(), StateLocation.LOCAL);
  }
  if (!options?.location || options.location === StateLocation.GLOBAL) {
    addStatesFromDir(GLOBAL_STATE_DIR, StateLocation.GLOBAL);
  }

  // Check legacy locations if requested.
  if (includeLegacy) {
    // Legacy locations are name-specific; there is no complete directory to scan.
  }

  return results;
}
