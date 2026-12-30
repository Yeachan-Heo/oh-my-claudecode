export type LegacyKind = 'doc' | 'xls' | 'ppt';
export type LegacyTarget = 'docx' | 'xlsx' | 'pptx';
/**
 * Converts a legacy file, then calls `read` with the converted file and its format. The temporary directory is removed
 * after `read` returns or throws.
 */
export declare function withConvertedLegacy<T>(path: string, kind: LegacyKind, read: (convertedPath: string, target: LegacyTarget) => Promise<T>): Promise<T>;
