/**
 * `omc team-report`: periodic team activity reports from GitHub (and, with a
 * channel id, Discord). Registered only when OMC_TEAM_REPORT=1.
 *
 *   omc team-report generate --period day|week|month [--org X] [--repo o/r] [--json]
 *   omc team-report list
 *   omc team-report show <id>
 *   omc team-report status
 */
import { Command } from 'commander';
import type { IntakeRunner } from './intake.js';
import { type MissionBoardSection } from '../../team-report/mission-board.js';
/** Host seams: tests point the store at a temp file and inject the gh runner, the Discord fetch, the token and the clock. */
export interface TeamReportDeps {
    storePath: () => string;
    runner?: IntakeRunner;
    fetchImpl?: typeof fetch;
    discordToken: () => string | undefined;
    missionBoard: () => MissionBoardSection;
    now: () => Date;
}
export declare function defaultStorePath(): string;
/**
 * The bot token: the discord-bot notification profile, or else OMC_DISCORD_NOTIFIER_BOT_TOKEN alone. The profile needs a channel as
 * well as a token, and --discord-channel supplies the channel, so a token-only environment must still work here.
 */
export declare function defaultDiscordToken(): string | undefined;
export declare function teamReportCommand(overrides?: Partial<TeamReportDeps>): Command;
