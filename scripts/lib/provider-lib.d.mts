/** Types of provider-lib.mjs (the TypeScript sources import it). */
export function packageRootOf(startDir: string): string;

/** Loads a CommonJS module of scripts/provider/lib by file name; the caller states the shape it uses. */
export function providerLib(name: string): unknown;
