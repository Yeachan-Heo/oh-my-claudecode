/**
 * One voice turn: record, transcribe, and type the text into a tmux pane.
 * The configured stop phrase (voice.stopPhrase, default "stop") only stops speech.
 */

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { sendToPane } from "../features/rate-limit-wait/tmux-detector.js";
import { sanitizeReplyInput } from "../notifications/reply-listener.js";
import { readVoiceConfig } from "./config.js";
import { writeVoicePending } from "./pending.js";
import { recordUtterance } from "./record.js";
import { normalizePhrase, transcribe } from "./stt.js";
import { stopSpeaking } from "./tts.js";

export type ListenOutcome = "sent" | "stopped" | "empty";

const DEFAULT_STOP_PHRASE = "stop";

function stopPhrase(): string {
  const configured = readVoiceConfig().stopPhrase;
  return typeof configured === "string" && configured.trim() !== "" ? configured : DEFAULT_STOP_PHRASE;
}

/**
 * Records one utterance and returns what happened. Text goes to the pane with
 * Enter after sanitizeReplyInput; a stop phrase only interrupts speech.
 */
export async function listenOnce(paneId: string, env: NodeJS.ProcessEnv = process.env): Promise<ListenOutcome> {
  const workDir = mkdtempSync(join(tmpdir(), "omc-voice-"));
  const audioPath = join(workDir, "utterance.wav");
  try {
    await recordUtterance(audioPath, { env });
    const lang = env.OMC_VOICE_LANG?.trim() || "en";
    const { text } = await transcribe(audioPath, { env, lang });
    if (text === "") return "empty";
    if (normalizePhrase(text) === normalizePhrase(stopPhrase())) {
      stopSpeaking();
      return "stopped";
    }
    if (!sendToPane(paneId, sanitizeReplyInput(text), true)) {
      throw new Error(`pane ${paneId} did not take the text`);
    }
    writeVoicePending(paneId, Date.now());
    return "sent";
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
