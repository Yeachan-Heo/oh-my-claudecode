import type { SessionTarget } from './session-artifacts.js';
export interface SessionFile extends SessionTarget {
    mtimeMs: number;
    size: number;
}
export declare function getSessionFile(target: SessionTarget | SessionFile): SessionFile;
export declare function uniqueSortedTargets(targets: SessionTarget[]): SessionFile[];
