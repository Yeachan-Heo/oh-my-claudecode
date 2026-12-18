/**
 * G.711 mu-law audio as Twilio Media Streams carries it (8 kHz, one byte per sample), and the 24 kHz 16-bit PCM of the
 * realtime voice session. The codec follows the G.711 reference algorithm; the resampling is linear.
 */

const BIAS = 0x84;
const CLIP = 32635;
const SEGMENT_END = [0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff, 0x3fff, 0x7fff];

export function ulawDecodeSample(code: number): number {
  const u = ~code & 0xff;
  const magnitude = (((u & 0x0f) << 3) + BIAS) << ((u & 0x70) >> 4);
  return u & 0x80 ? BIAS - magnitude : magnitude - BIAS;
}

export function ulawEncodeSample(sample: number): number {
  let value = sample;
  let mask = 0xff;
  if (value < 0) {
    value = -value;
    mask = 0x7f;
  }
  if (value > CLIP) value = CLIP;
  value += BIAS;
  let segment = 0;
  while (segment < SEGMENT_END.length && value > SEGMENT_END[segment]) segment += 1;
  if (segment >= SEGMENT_END.length) return 0x7f ^ mask;
  return ((segment << 4) | ((value >> (segment + 3)) & 0x0f)) ^ mask;
}

/** Mu-law bytes to 16-bit PCM samples. */
export function ulawToPcm16(bytes: Uint8Array): Int16Array {
  const samples = new Int16Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) samples[i] = ulawDecodeSample(bytes[i]);
  return samples;
}

/** 16-bit PCM samples to mu-law bytes. */
export function pcm16ToUlaw(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) bytes[i] = ulawEncodeSample(samples[i]);
  return bytes;
}

/** 8 kHz to 24 kHz by linear interpolation: three output samples for each input sample. */
export function upsample8To24(samples: Int16Array): Int16Array {
  const out = new Int16Array(samples.length * 3);
  for (let i = 0; i < samples.length; i += 1) {
    const current = samples[i];
    const next = i + 1 < samples.length ? samples[i + 1] : current;
    out[i * 3] = current;
    out[i * 3 + 1] = Math.round((2 * current + next) / 3);
    out[i * 3 + 2] = Math.round((current + 2 * next) / 3);
  }
  return out;
}

/** 24 kHz to 8 kHz by averaging each group of three samples. A trailing partial group is dropped. */
export function downsample24To8(samples: Int16Array): Int16Array {
  const out = new Int16Array(Math.floor(samples.length / 3));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Math.round((samples[i * 3] + samples[i * 3 + 1] + samples[i * 3 + 2]) / 3);
  }
  return out;
}

/** Little-endian bytes of 16-bit samples, as the realtime session carries them. */
export function pcm16ToBytes(samples: Int16Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

export function bytesToPcm16(bytes: Buffer): Int16Array {
  const copy = new Uint8Array(bytes.length - (bytes.length % 2));
  copy.set(bytes.subarray(0, copy.length));
  return new Int16Array(copy.buffer, 0, copy.length / 2);
}
