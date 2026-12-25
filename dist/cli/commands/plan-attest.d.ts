export interface PlanAttestOptions {
    file?: string;
    checkboxOnly?: boolean;
    show?: boolean;
    clear?: boolean;
    target?: string;
}
export interface PlanAttestRun {
    exitCode: number;
    output: string;
}
/**
 * `omc plan attest [file] [--checkbox-only] [--show | --clear] [--target <selector>]`.
 * Without a file or `--target` the plan is the only PRD under `.omc/plans/`. Usage and selector errors exit 2.
 */
export declare function runPlanAttest(options: PlanAttestOptions, cwd: string): PlanAttestRun;
export declare function planAttestCommand(options: PlanAttestOptions): void;
