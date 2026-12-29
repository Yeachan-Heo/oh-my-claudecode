import { existsSync, lstatSync, realpathSync } from "fs";
import { basename, dirname, join, resolve } from "path";
/**
 * Resolve a path through symlinks where possible, falling back to resolve for non-existent paths.
 * Walks up the directory tree to the nearest existing ancestor, resolves it via realpathSync,
 * then re-appends all non-existent segments. This handles macOS symlinks like /var -> /private/var
 * consistently regardless of how many intermediate directories are missing.
 */
export function safeRealpath(p, options = {}) {
    const strict = options.strict === true;
    const realpath = options.native === true ? realpathSync.native : realpathSync;
    try {
        return realpath(p);
    }
    catch (err) {
        if (strict && errorCode(err) !== "ENOENT")
            throw err;
        const segments = [];
        let current = resolve(p);
        while (!(strict ? lexists(current) : existsSync(current))) {
            segments.unshift(basename(current));
            const parent = dirname(current);
            if (parent === current)
                break; // filesystem root
            current = parent;
        }
        try {
            return join(realpath(current), ...segments);
        }
        catch (fallbackErr) {
            if (strict)
                throw fallbackErr;
            return resolve(p);
        }
    }
}
function errorCode(err) {
    return err.code;
}
/** True when the entry exists, including a dangling symlink. Throws on errors other than ENOENT. */
function lexists(p) {
    try {
        lstatSync(p);
        return true;
    }
    catch (err) {
        if (errorCode(err) === "ENOENT")
            return false;
        throw err;
    }
}
