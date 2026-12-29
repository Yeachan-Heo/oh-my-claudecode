/**
 * G.711 mu-law audio as Twilio Media Streams carries it (8 kHz, one byte per sample), and the 24 kHz 16-bit PCM of the
 * realtime voice session. The codec follows the G.711 reference algorithm; the resampling is linear.
 */
export declare function ulawDecodeSample(code: number): number;
export declare function ulawEncodeSample(sample: number): number;
/** Mu-law bytes to 16-bit PCM samples. */
export declare function ulawToPcm16(bytes: Uint8Array): Int16Array;
/** 16-bit PCM samples to mu-law bytes. */
export declare function pcm16ToUlaw(samples: Int16Array): Uint8Array;
/** 8 kHz to 24 kHz by linear interpolation: three output samples for each input sample. */
export declare function upsample8To24(samples: Int16Array): Int16Array;
/** 24 kHz to 8 kHz by averaging each group of three samples. A trailing partial group is dropped. */
export declare function downsample24To8(samples: Int16Array): Int16Array;
/** Little-endian bytes of 16-bit samples, as the realtime session carries them. */
export declare function pcm16ToBytes(samples: Int16Array): Buffer;
export declare function bytesToPcm16(bytes: Buffer): Int16Array;
