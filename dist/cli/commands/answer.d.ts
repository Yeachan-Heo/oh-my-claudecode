export interface AnswerOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    /** The user's terminal: stdin and stdout are terminals. Defaults to the process's own. */
    terminal?: boolean;
    /** The text of `-`: the answer from stdin. Defaults to reading file descriptor 0. */
    readStdin?: () => string;
}
export interface AnswerCommandArgs {
    askId?: string;
    text?: string;
    drop?: string;
    fromScript?: boolean;
}
export interface AnswerCommandResult {
    code: number;
    stdout: string;
}
/**
 * No ask id: the open questions, one line each, and the files that cannot be read. An ask id with text (or `-` for stdin):
 * the answer, stored once, and the line that says who it goes to. `--drop <id>` rejects an open question.
 */
export declare function answerCommand(args: AnswerCommandArgs, options?: AnswerOptions): Promise<AnswerCommandResult>;
