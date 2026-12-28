/**
 * SQLite store for team reports (`~/.omc/team-reports/reports.sqlite`).
 * A report is written only after its collection succeeded, so a failed run
 * leaves the previous report in place. better-sqlite3 is loaded lazily: its
 * native binding may be missing, and that must not break the whole CLI.
 */
import type { TeamReportData } from './aggregate.js';
export interface ReportListItem {
    id: number;
    period: string;
    start: string;
    end: string;
    generatedAt: string;
    hasSummary: boolean;
}
export interface StoredReport {
    id: number;
    data: TeamReportData;
    summary: string | null;
}
export declare class TeamReportStore {
    private readonly db;
    readonly path: string;
    private constructor();
    static open(path: string): TeamReportStore;
    insert(data: TeamReportData): number;
    list(): ReportListItem[];
    get(id: number): StoredReport | undefined;
    /** Stores the model-written summary; returns false when the id does not exist. */
    setSummary(id: number, summary: string): boolean;
    close(): void;
}
