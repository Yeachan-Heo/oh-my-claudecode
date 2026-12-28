/**
 * Wake words. The detector is the user's own process (OMC_VOICE_WAKE_CMD, for
 * example openWakeWord). It receives the trigger list as JSON in
 * OMC_VOICE_WAKE_TRIGGERS and prints one line per detection. A line starts one
 * voice turn only when it contains a trigger; a line that arrives while a turn
 * runs is dropped, so one utterance is recorded once.
 */
import { spawn } from "child_process";
import { createInterface } from "readline";
import { updateVoiceConfig, readVoiceConfig } from "./config.js";
import { engineEnv, splitArgv } from "./tts.js";
export const DEFAULT_WAKE_TRIGGERS = ["hey omc"];
export const MAX_WAKE_TRIGGERS = 32;
export const MAX_WAKE_TRIGGER_LENGTH = 64;
/** Lower case, single spaces, outer spaces removed. The rule follows openclaw docs/nodes/voicewake.md (MIT). */
export function normalizeTrigger(text) {
    return text.trim().toLowerCase().replace(/\s+/g, " ");
}
/** Normalized, de-duplicated triggers; throws when the limits are broken. */
export function normalizeTriggers(words) {
    const triggers = [];
    for (const word of words) {
        const trigger = normalizeTrigger(word);
        if (trigger === "" || triggers.includes(trigger))
            continue;
        if (trigger.length > MAX_WAKE_TRIGGER_LENGTH) {
            throw new Error(`a wake trigger is at most ${MAX_WAKE_TRIGGER_LENGTH} characters: "${trigger.slice(0, 20)}..."`);
        }
        triggers.push(trigger);
    }
    if (triggers.length > MAX_WAKE_TRIGGERS) {
        throw new Error(`at most ${MAX_WAKE_TRIGGERS} wake triggers, got ${triggers.length}`);
    }
    if (triggers.length === 0)
        throw new Error("give at least one wake trigger");
    return triggers;
}
/**
 * The triggers saved by `wake set`, normalized the same way. A hand-edited list that is not an array of strings, that
 * is empty after normalization, or that breaks the limits of `wake set` gives the default list: an empty trigger would
 * match every detector line.
 */
export function readWakeTriggers() {
    const wake = readVoiceConfig().wake;
    const configured = typeof wake === "object" && wake !== null ? wake.triggers : undefined;
    if (!Array.isArray(configured) || !configured.every((item) => typeof item === "string"))
        return DEFAULT_WAKE_TRIGGERS;
    try {
        return normalizeTriggers(configured);
    }
    catch {
        return DEFAULT_WAKE_TRIGGERS;
    }
}
export function writeWakeTriggers(triggers) {
    updateVoiceConfig((section) => {
        const wake = typeof section.wake === "object" && section.wake !== null ? section.wake : {};
        return { ...section, wake: { ...wake, triggers } };
    });
}
/** A detector line wakes the assistant when it contains one trigger. */
export function lineWakes(line, triggers) {
    const normalized = normalizeTrigger(line);
    return normalized !== "" && triggers.some((trigger) => normalized.includes(trigger));
}
/**
 * Runs the detector and calls onWake for each wake line that contains a trigger.
 * At most one turn runs: a wake line that arrives during a turn is dropped. A
 * turn that fails goes to onTurnError at once, and the detector keeps running.
 * Rejects when OMC_VOICE_WAKE_CMD is missing, the detector exits non-zero, or it
 * is ended by a signal (named in the message). SIGINT, SIGTERM and SIGHUP to this
 * process end the detector, so it does not keep the microphone after omc stops.
 * The detector's stderr goes to this process's stderr.
 */
export async function runWakeDetector(env, triggers, onWake, onTurnError) {
    const configured = env.OMC_VOICE_WAKE_CMD?.trim();
    if (!configured)
        throw new Error("no wake detector: set OMC_VOICE_WAKE_CMD");
    const [cmd, ...args] = splitArgv(configured);
    const childEnv = { ...engineEnv(env), OMC_VOICE_WAKE_TRIGGERS: JSON.stringify(triggers) };
    await new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { env: childEnv, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
        const lines = createInterface({ input: child.stdout });
        const stopDetector = () => {
            child.kill("SIGTERM");
        };
        const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
        for (const signal of signals)
            process.on(signal, stopDetector);
        process.on("exit", stopDetector);
        const forget = () => {
            for (const signal of signals)
                process.off(signal, stopDetector);
            process.off("exit", stopDetector);
        };
        // The turn in flight; a wake line is taken only while it is idle, so the detector cannot queue turns.
        let turn = null;
        lines.on("line", (line) => {
            if (turn !== null || !lineWakes(line, triggers))
                return;
            turn = Promise.resolve()
                .then(() => onWake())
                .catch((error) => onTurnError(error instanceof Error ? error : new Error(String(error))))
                .finally(() => {
                turn = null;
            });
        });
        child.on("error", (error) => {
            forget();
            lines.close();
            reject(new Error(`wake detector ${cmd} failed to start: ${error.message}`));
        });
        child.on("close", (code, signal) => {
            forget();
            lines.close();
            void (turn ?? Promise.resolve()).then(() => {
                if (code === 0)
                    resolve();
                else if (signal !== null)
                    reject(new Error(`wake detector ${cmd} was ended by ${signal}`));
                else
                    reject(new Error(`wake detector ${cmd} ended with exit code ${code}`));
            });
        });
    });
}
