import type { SessionFrictionReport, SessionFrictionReportOptions } from './types.js';
export declare function generateSessionFrictionReport(rawOptions?: SessionFrictionReportOptions): Promise<SessionFrictionReport>;
export declare function generateSessionFrictionReportWithMatchCount(rawOptions: SessionFrictionReportOptions): Promise<{
    report: SessionFrictionReport;
    matchingSessions: number;
}>;
export type { SessionFrictionHygiene, SessionFrictionReport, SessionFrictionReportOptions, SessionFrictionSession, SessionFrictionSignal, } from './types.js';
