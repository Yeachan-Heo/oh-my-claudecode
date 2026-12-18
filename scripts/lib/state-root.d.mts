/** Types of state-root.mjs (the TypeScript sources import the state root resolver). */

/** The absolute .omc root of a directory, honoring OMC_STATE_DIR. */
export function resolveOmcStateRoot(directory: string): Promise<string>;
