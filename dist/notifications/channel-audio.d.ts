/**
 * Converts a downloaded audio file to 16 kHz mono WAV and returns what the recognizer heard. A webhook file is fetched
 * before its session is chosen, so neither off-record nor disableExternalLLM can be checked: the recording is never
 * sent to a recognizer endpoint that is not on this machine.
 */
export declare function transcribeChannelAudio(audioPath: string): Promise<string>;
