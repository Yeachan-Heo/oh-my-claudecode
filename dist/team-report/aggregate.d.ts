/**
 * Counts per person and per repository. Pure functions: the collectors hand in
 * events, the store keeps the result as JSON, and the template only renders it.
 */
import type { GithubEvent, ReportWindow } from './collect-github.js';
import type { DiscordMessage } from './collect-discord.js';
import type { MissionBoardSection } from './mission-board.js';
export interface PersonRow {
    person: string;
    commits: number;
    prs: number;
    issues: number;
    messages: number;
    /** Earliest and latest activity in the window, ISO 8601 */
    firstAt: string;
    lastAt: string;
}
export interface RepoRow {
    repo: string;
    commits: number;
    prs: number;
    issues: number;
}
export interface DiscordSection {
    channelId: string;
    messages: number;
    /** Message text, only when the report was generated with include-text */
    texts?: Array<{
        person: string;
        at: string;
        content: string;
    }>;
}
export interface TeamReportData {
    period: ReportWindow['period'];
    start: string;
    end: string;
    generatedAt: string;
    totals: {
        commits: number;
        prs: number;
        issues: number;
        messages: number;
    };
    people: PersonRow[];
    repos: RepoRow[];
    discord?: DiscordSection;
    missionBoard?: MissionBoardSection;
    warnings: string[];
}
export interface DiscordInput {
    channelId: string;
    includeText: boolean;
    messages: DiscordMessage[];
}
export interface BuildReportInput {
    window: ReportWindow;
    generatedAt: string;
    github: GithubEvent[];
    discord?: DiscordInput;
    missionBoard?: MissionBoardSection;
    warnings: string[];
}
export declare function buildReport(input: BuildReportInput): TeamReportData;
