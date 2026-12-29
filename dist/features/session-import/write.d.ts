/** Create the imports directory (owner-only). */
export declare function makeImportsDir(dir: string): void;
/** Write one file of an import (owner-only). The temp-and-rename replaces a destination symlink instead of following it. */
export declare function writeImportFile(path: string, data: string): void;
