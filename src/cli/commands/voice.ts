/**
 * `omc voice` - local voice conversation: engine status, voice list and choice.
 * Errors go to stderr with exit code 1.
 */

import type { Command } from "commander";
import { readVoiceConfig, updateVoiceConfig } from "../../voice/config.js";
import { listenOnce } from "../../voice/listen.js";
import { normalizeTriggers, readWakeTriggers, runWakeDetector, writeWakeTriggers } from "../../voice/wake.js";
import { describeEngine } from "../../voice/tts.js";
import { saySpeech, speakLatest } from "../../voice/reply.js";
import {
  DEFAULT_VOICE_LIST_LIMIT,
  MAX_VOICE_LIST_LIMIT,
  listVoices,
  matchVoice,
} from "../../voice/voices.js";

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_VOICE_LIST_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`limit must be a positive whole number, got "${raw}"`);
  return Math.min(Number(raw), MAX_VOICE_LIST_LIMIT);
}

async function runAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(`omc voice: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

export function registerVoiceCommand(program: Command): void {
  const voice = program
    .command("voice")
    .description("Local voice conversation: read replies aloud and choose the voice");

  voice
    .command("status")
    .description("Show the speech engine, the switch and the chosen voice")
    .action(() =>
      runAction(async () => {
        const voiceId = readVoiceConfig().voiceId;
        console.log(`OMC_VOICE: ${process.env.OMC_VOICE === "1" ? "on" : "off"}`);
        console.log(`engine: ${describeEngine()}`);
        console.log(`voice: ${typeof voiceId === "string" && voiceId !== "" ? voiceId : "(engine default)"}`);
      }),
    );

  voice
    .command("list [limit]")
    .description(`List voices of the speech engine (default ${DEFAULT_VOICE_LIST_LIMIT}, at most ${MAX_VOICE_LIST_LIMIT})`)
    .action((limit?: string) =>
      runAction(async () => {
        const count = parseLimit(limit);
        const voices = await listVoices();
        for (const entry of voices.slice(0, count)) console.log(`${entry.id}\t${entry.name}`);
      }),
    );

  voice
    .command("listen")
    .description("Record one utterance and type its text into a tmux pane")
    .option("--pane <id>", "tmux pane id (default: TMUX_PANE); the pane must run Claude Code, the text is typed into it")
    .action((options: { pane?: string }) =>
      runAction(async () => {
        const pane = options.pane ?? process.env.TMUX_PANE;
        if (!pane) throw new Error("no pane: run inside tmux or pass --pane <id>");
        console.log(`voice: ${await listenOnce(pane)}`);
      }),
    );

  const wake = voice.command("wake").description("Wake words that start a voice turn");

  wake
    .command("get")
    .description("Show the wake triggers")
    .action(() =>
      runAction(async () => {
        for (const trigger of readWakeTriggers()) console.log(trigger);
      }),
    );

  wake
    .command("set <words...>")
    .description("Set the wake triggers, one argument per trigger (up to 32, 64 characters each)")
    .action((words: string[]) =>
      runAction(async () => {
        const triggers = normalizeTriggers(words);
        writeWakeTriggers(triggers);
        console.log(`wake: ${triggers.join(", ")}`);
      }),
    );

  wake
    .command("run")
    .description(
      "Run OMC_VOICE_WAKE_CMD; a line with a trigger records one utterance into the pane. Needs SoX (rec) or OMC_VOICE_REC_CMD: the ffmpeg fallback waits for ENTER, so it is not hands-free.",
    )
    .option("--pane <id>", "tmux pane id (default: TMUX_PANE); the pane must run Claude Code, the text is typed into it")
    .action((options: { pane?: string }) =>
      runAction(async () => {
        const pane = options.pane ?? process.env.TMUX_PANE;
        if (!pane) throw new Error("no pane: run inside tmux or pass --pane <id>");
        await runWakeDetector(
          process.env,
          readWakeTriggers(),
          async () => {
            console.log(`voice: ${await listenOnce(pane)}`);
          },
          (error) => console.error(`omc voice: ${error.message}`),
        );
      }),
    );

  voice
    .command("latest")
    .description("Read the last reply aloud, once: a reply that was read before is not read again")
    .action(() =>
      runAction(async () => {
        const outcome = await speakLatest(process.env);
        const messages = {
          spoken: "latest: spoken",
          "already-read": "latest: already read",
          "no-reply": "latest: no reply stored yet",
          empty: "latest: the reply has no words to say",
        } as const;
        console.log(messages[outcome]);
      }),
    );

  voice
    .command("say <text...>")
    .description("Say the text once; it is not stored as the last reply")
    .action((words: string[]) =>
      runAction(async () => {
        const started = await saySpeech(words.join(" "), process.env);
        console.log(started ? "say: speaking" : "say: the text has no words to say");
      }),
    );

  voice
    .command("set <voice...>")
    .description("Choose the voice by id, name or part of a name")
    .action((words: string[]) =>
      runAction(async () => {
        const chosen = matchVoice(await listVoices(), words.join(" "));
        updateVoiceConfig((section) => ({ ...section, voiceId: chosen.id }));
        console.log(`voice: ${chosen.id}`);
      }),
    );
}
