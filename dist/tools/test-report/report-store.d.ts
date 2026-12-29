import { type ReportSnapshot } from './contracts.js';
export declare class TestReportStore {
    readonly workspaceRoot: string;
    private constructor();
    /** @param root The project root; it must be an existing directory. */
    static create(root: string): Promise<TestReportStore>;
    private id;
    /**
     * The snapshot directory under OMC's state root (getOmcRoot). Where the state root is inside the project, the root and
     * the cache directory must be real directories, so a link cannot send snapshots out of the project.
     */
    private cacheDirectory;
    load(reportId: string): Promise<ReportSnapshot>;
    importReport(relativePath: string): Promise<ReportSnapshot>;
}
