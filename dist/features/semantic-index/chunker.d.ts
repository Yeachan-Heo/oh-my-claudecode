/**
 * Splits a source file into the chunks the semantic index embeds. Functions, classes and methods are found with
 * ast-grep and start a new chunk once the current one has CHUNK_MIN_CHARS characters; the rest is cut into chunks of at
 * most CHUNK_MAX_CHARS characters at line breaks. Only a line longer than CHUNK_MAX_CHARS is cut inside. Languages
 * without a parser, and Markdown, are cut at line boundaries in the same way. The chunks cover the file exactly: their
 * texts joined give the file content.
 */
export declare const CHUNK_MIN_CHARS = 100;
export declare const CHUNK_MAX_CHARS = 1000;
export interface Chunk {
    /** 1-based, inclusive. */
    startLine: number;
    endLine: number;
    text: string;
}
export declare function chunkSource(relPath: string, content: string): Promise<Chunk[]>;
