/**
 * Human approval gate (graph runtime v2).
 *
 * Bridges the frozen HumanApprovalPrompter contract to a stdin/stdout y/n
 * prompt. Fail-closed by construction: stream EOF/closure, unrecognized
 * input after the single re-prompt, or any non-yes/no answer resolves to
 * "denied" (AC-14 / AC-14b: denied is a first-class recorded outcome).
 */
import { createInterface } from "readline";
/** Maps one raw input line to a decision, or null when unrecognized. */
function parseAnswer(raw) {
    const answer = raw.trim().toLowerCase();
    if (answer === "y" || answer === "yes") {
        return "approved";
    }
    if (answer === "n" || answer === "no") {
        return "denied";
    }
    return null;
}
/**
 * A prompter that always returns the given decision without touching any
 * stream. Used by runner unit tests and non-interactive invocations.
 */
export function createFixedApprovalGate(decision) {
    return {
        async prompt() {
            return decision;
        },
    };
}
/**
 * Interactive y/n gate over an injectable readable stream (default
 * process.stdin). Prompts via process.stdout.write only — never console.
 */
export function createStdinApprovalGate(input) {
    const stream = input ?? process.stdin;
    let readlineInterface = null;
    let streamClosed = false;
    /** Lines that arrived before any reader asked for them. */
    const bufferedLines = [];
    /** At most one reader waits at a time (prompts are sequential). */
    let waitingReader = null;
    /**
     * Created lazily at first prompt so the interface attaches while the
     * stream is still live. A single permanent line listener captures every
     * arriving line — readline emits lines whether or not a reader is
     * currently attached, so per-read listeners would drop buffered lines.
     */
    function getInterface() {
        if (readlineInterface === null) {
            readlineInterface = createInterface({ input: stream });
            readlineInterface.on("line", (line) => {
                if (waitingReader !== null) {
                    const reader = waitingReader;
                    waitingReader = null;
                    reader(line);
                }
                else {
                    bufferedLines.push(line);
                }
            });
            readlineInterface.on("close", () => {
                streamClosed = true;
                if (waitingReader !== null) {
                    const reader = waitingReader;
                    waitingReader = null;
                    reader(null);
                }
            });
        }
        // Node 24 throws ERR_USE_AFTER_CLOSE when resume() or pause() runs on a
        // closed interface, so neither may be called after the close event.
        if (!streamClosed) {
            readlineInterface.resume();
        }
        return readlineInterface;
    }
    /**
     * Pauses the interface after each answer, so a paused stdin does not keep the process alive. The interface is kept
     * rather than closed: closing it drops a last line that has no newline yet (`printf 'y\ny'`) before the next prompt.
     */
    function releaseInterface() {
        if (!streamClosed) {
            readlineInterface?.pause();
        }
    }
    /** Resolves with the next line, or null when the stream hit EOF/closed. */
    function readLine() {
        if (streamClosed) {
            return Promise.resolve(null);
        }
        const queued = bufferedLines.shift();
        if (queued !== undefined) {
            return Promise.resolve(queued);
        }
        getInterface();
        return new Promise((resolve) => {
            waitingReader = resolve;
        });
    }
    return {
        async prompt(request) {
            process.stdout.write(`\n[approval] ${request.node_id}: ${request.prompt_text}\nApprove? [y/n] `);
            try {
                let answer = await readLine();
                if (answer !== null) {
                    const parsed = parseAnswer(answer);
                    if (parsed !== null) {
                        return parsed;
                    }
                    // Unrecognized answer: re-prompt once, then default to denied.
                    process.stdout.write("Approve? [y/n] ");
                    answer = await readLine();
                }
                const retryParsed = answer === null ? null : parseAnswer(answer);
                return retryParsed === "approved" ? "approved" : "denied";
            }
            finally {
                releaseInterface();
            }
        },
    };
}
