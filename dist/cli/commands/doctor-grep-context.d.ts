/**
 * `omc doctor grep-context`: the state of the grep context hook on this machine. It reports the two switches,
 * whether ast-grep loads in this process, whether the CodeGraph binary runs, the age of its index, and the
 * status of the last search the hook handled (last.json in the temporary directory). It sends nothing and
 * changes no file.
 */
export interface GrepContextReport {
    switches: {
        context: boolean;
        graph: boolean;
    };
    astGrep: {
        available: boolean;
        reason: string | null;
        notInstalled: boolean;
        searched: string;
    };
    codegraph: {
        found: boolean;
        reason: string | null;
    };
    /** Minutes since the index was last written, or null when the project has no index. */
    indexAgeMinutes: number | null;
    last: {
        status: string;
        tool: string | null;
        at: string | null;
    } | null;
}
/** Prints the report and returns the exit code (0: the report was produced). */
export declare function doctorGrepContextCommand(options: {
    json: boolean;
}): Promise<number>;
