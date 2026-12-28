/**
 * Format detection for an explicit transcript or export file. Ported in spirit from gajae-code (MIT),
 * packages/coding-agent/src/session-import/detect.ts. Detection never guesses: a source that matches no
 * supported envelope is `unsupported_format`.
 */
import { type ImportFormat, type ImportProvider, type ImportProviderOption } from './types.js';
export interface DetectedFormat {
    provider: ImportProvider;
    format: ImportFormat;
}
/**
 * Detect the provider and format of `text`. `requested` narrows the choice; a source that matches another
 * provider fails with `format_mismatch`.
 */
export declare function detectSessionFormat(text: string, requested: ImportProviderOption | undefined): DetectedFormat;
