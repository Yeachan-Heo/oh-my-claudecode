import { describe, expect, it } from 'vitest';
import { blake3Hex } from '../artifact/blake3.js';

// Hash mode of the BLAKE3 reference test_vectors.json (first 32 bytes of each extended output). The input is the
// repeating byte pattern 0, 1, ..., 250, 0, 1, ...
const pattern = (length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => i % 251));

const VECTORS: ReadonlyArray<readonly [number, string]> = [
  [0, 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262'],
  [1, '2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213'],
  [2, '7b7015bb92cf0b318037702a6cdd81dee41224f734684c2c122cd6359cb1ee63'],
  [3, 'e1be4d7a8ab5560aa4199eea339849ba8e293d55ca0a81006726d184519e647f'],
  [4, 'f30f5ab28fe047904037f77b6da4fea1e27241c5d132638d8bedce9d40494f32'],
  [7169, 'a003fc7a51754a9b3c7fae0367ab3d782dccf28855a03d435f8cfe74605e7817'],
  [8192, 'aae792484c8efe4f19e2ca7d371d8c467ffb10748d8a5a1ae579948f718a2a63'],
  [8193, 'bab6c09cb8ce8cf459261398d2e7aef35700bf488116ceb94a36d0f5f1b7bc3b'],
  [16384, 'f875d6646de28985646f34ee13be9a576fd515f76b5b0a26bb324735041ddde4'],
  [31744, '62b6960e1a44bcc1eb1a611a8d6235b6b4b78f32e7abc4fb4c6cdcce94895c47'],
  [102400, 'bc3e3d41a1146b069abffad3c0d44860cf664390afce4d9661f7902e7943e085'],
];

describe('blake3Hex', () => {
  it.each(VECTORS)('matches the reference hash for %i bytes', (length, expected) => {
    expect(blake3Hex(pattern(length))).toBe(expected);
  });

  it('gives the Direct Upload asset ID of the documented hello.txt example', () => {
    // Asset ID = first 32 hex characters of BLAKE3(base64(bytes) + extension).
    const base64 = Buffer.from('Hello, World!').toString('base64');
    expect(blake3Hex(Buffer.from(`${base64}txt`)).slice(0, 32)).toBe('7d210d8a1c7bde2e87e5d0e0a8d701ba');
  });
});
