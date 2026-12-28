/**
 * Builds the prompt text from the structured fields of a generate_image call. Ported from the prompt assembly of the
 * source tool (gajae-code image-gen.ts assemblePrompt, MIT licence).
 */
import type { ImageArgs } from './schema.js';
export declare function buildPrompt(args: Pick<ImageArgs, 'subject' | 'action' | 'scene' | 'composition' | 'lighting' | 'style' | 'text' | 'changes'>): string;
