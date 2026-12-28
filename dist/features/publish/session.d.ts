import type { SessionTarget } from '../session-artifacts.js';
import type { PublishSession } from './render-html.js';
/** The messages of one session transcript from `listProjectTranscripts`, in file order. */
export declare function readSessionFile(target: SessionTarget): PublishSession;
