export declare const UNPARSED_FAMILY = "unparsed";
export declare const ASSIGNMENT_FAMILY = "(assignment)";
export declare const CLASSIFY_LIMIT = 500;
export declare function rewritableVerdicts(calls: ReadonlyArray<{
    command: string;
    resultBytes: number;
}>): Map<string, boolean | null> | null;
export interface FamilyTotal {
    name: string;
    commands: number;
    bytes: number;
}
export interface DiscoverTotals {
    commands: number;
    resultBytes: number;
    rewritable: number | null;
    rewritableBytes: number | null;
    distinct: number;
    unanswered: number | null;
    adoption: number;
    families: FamilyTotal[];
}
export interface DiscoverReport extends DiscoverTotals {
    sessions: number;
    podagenci: {
        commands: number;
        resultBytes: number;
    };
}
export declare function discoverTotals(calls: ReadonlyArray<{
    command: string;
    resultBytes: number;
}>, verdicts: Map<string, boolean | null> | null): DiscoverTotals;
export declare function formatDiscover(report: DiscoverReport): string;
export declare function commandFamilies(command: string): string[];
