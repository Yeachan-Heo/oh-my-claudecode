/**
 * Report of one run: report.md for people and trajectory.json for machines. Both are built from the run files
 * (run.json, iterations.jsonl, assessments/) and call no model.
 */
export declare function writeReport(runDir: string): {
    reportPath: string;
    trajectoryPath: string;
};
