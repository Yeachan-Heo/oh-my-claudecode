/**
 * Meeting transcript: spoken lines are appended to <id>.jsonl; every notes interval an isolated `claude -p` run turns
 * the transcript into <id>.notes.md with four sections; stop writes an end marker file and the loop ends with a last run.
 * Meeting ids are plain names, so an id never names a path outside the meetings directory.
 */
export declare const MEETING_ID_PATTERN: RegExp;
export declare const SPEAKER_MAX_CHARS = 80;
export declare const UTTERANCE_MAX_CHARS = 2000;
export declare const NOTES_SECTIONS: readonly ["Participants", "Decisions", "Tasks", "Risks"];
export interface Utterance {
    ts: string;
    speaker: string;
    text: string;
}
/** Runs one notes pass: takes the framed transcript and returns the notes document. */
export type NotesRunner = (input: string) => Promise<string>;
export declare function meetingsDir(): string;
/** Creates the meetings directory owner-only and repairs the mode of one created earlier with a wider mode. */
export declare function ensureMeetingsDir(): string;
/** A directory under the meetings directory, created owner-only and repaired if it already exists. */
export declare function ensureMeetingsSubdir(...parts: string[]): string;
export declare function transcriptPath(id: string): string;
export declare function notesPath(id: string): string;
/** Appends one line to the meeting. Refused after stop. */
export declare function appendUtterance(id: string, speaker: string, text: string, now?: Date): Utterance;
/**
 * The lines of a meeting in order. A meeting with no lines yet reads as empty. A line that does not parse or is not
 * an utterance object (a torn append after a crash) is skipped, so the lines around it still reach the notes.
 */
export declare function readUtterances(id: string): Utterance[];
export declare function isEnded(id: string): boolean;
/** The meetings with a transcript file, newest first, each with whether it ended. */
export declare function listMeetings(): Array<{
    id: string;
    ended: boolean;
}>;
/** Writes the end marker of a meeting. Stopping a stopped meeting changes nothing. */
export declare function markEnded(id: string, now?: Date): void;
/**
 * The transcript as text for the model: one line per utterance. When the lines do not fit `maxBytes`, the oldest go
 * and a line says how many were left out.
 */
export declare function renderTranscript(utterances: Utterance[], maxBytes?: number): string;
/** The default notes runner: one isolated `claude -p` run with the notes prompt. */
export declare function defaultNotesRunner(input: string): Promise<string>;
/**
 * One notes pass. Returns false, and runs nothing, when the meeting has no lines yet. Output without all four
 * sections is refused, so the notes file never holds a partial document from an earlier pass.
 */
export declare function writeNotes(id: string, runner?: NotesRunner): Promise<boolean>;
export interface TranscriptLoopOptions {
    notesIntervalMs: number;
    /** Time between checks of the end marker. */
    pollMs?: number;
    /** Sleeps between checks; a test passes its own clock. */
    wait?: (ms: number) => Promise<void>;
    runner?: NotesRunner;
}
/**
 * Runs notes every `notesIntervalMs` until the meeting is stopped, then one last pass. A failed pass is reported on
 * stderr and the loop goes on, so one bad model answer does not end the recording. A failed last pass rejects.
 * Resolves with true when the last pass wrote notes, false when the meeting has no lines.
 */
export declare function runTranscriptLoop(id: string, options: TranscriptLoopOptions): Promise<boolean>;
