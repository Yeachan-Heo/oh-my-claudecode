/**
 * Speaks an assistant reply: speech text (speech-text.ts) then the engine (tts.ts), in the voice
 * saved by `omc voice set`. Called from the Stop hook only while OMC_VOICE=1, in the detached
 * process that scripts/lib/voice-speak.mjs starts.
 */

import { readVoiceConfig } from "./config.js";
import { speechText } from "./speech-text.js";
import { speak } from "./tts.js";

/** Returns true when a speech process was started. Empty speech text starts nothing. */
export async function speakReply(message: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const lang = env.OMC_VOICE_LANG?.trim() || "en";
  const text = await speechText(message, lang, { env });
  const voiceId = readVoiceConfig().voiceId;
  return speak(text, { env, voice: typeof voiceId === "string" ? voiceId : "" }) !== null;
}
