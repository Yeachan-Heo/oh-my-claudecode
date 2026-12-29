export declare const EXTRAGOAL_EXIT: Readonly<{
    APPROVED: 0;
    CONFIG: 2;
    CHANGES_REQUESTED: 10;
    NO_VERDICT: 11;
    SECRET: 12;
    ROUND_LIMIT: 13;
    INCOMPLETE_INPUT: 14;
}>;
export declare const EXTRAGOAL_HELP = "omc extragoal - external review gate for a finished branch\n\nUsage:\n  omc extragoal review --base <branch> --provider <codex|gemini> [--dispositions <file.json>]\n                       [--allow-same-family]\n  omc extragoal status\n\nRounds: round 1 plus at most two re-sign rounds. Rounds 2 and 3 need --dispositions with an entry per earlier\nconcern: {\"id\": \"R1-1\", \"fixed\": \"<commit>\"} or {\"id\": \"R1-1\", \"rebutted\": \"<text>\"}.\n\nExit codes:\n  0   approved (GO with a valid citation)\n  2   configuration error (arguments, default branch, dirty tree, missing dispositions, provider not allowed)\n  10  changes requested (STOP)\n  11  no valid verdict (format, token, citations, stale diff); the round is not used\n  12  refused: secret-like text in the diff; the provider was not called\n  13  round limit reached; escalate to the user\n  14  refused: a changed file is not shown to the reviewer in full (named on stderr); the provider was not called\n\nWindows: the prompt goes to the reviewer on stdin, so the Windows command-line limit does not apply to it.\n";
export declare function extragoalCommand(args: string[]): Promise<void>;
