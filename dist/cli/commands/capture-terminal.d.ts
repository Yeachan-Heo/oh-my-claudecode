/**
 * `omc capture-terminal` - save a terminal pane, or saved ANSI text, as UI and TUI review evidence.
 *
 * `--pane` captures a tmux pane twice: plain text (`capture-pane -p -J`) and ANSI text (`capture-pane -e -p -J`). `-J` joins a
 * line that tmux wrapped, so masking sees a secret as one run. Text that the application wrapped itself (a line break and
 * indentation written by the program, as a TUI does) is not joined: masking runs per line, so a secret that the program
 * breaks across lines can leave its tail unmasked in all four files. A cmux or
 * herdr pane goes through the team pane capture, which returns plain text, so its ANSI file equals the plain file and
 * metadata records `ansi: false`. `--from-file` reads ANSI text that was saved earlier. Every run writes `terminal.txt`,
 * `terminal-ansi.txt`, `terminal.html` and `metadata.json` into the output directory.
 *
 * Masking is on by default (`--no-mask` turns it off). The masking pass has two costs for the reader of the evidence:
 * - When redaction or masking changes the plain text, the ANSI file and the HTML are written from the sanitized plain text with
 *   no colour, and `metadata.json` records `ansi: false`. An escape sequence inside a secret would split it for the patterns.
 *   Escape sequences other than SGR colour codes are dropped from the sanitized ANSI files.
 * - It also masks any run of 32 or more letters, digits, `+`, `_` and `-` that holds both a letter and a digit (a UUID,
 *   a 32-character hash, a long mixed identifier) as `***`. Such an id is gone from the evidence unless `--no-mask` is given.
 *
 * `--run <command>` starts the command in a private tmux server, sends the `--input` steps, captures the pane, and also
 * writes `terminal-raw.ansi` (the pane stream) and `terminal.png` (Chrome screenshot of `terminal.html`, skipped by
 * `--no-browser`). The command is left out of metadata.json. `--redact` and `--redact-regex` replace matches in every file
 * before masking. A run that cannot render terminal.png exits 1; metadata.json is still written, with `png: false` and
 * `png_error`. Chrome gets a throwaway profile, and `--no-sandbox` only when run as root.
 *
 * Redaction and masking act on the text between escape sequences, never inside one. The sanitized pane stream is written
 * after its pipe has closed, on every exit path (also a failed run and a signal); the raw stream lives in a private file until then.
 */
export interface CaptureTerminalOptions {
    pane?: string;
    fromFile?: string;
    /** Shell command to run in a private tmux pane; its output is captured. */
    run?: string;
    /** `--run` steps: `{Enter}`, `{WaitFor:text}`, or literal text sent as typed keys. */
    input?: string[];
    /** Pause before the `--run` capture, in milliseconds. Default: 500. */
    dwellMs?: number;
    /** Longest wait for one `{WaitFor:text}` step, in milliseconds. Default: 10000. */
    waitForTimeoutMs?: number;
    /** Written to metadata.json as `source_label` with `--run`. */
    sourceLabel?: string;
    /** Literal texts replaced with `***` in every evidence file before masking. */
    redact?: string[];
    /** Regular expressions whose matches are replaced with `***` in every evidence file before masking. */
    redactRegex?: string[];
    /** `false` when the caller passes `--no-browser`: no terminal.png is rendered. Default: rendered with `--run`. */
    browser?: boolean;
    out: string;
    cols?: number;
    rows?: number;
    /** Mask secrets in the captured text; `false` when the caller passes `--no-mask`. Default: masked. */
    mask?: boolean;
}
/**
 * Render SGR sequences as `span` elements: foreground and background colours (16 colours, the 256-colour palette and
 * truecolour), bold and reverse video. A sequence closes the open span and opens one with the new state, if it sets
 * anything. Every other escape sequence is dropped. Text is HTML-escaped.
 */
export declare function sgrToHtml(text: string): string;
/**
 * Run `omc capture-terminal`. Returns the exit code: 0 when the evidence is written, 2 for a usage error, 1 when the
 * capture or the write fails.
 */
export declare function captureTerminalCommand(options: CaptureTerminalOptions): Promise<number>;
