import { dirname, join } from "node:path";
import { isLoopbackJevEndpoint } from "../../scripts/lib/jev-endpoint.mjs";
import { transcribe } from "../voice/stt.js";
import { runFfmpeg } from "./telegram-voice.js";

/**
 * Converts a downloaded audio file to 16 kHz mono WAV and returns what the recognizer heard. A webhook file is fetched
 * before its session is chosen, so neither off-record nor disableExternalLLM can be checked: the recording is never
 * sent to a recognizer endpoint that is not on this machine.
 */
export async function transcribeChannelAudio(audioPath: string): Promise<string> {
  const url = process.env.OMC_VOICE_STT_URL?.trim();
  if (!process.env.OMC_VOICE_STT_CMD?.trim() && url && !isLoopbackJevEndpoint(url)) {
    throw new Error("the session of this file is not known, so the recording is not sent to OMC_VOICE_STT_URL");
  }
  // Not audio.wav: a .wav upload is already audio.wav, and ffmpeg cannot write its output over its input.
  const wavPath = join(dirname(audioPath), "stt-input.wav");
  await runFfmpeg(["-i", audioPath, "-ar", "16000", "-ac", "1", wavPath]);
  return (await transcribe(wavPath)).text;
}
