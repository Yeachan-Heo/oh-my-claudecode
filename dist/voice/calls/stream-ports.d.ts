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
/** Speech input of one call. Audio is what Twilio sends: 8 kHz mono mu-law. */
export interface Ears {
    hear(mulaw: Uint8Array): void;
    close(): void;
}
export interface EarsEvents {
    /** The callee has begun to speak. While the agent speaks this is an interruption. */
    started(): void;
    /** The line has probably ended; `text` is what `ended` will carry unless `resumed` comes first. */
    likelyEnded(text: string): void;
    resumed(): void;
    /** The line has ended. Never empty. */
    ended(text: string): void;
    /** A started line ended without words. */
    dropped(): void;
    /** Once, and nothing after it. */
    failed(reason: string): void;
}
export type OpenEars = (language: string, events: EarsEvents) => Promise<Ears>;
/** The Twilio media stream of one call. Audio to play is 16-bit PCM, mono, 8 kHz. */
export interface PhoneLine {
    play(pcm: Int16Array): void;
    /** Marks the end of the current utterance. `onPlayed` runs once when it has been heard; never after clear(). */
    endUtterance(onPlayed: () => void): void;
    /** Stops at once and drops what Twilio still holds. Returns how much of the current utterance was heard. */
    clear(): {
        heardMs: number;
        sentMs: number;
    };
    close(): void;
}
