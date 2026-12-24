/**
 * HUD wrapper template reader (TS side).
 *
 * Single source of truth for the `omc-hud.mjs` statusline wrapper body
 * used by `src/installer/index.ts` (`omc setup` / npm). The plugin path
 * (`scripts/hud-setup.mjs`) copies the same `.txt` file directly.
 */
/**
 * Returns the HUD wrapper script body, read from
 * `scripts/lib/hud-wrapper-template.txt`.
 *
 * @param packageDir Absolute path to the package root (caller-provided
 *   so this module stays free of `getPackageDir()` resolution logic).
 */
export declare function buildHudWrapper(packageDir: string): string;
