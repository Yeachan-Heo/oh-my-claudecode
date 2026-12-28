/**
 * GitHub activity for a team report. Reads only through `gh` (the same
 * IntakeRunner that `omc intake` uses), so tests inject a fake runner and no
 * network call happens here. Commits, pull requests and issues are read at
 * 100 items a page; every item is checked against the report window again on
 * this side, because the endpoints filter by different fields. A pull request
 * or issue counts by the time it was opened, and a commit by its commit date,
 * the field the commits endpoint filters on. Bot accounts are not counted. Commits come from the default branch only (the commits
 * endpoint without a sha), so work on another branch counts once it is merged into the default branch.
 */
import type { IntakeRunner } from '../cli/commands/intake.js';
export declare const REPORT_PERIODS: readonly ["day", "week", "month"];
export type ReportPeriod = (typeof REPORT_PERIODS)[number];
/**
 * The start of the calendar month before `end`, in local time: the same day and time, clamped to the last day of a shorter month.
 * A month window is therefore its real length (28 to 31 days), so no day falls between two monthly reports.
 */
export declare function calendarMonthStart(end: Date): Date;
/** A window that ends at the generation time: a day or a week has a fixed length, a month is the calendar month before. */
export interface ReportWindow {
    period: ReportPeriod;
    /** ISO 8601 UTC */
    start: string;
    /** ISO 8601 UTC */
    end: string;
}
export declare function reportWindow(period: ReportPeriod, now: Date): ReportWindow;
export declare function inWindow(at: string, window: ReportWindow): boolean;
export interface GithubEvent {
    source: 'github';
    kind: 'commit' | 'pr' | 'issue';
    /** owner/name */
    repo: string;
    /** GitHub login, or the commit author name when the commit has no linked login */
    person: string;
    /** ISO 8601 */
    at: string;
}
export interface GithubScope {
    orgs: string[];
    repos: string[];
}
export interface GithubCollection {
    events: GithubEvent[];
    warnings: string[];
}
/**
 * Splits `gh api --paginate` output. Each page is printed as its own JSON
 * value, so the stream is a sequence of arrays (or objects). Brackets inside
 * strings are skipped, so a commit message such as `fix ][` does not split a page.
 */
export declare function parseJsonPages(text: string): unknown[];
/**
 * Collects activity for the scope's organisations and repositories. A repository the user named with --repo fails the
 * collection when a gh call fails. A repository found through an org skips a part that has no data and adds a warning; any
 * other gh failure fails the collection.
 */
export declare function collectGithub(scope: GithubScope, window: ReportWindow, runner?: IntakeRunner): GithubCollection;
