/**
 * Text of RTF files, for document_read. An RTF file is 7-bit text with control words (\par, \u322), control symbols
 * (\'hh is a byte of the code page, \{ is a brace) and groups in braces. The text is what remains when the control
 * words are taken out. Groups that hold no text (the font and colour tables, the generator, pictures, field
 * instructions) are skipped. The result is one text unit per line.
 */
import { type Document } from './units.js';
/** The units of an RTF file: its lines of text. */
export declare function readRtf(bytes: Buffer): Document;
