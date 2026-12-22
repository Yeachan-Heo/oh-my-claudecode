/** Root of the global OMC state directory (mirrors getGlobalOmcStateRoot in src/utils/paths.ts). */
export function getGlobalOmcStateRoot(): string;

/** A path under the global OMC state root. */
export function getGlobalOmcStatePath(...segments: string[]): string;
