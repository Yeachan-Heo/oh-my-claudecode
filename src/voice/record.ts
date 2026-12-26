/**
 * Records one utterance to a WAV file.
 *
 * OMC_VOICE_REC_CMD is an argv template with `{audio_path}`; it runs until it
 * exits by itself. Without it SoX `rec` records and stops after two seconds of
 * silence, with at most 30 seconds. If `rec` is not installed, ffmpeg records
 * from the default input until ENTER is pressed (Linux: pulse, macOS: avfoundation).
 * The ENTER-to-stop mode follows aider website/docs/usage/voice.md (Apache-2.0).
 */

import { spawn } from "child_process";
import { createInterface } from "readline";
import { engineEnv, splitArgv } from "./tts.js";

const REC_MAX_SECONDS = 30;

/** The recorder is not installed: the program named by the call is not on PATH. */
class RecorderNotFoundError extends Error {}

export interface RecordOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function runToExit(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: "ignore", windowsHide: true });
    child.on("error", (error) => {
      const message = `recorder ${cmd} failed to start: ${error.message}`;
      reject((error as NodeJS.ErrnoException).code === "ENOENT" ? new RecorderNotFoundError(message) : new Error(message));
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`recorder ${cmd} ended with exit code ${code}`));
    });
  });
}

/**
 * ffmpeg until ENTER; SIGINT lets ffmpeg finish the WAV header. ffmpeg also stops after REC_MAX_SECONDS. Without a
 * terminal no ENTER can come (stdin is closed or a pipe), so the call refuses up front instead of recording until killed.
 */
function recordUntilEnter(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  if (!process.stdin.isTTY) {
    return Promise.reject(
      new Error("recorder ffmpeg waits for ENTER and needs a terminal; install SoX (rec) or set OMC_VOICE_REC_CMD"),
    );
  }
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { env, stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
    const input = createInterface({ input: process.stdin });
    input.once("line", () => child.kill("SIGINT"));
    child.on("error", (error) => {
      input.close();
      reject(new Error(`recorder ffmpeg failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      input.close();
      if (code === 0 || code === 255) resolve();
      else reject(new Error(`recorder ffmpeg ended with exit code ${code}`));
    });
  });
}

function recorderCommand(env: NodeJS.ProcessEnv): string {
  return env.OMC_VOICE_REC_CMD?.trim() ?? "";
}

export async function recordUtterance(audioPath: string, options: RecordOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const childEnv = engineEnv(env);
  const configured = recorderCommand(env);
  if (configured) {
    const [cmd, ...args] = splitArgv(configured).map((token) => token.replace("{audio_path}", audioPath));
    await runToExit(cmd, args, childEnv);
    return;
  }
  try {
    await runToExit(
      "rec",
      ["-q", "-r", "16000", "-c", "1", audioPath, "trim", "0", String(REC_MAX_SECONDS), "silence", "1", "0.1", "1%", "1", "2.0", "1%"],
      childEnv,
    );
    return;
  } catch (error) {
    if (!(error instanceof RecorderNotFoundError)) throw error;
  }
  if (platform === "linux") {
    await recordUntilEnter(["-hide_banner", "-loglevel", "error", "-y", "-f", "pulse", "-i", "default", "-ac", "1", "-ar", "16000", "-t", String(REC_MAX_SECONDS), audioPath], childEnv);
    return;
  }
  if (platform === "darwin") {
    await recordUntilEnter(["-hide_banner", "-loglevel", "error", "-y", "-f", "avfoundation", "-i", ":0", "-ac", "1", "-ar", "16000", "-t", String(REC_MAX_SECONDS), audioPath], childEnv);
    return;
  }
  throw new Error(`no recorder on ${platform}; install SoX (rec) or set OMC_VOICE_REC_CMD`);
}
