import { type SessionTarget } from '../session-artifacts.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import type { SessionHistoryMatch, SessionHistorySearchOptions, SessionHistorySearchReport } from './types.js';
declare function parseSinceSpec(since?: string): number | undefined;
/** Project and legacy transcript targets of the current project; no session artifacts. */
declare function buildCurrentProjectTranscriptTargets(projectRoot: string, transcriptProjectRoots?: string[]): SessionTarget[];
declare function buildCurrentProjectTargets(projectRoot: string, transcriptProjectRoots?: string[]): SessionTarget[];
export declare function isConfinedPath(filePath: string, boundary: string): boolean;
export declare function buildAllProjectTargets(): SessionTarget[];
declare function isWithinProject(projectPath: string | undefined, projectRoots: string[]): boolean;
/**
 * The text of one transcript entry. With `visibleTextOnly`, only `text` blocks are returned: thinking, tool calls and
 * tool results are left out, as an imported conversation needs the visible turns alone.
 */
export declare function extractTranscriptTexts(entry: Record<string, unknown>, options?: {
    visibleTextOnly?: boolean;
}): string[];
interface MatchRetainer {
    add(match: SessionHistoryMatch): void;
    readonly retained: SessionHistoryMatch[];
    readonly totalMatches: number;
}
declare function createMatchRetainer(limit: number): MatchRetainer;
export declare function searchSessionHistory(rawOptions: SessionHistorySearchOptions): Promise<SessionHistorySearchReport>;
export { buildCurrentProjectTargets, buildCurrentProjectTranscriptTargets, encodeProjectPath, isWithinProject as __testingIsWithinProject, parseSinceSpec, createMatchRetainer as __testingCreateMatchRetainer, };
export type { SessionHistoryMatch, SessionHistorySearchOptions, SessionHistorySearchReport, } from './types.js';
