import { type SessionTarget } from '../session-artifacts.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import type { SessionHistoryMatch, SessionHistorySearchOptions, SessionHistorySearchReport } from './types.js';
declare function parseSinceSpec(since?: string): number | undefined;
/** The roots that belong to a project: its root, the directory it was given as, and the main repository and Claude worktree parent of the root. */
export declare function currentProjectRootsOf(projectRoot: string, literalDirectory: string): string[];
/** Project and legacy transcript targets of the current project; no session artifacts. */
declare function buildCurrentProjectTranscriptTargets(projectRoot: string, transcriptProjectRoots?: string[]): SessionTarget[];
declare function buildCurrentProjectTargets(projectRoot: string, transcriptProjectRoots?: string[]): SessionTarget[];
export declare function isConfinedPath(filePath: string, boundary: string): boolean;
/** Roots a current-project search covers. `session search --pr` reads session bindings from the same roots. */
export declare function resolveCurrentSearchRoots(options: {
    workingDirectory?: string;
    workspaceOnly?: boolean;
}): string[];
export declare function buildAllProjectTargets(): SessionTarget[];
export declare function isWithinProject(projectPath: string | undefined, projectRoots: string[]): boolean;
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
/**
 * `rejectText` gets each matched text with its whitespace compacted and drops it when it returns true, before the match counts
 * toward the limit. Only the recall reader passes it, to skip its own recall_search calls and replies.
 */
export declare function searchSessionHistory(rawOptions: SessionHistorySearchOptions, rejectText?: (text: string) => boolean): Promise<SessionHistorySearchReport>;
export { buildCurrentProjectTargets, buildCurrentProjectTranscriptTargets, encodeProjectPath, isWithinProject as __testingIsWithinProject, parseSinceSpec, createMatchRetainer as __testingCreateMatchRetainer, };
export type { SessionHistoryMatch, SessionHistorySearchOptions, SessionHistorySearchReport, } from './types.js';
