import { existsSync, lstatSync, realpathSync } from "fs";
import { basename, dirname, join, resolve } from "path";

export interface SafeRealpathOptions {
  /**
   * Fail closed. The nearest existing ancestor is found with lstat, so a
   * dangling symlink counts as existing and is not skipped. Any filesystem
   * error other than ENOENT throws instead of falling back to the lexical path.
   */
  strict?: boolean;
  /**
   * Resolve with realpathSync.native. On Windows the JS realpath keeps 8.3 short
   * names (GIT~1) as they are, so a path must be resolved natively to see the name it has on disk.
   */
  native?: boolean;
}

/**
 * Resolve a path through symlinks where possible, falling back to resolve for non-existent paths.
 * Walks up the directory tree to the nearest existing ancestor, resolves it via realpathSync,
 * then re-appends all non-existent segments. This handles macOS symlinks like /var -> /private/var
 * consistently regardless of how many intermediate directories are missing.
 */
export function safeRealpath(p: string, options: SafeRealpathOptions = {}): string {
  const strict = options.strict === true;
  const realpath = options.native === true ? realpathSync.native : realpathSync;
  try {
    return realpath(p);
  } catch (err) {
    if (strict && errorCode(err) !== "ENOENT") throw err;

    const segments: string[] = [];
    let current = resolve(p);
    while (!(strict ? lexists(current) : existsSync(current))) {
      segments.unshift(basename(current));
      const parent = dirname(current);
      if (parent === current) break; // filesystem root
      current = parent;
    }
    try {
      return join(realpath(current), ...segments);
    } catch (fallbackErr) {
      if (strict) throw fallbackErr;
      return resolve(p);
    }
  }
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** True when the entry exists, including a dangling symlink. Throws on errors other than ENOENT. */
function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return false;
    throw err;
  }
}
