import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
let loaded;
/** The installed OMC package directory, found from this module's location (also through the bridge CJS build); null if absent. */
function findPackageDir() {
    let directory = dirname(fileURLToPath(import.meta.url));
    for (;;) {
        const manifest = join(directory, "package.json");
        if (existsSync(manifest)) {
            const metadata = JSON.parse(readFileSync(manifest, "utf8"));
            if (metadata.name === "oh-my-claude-sisyphus")
                return directory;
        }
        const parent = dirname(directory);
        if (parent === directory)
            return null;
        directory = parent;
    }
}
/**
 * Repair command for a missing addon, with the package's absolute path so it runs from any directory.
 * `omc setup` runs the same script; a refused graph run prints this command.
 */
export function containedFsRepairCommand() {
    const packageDir = findPackageDir();
    const script = packageDir ? join(packageDir, "scripts", "postinstall-contained-fs.mjs") : join("scripts", "postinstall-contained-fs.mjs");
    return `node "${script}" --repair`;
}
/** Resolve from this installed module, including the bridge CJS import.meta polyfill. */
export function getNativeContainedFs() {
    if (loaded)
        return loaded;
    const packageDir = findPackageDir();
    if (!packageDir)
        throw new Error("Cannot locate the OMC package for the contained filesystem backend");
    const binary = join(packageDir, "native", `contained-fs-${process.platform}-${process.arch}.node`);
    try {
        loaded = createRequire(import.meta.url)(binary);
        return loaded;
    }
    catch (cause) {
        throw new Error(`The contained filesystem backend is unavailable at ${binary}. Repair it with ${containedFsRepairCommand()} before running graph or team commands.`, { cause });
    }
}
