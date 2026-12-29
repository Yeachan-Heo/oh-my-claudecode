/**
 * `omc board run` - runs the pending board tasks one at a time, each in a headless ralph session, then checks the task
 * with its verify command. One USD budget covers the whole run. A run is started by hand: it asks first, or needs `--yes`.
 *
 * The task list and the verify commands are read once, at the start. A session cannot change what runs.
 * A running task keeps its lease, renewed by the dispatcher. A task whose dispatcher died goes to the next run once the
 * lease has run out. A session that cannot renew its lease is killed and the task is left unfinished.
 */
export interface BoardRunOptions {
    cwd: string;
    /** The budget for the whole run, in USD. Must be positive. */
    maxUsd: number;
    /** Start without asking. Required when there is no terminal. */
    yes: boolean;
    /** Stdin and stdout are a terminal. */
    interactive: boolean;
    /** Asks the question and resolves true on yes. Called only when `yes` is not set. */
    confirm: (question: string) => Promise<boolean>;
    /** The claude binary the sessions start. */
    bin?: string;
    /** How often a running task's lease is renewed. */
    renewEveryMs?: number;
    print?: (line: string) => void;
    warn?: (line: string) => void;
}
/** Control characters become spaces, so text from a task never carries terminal codes onto the screen. */
export declare function terminalText(text: string): string;
/** A positive budget in USD from the command line, or null. */
export declare function parseMaxUsd(raw: string): number | null;
/** The numbers of the task files in the board folder, in order. An absent folder holds no tasks. */
export declare function listBoardTaskIds(cwd: string): Promise<string[]>;
/** Runs the board once. Returns the exit code: 0 when the run ends normally, 1 on a refusal or a lost lease, 128 plus the signal. */
export declare function runBoardDispatcher(options: BoardRunOptions): Promise<number>;
/**
 * A permission rule for every file under `dir`. Claude Code reads a leading `//` as an absolute path and matches Windows paths
 * in their POSIX form: a POSIX path already starts with `/`, while a drive path becomes `//c/...` (lowercase letter, no colon).
 * @internal Exported for testing.
 */
export declare function absoluteDirRule(tool: string, dir: string): string;
