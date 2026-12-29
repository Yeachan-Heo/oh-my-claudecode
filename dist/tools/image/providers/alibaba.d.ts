/**
 * Alibaba (Bailian) adapter: the synchronous multimodal-generation endpoint. The reply names each image by an OSS URL
 * that is valid for about a day, so each one is downloaded at once. The request and reply shapes follow the Alibaba
 * branch of the source tool (gajae-code image-gen.ts, MIT licence).
 */
import type { ImageProvider } from '../types.js';
export declare const alibabaImageProvider: ImageProvider;
