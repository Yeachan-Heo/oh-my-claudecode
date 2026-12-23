/**
 * Text encoding of a file for the text_read and text_edit tools. The encoding comes from the byte order mark, then
 * from valid UTF-8, then from a statistical guess (chardet) that must reach MIN_CONFIDENCE; otherwise the caller
 * names the encoding. Decoding and encoding use iconv-lite. A file is read only when its bytes decode and encode back
 * to the same bytes, so an edit cannot change bytes it did not mean to change.
 *
 * Idea from kilocode (MIT): detect the encoding of every text file it reads and write back in the same encoding.
 */

import chardet from 'chardet';
import iconv from 'iconv-lite';

type IconvEncoding = Parameters<typeof iconv.encode>[1];

/** A guess below this confidence (0 to 1) is refused, and the caller has to name the encoding. */
export const MIN_CONFIDENCE = 0.6;

/** The part of the file that the statistical guess reads. The round trip still checks the whole file. */
const GUESS_SAMPLE_BYTES = 64 * 1024;

/** The first bytes searched for NUL: a sign of a binary file, or of UTF-16 written without a byte order mark. */
const BINARY_SCAN_BYTES = 8 * 1024;

// Longest mark first: the UTF-32LE mark starts with the UTF-16LE mark.
const BOMS: readonly { name: string; bytes: readonly number[] }[] = [
  { name: 'utf-32le', bytes: [0xff, 0xfe, 0x00, 0x00] },
  { name: 'utf-32be', bytes: [0x00, 0x00, 0xfe, 0xff] },
  { name: 'utf-8', bytes: [0xef, 0xbb, 0xbf] },
  { name: 'utf-16le', bytes: [0xff, 0xfe] },
  { name: 'utf-16be', bytes: [0xfe, 0xff] },
];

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

const sameEncoding = (a: string, b: string): boolean =>
  a.toLowerCase().replace(/[^a-z0-9]/g, '') === b.toLowerCase().replace(/[^a-z0-9]/g, '');

function knownEncoding(name: string): IconvEncoding {
  if (!iconv.encodingExists(name)) throw new Error(`Unknown encoding: ${name}`);
  return name;
}

function sniffBom(bytes: Buffer): { name: string; bytes: Buffer } | null {
  for (const bom of BOMS) {
    if (bytes.length >= bom.bytes.length && bom.bytes.every((b, i) => bytes[i] === b)) {
      return { name: bom.name, bytes: bytes.subarray(0, bom.bytes.length) };
    }
  }
  return null;
}

function isValidUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function countLineEnds(text: string): { crlf: number; lf: number } {
  const crlf = text.split('\r\n').length - 1;
  return { crlf, lf: text.split('\n').length - 1 - crlf };
}

/** The line ends of a text: CRLF, LF, both (mixed), or none when the text has no line end. */
export function lineEndsOf(text: string): LineEnds {
  const { crlf, lf } = countLineEnds(text);
  if (crlf > 0 && lf > 0) return 'mixed';
  if (crlf > 0) return 'CRLF';
  return lf > 0 ? 'LF' : 'none';
}

/** The line end most lines of `text` use. An edit writes its new lines with it. */
export function dominantNewline(text: string): '\r\n' | '\n' {
  const { crlf, lf } = countLineEnds(text);
  return crlf > lf ? '\r\n' : '\n';
}

function guessEncoding(bytes: Buffer): { name: string; confidence: number } {
  // chardet reports confidence on a 0 to 100 scale.
  const best = chardet.analyse(bytes.subarray(0, GUESS_SAMPLE_BYTES))[0];
  if (!best) throw new Error('Could not detect the encoding: pass encoding.');
  const confidence = best.confidence / 100;
  const guess = `${best.name} at confidence ${confidence.toFixed(2)}`;
  // UTF-16 and UTF-32 are read only with a byte order mark, so a guess of them is refused.
  if (/^utf-?(16|32)/i.test(best.name) || confidence < MIN_CONFIDENCE || !iconv.encodingExists(best.name)) {
    throw new Error(`Could not detect the encoding (best guess: ${guess}): pass encoding.`);
  }
  return { name: best.name, confidence };
}

/**
 * Decode the bytes of a text file. `requested` is an encoding name that skips the detection; a byte order mark must
 * agree with it.
 * @throws Error when the encoding is unknown or not detected, the byte order mark disagrees, or the bytes do not
 *   decode and encode back to the same bytes.
 */
export function decodeTextFile(bytes: Buffer, requested?: string): DecodedTextFile {
  const bom = sniffBom(bytes);
  let encoding: string;
  let confidence = 1;
  let guessed = false;
  if (requested !== undefined) {
    knownEncoding(requested);
    if (bom && !sameEncoding(bom.name, requested)) {
      throw new Error(`The file starts with a ${bom.name} byte order mark, but encoding ${requested} was given.`);
    }
    encoding = requested;
  } else if (bom) {
    encoding = bom.name;
  } else if (bytes.subarray(0, BINARY_SCAN_BYTES).includes(0)) {
    throw new Error('The file has NUL bytes and no byte order mark: it is binary or UTF-16 without a mark. Pass encoding.');
  } else if (isValidUtf8(bytes)) {
    encoding = 'utf-8';
  } else {
    ({ name: encoding, confidence } = guessEncoding(bytes));
    guessed = true;
  }

  const body = bytes.subarray(bom ? bom.bytes.length : 0);
  const name = knownEncoding(encoding);
  const text = iconv.decode(body, name, { stripBOM: false });
  if (!iconv.encode(text, name).equals(body)) {
    throw new Error(`The bytes do not survive a round trip through ${encoding}, so the file is not read in that encoding.`);
  }
  return {
    encoding,
    bom: bom ? Buffer.from(bom.bytes) : Buffer.alloc(0),
    eol: lineEndsOf(text),
    confidence,
    guessed,
    text,
  };
}

/**
 * The bytes of `text` in the file's encoding, with its byte order mark in front.
 * @throws Error when a character of `text` is not held by the encoding (it would be replaced).
 */
export function encodeTextFile(file: Pick<DecodedTextFile, 'encoding' | 'bom'>, text: string): Buffer {
  const name = knownEncoding(file.encoding);
  const body = iconv.encode(text, name);
  if (iconv.decode(body, name, { stripBOM: false }) !== text) {
    throw new Error(`The text has a character that ${file.encoding} cannot hold; the file was not changed.`);
  }
  return Buffer.concat([file.bom, body]);
}
