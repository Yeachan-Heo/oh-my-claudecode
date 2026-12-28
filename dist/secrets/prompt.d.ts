/**
 * Reads one line typed on a terminal without echo. Raw mode is on before the label is written, so a typed character is never
 * shown. Rejects when stdin is not a terminal (the caller then asks for --value-file), on Ctrl-C, on a value of more than one line,
 * and when the terminal ends or fails before the line does. Bracketed paste is on while the value is read and off when it ends, however
 * it ends, so a paste of several lines is refused even when its reads are split. A terminal without bracketed paste cannot tell a paste
 * from typing: a paste that arrives in one read is then refused, and one split over reads keeps its first line.
 * A refused paste is read to its end marker, so the rest of it never reaches the shell; Ctrl-C still ends the read at once.
 */
export declare function readHiddenValue(label: string, input?: NodeJS.ReadStream, output?: NodeJS.WriteStream): Promise<string>;
