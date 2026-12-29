/**
 * The package root of the running omc. Kept apart from the installer, which loads the agent prompts when it is imported:
 * the feature panel and the other callers only need the root, so they must not load the installer.
 */
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
/**
 * Get the package root directory.
 * Works for both ESM (dist/utils/) and CJS bundles (bridge/).
 * When esbuild bundles to CJS, import.meta is replaced with {} so we
 * fall back to __dirname which is natively available in CJS.
 */
export function getPackageDir() {
    const resolveFromDir = (baseDir) => {
        const candidates = [
            join(baseDir, '..'),
            join(baseDir, '..', '..'),
            join(baseDir, '..', '..', '..'),
        ];
        for (const candidate of candidates) {
            if (existsSync(join(candidate, 'package.json'))) {
                return candidate;
            }
        }
        return candidates[0];
    };
    // CJS bundle path (bridge/cli.cjs) and test/dev source imports.
    if (typeof __dirname !== 'undefined') {
        return resolveFromDir(__dirname);
    }
    // ESM path (works in dev via ts/dist)
    try {
        const __filename = fileURLToPath(import.meta.url);
        const currentDir = dirname(__filename);
        return resolveFromDir(currentDir);
    }
    catch {
        // import.meta.url unavailable — last resort
        return process.cwd();
    }
}
export function getRuntimePackageRoot() {
    return getPackageDir();
}
