/**
 * Gemini adapter: POST <base>/models/<model>:generateContent with the image response modality. The request and reply
 * shapes follow the Gemini branch of the source tool (gajae-code image-gen.ts, MIT licence).
 */
import type { ImageProvider } from '../types.js';
export declare const geminiImageProvider: ImageProvider;
