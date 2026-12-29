/**
 * Text encoding of a file for the text_read and text_edit tools. The encoding comes from the byte order mark, then
 * from valid UTF-8, then from a statistical guess (chardet) that must reach MIN_CONFIDENCE; otherwise the caller
 * names the encoding. Decoding and encoding use iconv-lite. A file is read only when its bytes decode and encode back
 * to the same bytes, so an edit cannot change bytes it did not mean to change.
 *
 * Idea from kilocode (MIT): detect the encoding of every text file it reads and write back in the same encoding.
 */
/** A guess below this confidence (0 to 1) is refused, and the caller has to name the encoding. */
export declare const MIN_CONFIDENCE = 0.6;
export type LineEnds = 'CRLF' | 'LF' | 'mixed' | 'none';
export interface DecodedTextFile {
    /** The encoding name: the one given, the one of the byte order mark, or the name chardet guessed. */
    encoding: string;
    /** The byte order mark, empty when the file has none. Written back unchanged. */
    bom: Buffer;
    eol: LineEnds;
    /** 1 for a byte order mark, valid UTF-8 or a named encoding; the guess otherwise. */
    confidence: number;
    /** True when the encoding is the statistical guess. A guess can be wrong on a short or mostly ASCII file, so a write needs the name. */
    guessed: boolean;
    /** The text without the byte order mark. */
    text: string;
}
/** The line ends of a text: CRLF, LF, both (mixed), or none when the text has no line end. */
export declare function lineEndsOf(text: string): LineEnds;
/** The line end most lines of `text` use. An edit writes its new lines with it. */
export declare function dominantNewline(text: string): '\r\n' | '\n';
/**
 * Decode the bytes of a text file. `requested` is an encoding name that skips the detection; a byte order mark must
 * agree with it.
 * @throws Error when the encoding is unknown or not detected, the byte order mark disagrees, or the bytes do not
 *   decode and encode back to the same bytes.
 */
export declare function decodeTextFile(bytes: Buffer, requested?: string): DecodedTextFile;
/**
 * The bytes of `text` in the file's encoding, with its byte order mark in front.
 * @throws Error when a character of `text` is not held by the encoding (it would be replaced).
 */
export declare function encodeTextFile(file: Pick<DecodedTextFile, 'encoding' | 'bom'>, text: string): Buffer;
