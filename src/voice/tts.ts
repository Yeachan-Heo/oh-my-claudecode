/**
 * Text-to-speech engine for the local voice conversation.
 *
 * OMC_VOICE_TTS_CMD is an argv template (no shell): `{text_path}`, `{audio_path}`
 * and `{voice}` are replaced inside each token after the template is split, so
 * a voice name or a path with spaces stays one argument. Without the template
 * the platform engine is used: `say` on macOS, `espeak-ng` on Linux.
 *
 * The engine runs with an environment that has no OMC variables and no
 * credentials (names ending in _API_KEY, _TOKEN, _SECRET or _PASSWORD).
 * The argv template and the environment rules follow hermes-agent
 * apps/docs/content/en/user-guide/features/tts.md (MIT).
 */

import { spawn } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { getGlobalOmcStateRoot } from "../utils/paths.js";

export interface TtsOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Voice id or name passed to the engine; empty means the engine default. */
  voice?: string;
}

interface EngineCommand {
  /** Argv template with {text_path}, {audio_path} and {voice} placeholders. */
  template: string[];
}

const SPEAKER_PID_FILE = "voice-speaker.pid";

/** Runs in a detached node process: starts the engine, removes the text file when the engine ends. */
const RUNNER_SCRIPT = `
const { spawn } = require("child_process");
const { unlinkSync } = require("fs");
const [textPath, cmd, ...args] = process.argv.slice(1);
const cleanup = () => { try { unlinkSync(textPath); } catch {} };
const child = spawn(cmd, args, { stdio: "ignore" });
child.on("error", () => { cleanup(); process.exit(1); });
child.on("exit", (code) => { cleanup(); process.exit(code ?? 1); });
`;

const SECRET_SUFFIX = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/;

/** Environment for the engine: no OMC_* variables and no credential-looking names. */
export function engineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("OMC_") || SECRET_SUFFIX.test(name)) continue;
    out[name] = value;
  }
  return out;
}

/** Splits an argv template on whitespace; single and double quotes group a token. */
export function splitArgv(template: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (const ch of template) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) tokens.push(current);
      current = "";
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) throw new Error("OMC_VOICE_TTS_CMD has an unclosed quote");
  if (inToken) tokens.push(current);
  return tokens;
}

function fill(token: string, values: Record<string, string>): string {
  return token.replace(/\{(text_path|audio_path|voice)\}/g, (_, key: string) => values[key] ?? "");
}

function resolveEngine(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, voice: string, synth: boolean): EngineCommand {
  const configured = env.OMC_VOICE_TTS_CMD?.trim();
  if (configured) return { template: splitArgv(configured) };
  const voiceArgs = (flag: string) => (voice ? [flag, "{voice}"] : []);
  if (platform === "darwin") {
    return {
      template: synth
        ? ["say", ...voiceArgs("-v"), "-f", "{text_path}", "-o", "{audio_path}", "--data-format=LEI16@22050"]
        : ["say", ...voiceArgs("-v"), "-f", "{text_path}"],
    };
  }
  if (platform === "linux") {
    return {
      template: synth
        ? ["espeak-ng", ...voiceArgs("-v"), "-f", "{text_path}", "-w", "{audio_path}"]
        : ["espeak-ng", ...voiceArgs("-v"), "-f", "{text_path}"],
    };
  }
  throw new Error(`no default voice engine on ${platform}; set OMC_VOICE_TTS_CMD`);
}

function argvFor(engine: EngineCommand, values: Record<string, string>): string[] {
  return engine.template.map((token) => fill(token, values));
}

function speakerPidPath(): string {
  return join(getGlobalOmcStateRoot(), SPEAKER_PID_FILE);
}

function readSpeakerPid(): number | null {
  const path = speakerPidPath();
  if (!existsSync(path)) return null;
  const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Stops the speech started by speak(). The runner leads its own process group, so the group is signalled. */
export function stopSpeaking(): boolean {
  const pid = readSpeakerPid();
  rmSync(speakerPidPath(), { force: true });
  if (pid === null) return false;
  try {
    if (process.platform === "win32") process.kill(pid, "SIGTERM");
    else process.kill(-pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * Speaks the text in a detached process and records its pid in the state
 * directory. A speech already running is stopped first. Returns the pid, or
 * null when there is nothing to say.
 */
export function speak(text: string, options: TtsOptions = {}): number | null {
  if (text.trim() === "") return null;
  const env = options.env ?? process.env;
  const engine = resolveEngine(env, options.platform ?? process.platform, options.voice ?? "", false);
  stopSpeaking();

  const stateRoot = getGlobalOmcStateRoot();
  mkdirSync(stateRoot, { recursive: true });
  const textPath = join(stateRoot, `voice-speech-${randomUUID()}.txt`);
  writeFileSync(textPath, text, { mode: 0o600 });
  const [cmd, ...args] = argvFor(engine, { text_path: textPath, voice: options.voice ?? "" });
  const child = spawn(process.execPath, ["-e", RUNNER_SCRIPT, textPath, cmd, ...args], {
    detached: true,
    stdio: "ignore",
    env: engineEnv(env),
  });
  child.unref();
  if (child.pid === undefined) {
    rmSync(textPath, { force: true });
    throw new Error("could not start the speech process");
  }
  writeFileSync(speakerPidPath(), String(child.pid), { mode: 0o600 });
  return child.pid;
}

/** Human-readable engine command for `omc voice status`; `none` when no engine is available. */
export function describeEngine(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  try {
    return resolveEngine(env, platform, "", false).template.join(" ");
  } catch {
    return "none (set OMC_VOICE_TTS_CMD)";
  }
}

/** Renders the text to a WAV file with the engine and resolves when the file exists. */
export function synthesizeToFile(text: string, wavPath: string, options: TtsOptions = {}): Promise<void> {
  if (text.trim() === "") return Promise.reject(new Error("nothing to synthesize: the text is empty"));
  const env = options.env ?? process.env;
  let engine: EngineCommand;
  try {
    engine = resolveEngine(env, options.platform ?? process.platform, options.voice ?? "", true);
  } catch (error) {
    return Promise.reject(error);
  }
  const workDir = mkdtempSync(join(tmpdir(), "omc-tts-"));
  const textPath = join(workDir, "text.txt");
  writeFileSync(textPath, text, { mode: 0o600 });
  const [cmd, ...args] = argvFor(engine, { text_path: textPath, audio_path: wavPath, voice: options.voice ?? "" });

  return new Promise((resolve, reject) => {
    const cleanup = () => rmSync(workDir, { recursive: true, force: true });
    const child = spawn(cmd, args, { stdio: "ignore", env: engineEnv(env) });
    child.on("error", (error) => {
      cleanup();
      reject(new Error(`voice engine ${cmd} failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      cleanup();
      if (code !== 0) return reject(new Error(`voice engine ${cmd} ended with exit code ${code}`));
      if (!existsSync(wavPath)) return reject(new Error(`voice engine ${cmd} did not write ${wavPath}`));
      resolve();
    });
  });
}
