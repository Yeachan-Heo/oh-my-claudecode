/**
 * OpenAI Images API adapter: POST <base>/images/generations for a new image and POST <base>/images/edits, a multipart
 * form, when there are source images. The request and reply shapes follow the Images API branch of the source tool
 * (gajae-code image-gen.ts, MIT licence). The Responses API route is not used.
 */
import type { ImageProvider } from '../types.js';
export declare const openaiImageProvider: ImageProvider;
