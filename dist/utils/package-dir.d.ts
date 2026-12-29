/**
 * The package root of the running omc. Kept apart from the installer, which loads the agent prompts when it is imported:
 * the feature panel and the other callers only need the root, so they must not load the installer.
 */
/**
 * Get the package root directory.
 * Works for both ESM (dist/utils/) and CJS bundles (bridge/).
 * When esbuild bundles to CJS, import.meta is replaced with {} so we
 * fall back to __dirname which is natively available in CJS.
 */
export declare function getPackageDir(): string;
export declare function getRuntimePackageRoot(): string;
