/**
 * BLAKE3 in hash mode with a 32-byte output. Cloudflare Pages Direct Upload names each asset by the first 32 hex
 * characters of BLAKE3(base64(bytes) + extension) (manifest key in the deployment request). Node's crypto has no
 * BLAKE3 and the plan adds no dependency, so this follows the BLAKE3 specification. The tests check it against the
 * reference test vectors (https://github.com/BLAKE3-team/BLAKE3, Apache-2.0 or CC0).
 */

const IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;
const TWO_POW_32 = 4294967296;

function rotr(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function g(v: Uint32Array, a: number, b: number, c: number, d: number, mx: number, my: number): void {
  v[a] = (v[a] + v[b] + mx) >>> 0;
  v[d] = rotr(v[d] ^ v[a], 16);
  v[c] = (v[c] + v[d]) >>> 0;
  v[b] = rotr(v[b] ^ v[c], 12);
  v[a] = (v[a] + v[b] + my) >>> 0;
  v[d] = rotr(v[d] ^ v[a], 8);
  v[c] = (v[c] + v[d]) >>> 0;
  v[b] = rotr(v[b] ^ v[c], 7);
}

/** The 16 output words of one compression. The first eight are the new chaining value. */
function compress(cv: Uint32Array, block: Uint32Array, counter: number, blockLen: number, flags: number): Uint32Array {
  const v = new Uint32Array(16);
  v.set(cv, 0);
  v.set(IV.subarray(0, 4), 8);
  v[12] = counter >>> 0;
  v[13] = Math.floor(counter / TWO_POW_32);
  v[14] = blockLen;
  v[15] = flags;
  let m = block;
  for (let round = 0; round < 7; round++) {
    g(v, 0, 4, 8, 12, m[0]!, m[1]!);
    g(v, 1, 5, 9, 13, m[2]!, m[3]!);
    g(v, 2, 6, 10, 14, m[4]!, m[5]!);
    g(v, 3, 7, 11, 15, m[6]!, m[7]!);
    g(v, 0, 5, 10, 15, m[8]!, m[9]!);
    g(v, 1, 6, 11, 12, m[10]!, m[11]!);
    g(v, 2, 7, 8, 13, m[12]!, m[13]!);
    g(v, 3, 4, 9, 14, m[14]!, m[15]!);
    const next = new Uint32Array(16);
    for (let i = 0; i < 16; i++) next[i] = m[MSG_PERMUTATION[i]!]!;
    m = next;
  }
  for (let i = 0; i < 8; i++) {
    v[i] = (v[i]! ^ v[i + 8]!) >>> 0;
    v[i + 8] = (v[i + 8]! ^ cv[i]!) >>> 0;
  }
  return v;
}

/** One 64-byte block as little-endian words, zero-padded past `length`. */
function blockWords(data: Uint8Array, offset: number, length: number): Uint32Array {
  const words = new Uint32Array(16);
  for (let i = 0; i < length; i++) words[i >>> 2]! |= data[offset + i]! << (8 * (i & 3));
  return words;
}

/** The output of the last block of chunk `index`; for the root it carries the ROOT flag. */
function chunkOutput(data: Uint8Array, index: number, root: boolean): Uint32Array {
  const start = index * CHUNK_LEN;
  const length = Math.max(0, Math.min(CHUNK_LEN, data.length - start));
  const blocks = Math.max(1, Math.ceil(length / BLOCK_LEN));
  let cv: Uint32Array = IV;
  let out: Uint32Array = new Uint32Array(16);
  for (let b = 0; b < blocks; b++) {
    const blockLen = Math.min(BLOCK_LEN, length - b * BLOCK_LEN);
    let flags = (b === 0 ? CHUNK_START : 0) | (b === blocks - 1 ? CHUNK_END : 0);
    if (root && b === blocks - 1) flags |= ROOT;
    out = compress(cv, blockWords(data, start + b * BLOCK_LEN, blockLen), index, blockLen, flags);
    cv = out.subarray(0, 8);
  }
  return out;
}

function parentOutput(left: Uint32Array, right: Uint32Array, root: boolean): Uint32Array {
  const block = new Uint32Array(16);
  block.set(left, 0);
  block.set(right, 8);
  return compress(IV, block, 0, BLOCK_LEN, PARENT | (root ? ROOT : 0));
}

/** The largest power of two below `count`: the left side of a tree node over `count` chunks. */
function leftCount(count: number): number {
  let power = 1;
  while (power * 2 < count) power *= 2;
  return power;
}

function subtreeCv(data: Uint8Array, first: number, count: number): Uint32Array {
  if (count === 1) return chunkOutput(data, first, false).subarray(0, 8);
  const left = leftCount(count);
  return parentOutput(subtreeCv(data, first, left), subtreeCv(data, first + left, count - left), false).subarray(0, 8);
}

/** The 32-byte BLAKE3 hash of `input`. */
export function blake3(input: Uint8Array): Uint8Array {
  const chunks = Math.max(1, Math.ceil(input.length / CHUNK_LEN));
  const rootWords = chunks === 1
    ? chunkOutput(input, 0, true).subarray(0, 8)
    : parentOutput(
        subtreeCv(input, 0, leftCount(chunks)),
        subtreeCv(input, leftCount(chunks), chunks - leftCount(chunks)),
        true,
      ).subarray(0, 8);
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) view.setUint32(i * 4, rootWords[i]!, true);
  return out;
}

/** The 64-character lowercase hex form of {@link blake3}. */
export function blake3Hex(input: Uint8Array): string {
  return Buffer.from(blake3(input)).toString('hex');
}
