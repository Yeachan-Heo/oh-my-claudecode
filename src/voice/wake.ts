/**
 * Wake words. The detector is the user's own process (OMC_VOICE_WAKE_CMD, for
 * example openWakeWord). It receives the trigger list as JSON in
 * OMC_VOICE_WAKE_TRIGGERS and prints one line per detection; each detection
 * starts one voice turn.
 */

import { spawn } from "child_process";
import { createInterface } from "readline";
import { updateVoiceConfig, readVoiceConfig } from "./config.js";
import { engineEnv, splitArgv } from "./tts.js";

export const DEFAULT_WAKE_TRIGGERS = ["hey omc"];
export const MAX_WAKE_TRIGGERS = 32;
export const MAX_WAKE_TRIGGER_LENGTH = 64;

/** Lower case, single spaces, outer spaces removed. The rule follows openclaw docs/nodes/voicewake.md (MIT). */
export function normalizeTrigger(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Normalized, de-duplicated triggers; throws when the limits are broken. */
export function normalizeTriggers(words: string[]): string[] {
  const triggers: string[] = [];
  for (const word of words) {
    const trigger = normalizeTrigger(word);
    if (trigger === "" || triggers.includes(trigger)) continue;
    if (trigger.length > MAX_WAKE_TRIGGER_LENGTH) {
      throw new Error(`a wake trigger is at most ${MAX_WAKE_TRIGGER_LENGTH} characters: "${trigger.slice(0, 20)}..."`);
    }
    triggers.push(trigger);
  }
  if (triggers.length > MAX_WAKE_TRIGGERS) {
    throw new Error(`at most ${MAX_WAKE_TRIGGERS} wake triggers, got ${triggers.length}`);
  }
  if (triggers.length === 0) throw new Error("give at least one wake trigger");
  return triggers;
}

export function readWakeTriggers(): string[] {
  const wake = readVoiceConfig().wake;
  const configured = typeof wake === "object" && wake !== null ? (wake as Record<string, unknown>).triggers : undefined;
  return Array.isArray(configured) && configured.every((item) => typeof item === "string") && configured.length > 0
    ? configured
    : DEFAULT_WAKE_TRIGGERS;
}

export function writeWakeTriggers(triggers: string[]): void {
  updateVoiceConfig((section) => {
    const wake = typeof section.wake === "object" && section.wake !== null ? section.wake : {};
    return { ...section, wake: { ...wake, triggers } };
  });
}

/** A detector line wakes the assistant when it contains one trigger. */
export function lineWakes(line: string, triggers: string[]): boolean {
  const normalized = normalizeTrigger(line);
  return normalized !== "" && triggers.some((trigger) => normalized.includes(trigger));
}

/**
 * Runs the detector and calls onWake for each wake line, one at a time, until
 * the detector exits. A turn that fails goes to onTurnError at once, and the
 * detector keeps running. Rejects when OMC_VOICE_WAKE_CMD is missing or the
 * detector exits non-zero. The detector's stderr goes to this process's stderr.
 */
export async function runWakeDetector(
  env: NodeJS.ProcessEnv,
  triggers: string[],
  onWake: () => Promise<void>,
  onTurnError: (error: Error) => void,
): Promise<void> {
  const configured = env.OMC_VOICE_WAKE_CMD?.trim();
  if (!configured) throw new Error("no wake detector: set OMC_VOICE_WAKE_CMD");
  const [cmd, ...args] = splitArgv(configured);
  const childEnv = { ...engineEnv(env), OMC_VOICE_WAKE_TRIGGERS: JSON.stringify(triggers) };

  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { env: childEnv, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    const lines = createInterface({ input: child.stdout });
    // Turns run one after another; each one ends in onTurnError or in success, so the chain never rejects.
    let chain: Promise<void> = Promise.resolve();
    lines.on("line", (line) => {
      if (!lineWakes(line, triggers)) return;
      chain = chain
        .then(() => onWake())
        .catch((error: unknown) => onTurnError(error instanceof Error ? error : new Error(String(error))));
    });
    child.on("error", (error) => reject(new Error(`wake detector ${cmd} failed to start: ${error.message}`)));
    child.on("close", (code) => {
      lines.close();
      void chain.then(() => {
        if (code === 0) resolve();
        else reject(new Error(`wake detector ${cmd} ended with exit code ${code}`));
      });
    });
  });
}
