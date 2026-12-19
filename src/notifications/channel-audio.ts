import { dirname, join } from "node:path";
import { transcribe } from "../voice/stt.js";
import { runFfmpeg } from "./telegram-voice.js";

/** Converts a downloaded audio file to 16 kHz mono WAV and returns what the recognizer heard. */
export async function transcribeChannelAudio(audioPath: string): Promise<string> {
  const wavPath = join(dirname(audioPath), "audio.wav");
  await runFfmpeg(["-i", audioPath, "-ar", "16000", "-ac", "1", wavPath]);
  return (await transcribe(wavPath)).text;
}
