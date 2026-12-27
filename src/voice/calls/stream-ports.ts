/** One MessagePack map per binary frame. */
export interface FishSocket {
  send(message: Record<string, unknown>): void;
  onMessage(listener: (message: Record<string, unknown>) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}
export type FishPath = '/v1/tts/live' | '/v1/asr/realtime';
export type OpenFishSocket = (path: FishPath, model: string) => Promise<FishSocket>;

/** Speech output. All audio is 16-bit PCM, mono, 8 kHz. */
export interface Mouth {
  speak(onAudio: (pcm: Int16Array) => void): Utterance;
  close(): void;
}
export interface Utterance {
  write(text: string): void;
  end(): void;
  /** No onAudio after this. */
  cancel(): void;
  /** Rejects on a Fish error. */
  readonly done: Promise<'finished' | 'cancelled'>;
}
export interface MouthOptions {
  voiceId: string;
  model: string;
  latency: 'low' | 'balanced';
}
export type OpenMouth = (open: OpenFishSocket, options: MouthOptions) => Promise<Mouth>;
