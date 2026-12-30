/**
 * One report run: collect every source, then store. Nothing is stored unless
 * every source succeeded, so a failing run leaves the previous report intact.
 */
import type { IntakeRunner } from '../cli/commands/intake.js';
import { type TeamReportData } from './aggregate.js';
import { type ReportPeriod } from './collect-github.js';
import type { MissionBoardSection } from './mission-board.js';
import type { TeamReportStore } from './store.js';
export interface GenerateOptions {
    period: ReportPeriod;
    orgs: string[];
    repos: string[];
    /** Discord channel snowflake; omitted when the report has no Discord part */
    discordChannel?: string;
    includeText?: boolean;
    now: Date;
}
/** Host seams: the gh runner, the Discord fetch, and the bot token from the notification profile. */
export interface GenerateDeps {
    runner?: IntakeRunner;
    fetchImpl?: typeof fetch;
    discordToken?: () => string | undefined;
    missionBoard?: () => MissionBoardSection;
}
export interface GenerateResult {
    id: number;
    data: TeamReportData;
}
export declare function validateScope(orgs: string[], repos: string[], discordChannel?: string): string | undefined;
export declare function generateTeamReport(options: GenerateOptions, store: TeamReportStore, deps?: GenerateDeps): Promise<GenerateResult>;
