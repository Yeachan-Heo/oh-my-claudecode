/**
 * OpenRouter adapter: POST <base>/chat/completions, the prompt and the source images as one user message. The images
 * come back in the message: as data URLs, or as URLs that are downloaded. Ported from the OpenRouter branch of the
 * source tool (gajae-code image-gen.ts, MIT licence).
 */
import type { ImageProvider } from '../types.js';
export declare const openrouterImageProvider: ImageProvider;
