/**
 * Text-to-speech engine for the Telegram voice notes.
 *
 * OMC_VOICE_TTS_WAV_CMD is the argv template for a file render (a Telegram voice note): it must contain
 * `{audio_path}`, the WAV file it writes, and `{text_path}` gets the text. `{voice}` is replaced inside each token
 * after the template is split, so a voice name or a path with spaces stays one argument (no shell). Without a template
 * the platform engine is used: `say` on macOS, `espeak-ng` on Linux.
 *
 * The engine runs with an environment that has no OMC variables and no
 * credentials (a name with a credential word such as KEY, TOKEN, SECRET or
 * PASSWORD as an underscore-delimited segment).
 * The argv template and the environment rules follow hermes-agent
 * apps/docs/content/en/user-guide/features/tts.md (MIT).
 */

import { spawn } from "child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export interface TtsOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Voice id or name passed to the engine; empty means the engine default. */
  voice?: string;
}

/** A WAV render that runs longer than this is ended and rejected, so a hung engine cannot hold its caller. */
const ENGINE_TIMEOUT_MS = 60_000;

/**
 * A name with a credential word as an underscore-delimited segment: FOO_API_KEY, GITHUB_TOKEN, DB_PASSWORD,
 * AWS_SECRET_ACCESS_KEY and AWS_ACCESS_KEY_ID. Matching the whole name, not just its suffix, keeps compound
 * credential names such as the AWS key pair out of the engine environment.
 */
const SECRET_NAME = /(^|_)(KEY|KEYS|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|CREDS)(_|$)/i;

/** Environment for the engine: no OMC_* variables and no credential-looking names. */
export function engineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("OMC_") || SECRET_NAME.test(name)) continue;
    out[name] = value;
  }
  return out;
}

/** Splits an argv template on whitespace; single and double quotes group a token. */
export function splitArgv(template: string, variable: string): string[] {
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
  if (quote) throw new Error(`${variable} has an unclosed quote`);
  if (inToken) tokens.push(current);
  return tokens;
}

function fill(token: string, values: Record<string, string>): string {
  return token.replace(/\{(text_path|audio_path|voice)\}/g, (_, key: string) => values[key] ?? "");
}

/**
 * The argv template of the speech engine: the configured one, else the platform engine. `synth` selects the engine's
 * form that writes a WAV file to {audio_path} instead of speaking.
 */
function engineTemplate(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, voice: string, synth = false): string[] {
  const configured = (synth ? env.OMC_VOICE_TTS_WAV_CMD : env.OMC_VOICE_TTS_CMD)?.trim();
  if (configured) return splitArgv(configured, synth ? "OMC_VOICE_TTS_WAV_CMD" : "OMC_VOICE_TTS_CMD");
  const voiceArgs = voice ? ["-v", "{voice}"] : [];
  if (platform === "darwin") {
    return synth
      ? ["say", ...voiceArgs, "-f", "{text_path}", "-o", "{audio_path}", "--data-format=LEI16@22050"]
      : ["say", ...voiceArgs, "-f", "{text_path}"];
  }
  if (platform === "linux") {
    return synth
      ? ["espeak-ng", ...voiceArgs, "-f", "{text_path}", "-w", "{audio_path}"]
      : ["espeak-ng", ...voiceArgs, "-f", "{text_path}"];
  }
  throw new Error(`no default voice engine on ${platform}; set ${synth ? "OMC_VOICE_TTS_WAV_CMD" : "OMC_VOICE_TTS_CMD"}`);
}

/**
 * Renders the text to a WAV file at wavPath with the engine and resolves once the engine has exited 0 and written the
 * file. The engine reads the text from a temporary directory, which is removed when the engine ends. The engine is ended
 * and the promise rejected after ENGINE_TIMEOUT_MS; a template without {audio_path} is rejected before the engine runs.
 */
export function synthesizeToFile(text: string, wavPath: string, options: TtsOptions = {}): Promise<void> {
  if (text.trim() === "") return Promise.reject(new Error("nothing to synthesize: the text is empty"));
  const env = options.env ?? process.env;
  let template: string[];
  try {
    template = engineTemplate(env, options.platform ?? process.platform, options.voice ?? "", true);
  } catch (error) {
    return Promise.reject(error);
  }
  // Checked before the engine runs: a template without {audio_path} would play the speech on this machine and then fail.
  if (!template.some((token) => token.includes("{audio_path}"))) {
    return Promise.reject(new Error("OMC_VOICE_TTS_WAV_CMD has no {audio_path}, so it cannot write the WAV file a voice note needs"));
  }
  const workDir = mkdtempSync(join(tmpdir(), "omc-tts-"));
  const textPath = join(workDir, "text.txt");
  writeFileSync(textPath, text, { mode: 0o600 });
  const [cmd, ...args] = template.map((token) =>
    fill(token, { text_path: textPath, audio_path: wavPath, voice: options.voice ?? "" }),
  );

  return new Promise((resolve, reject) => {
    const cleanup = () => rmSync(workDir, { recursive: true, force: true });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { stdio: "ignore", windowsHide: true, env: engineEnv(env) });
    } catch (error) {
      // A synchronous spawn failure (EINVAL for a .cmd file without a shell, for example) must not leave the text directory behind.
      cleanup();
      reject(new Error(`voice engine ${cmd} failed to start: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      cleanup();
      reject(new Error(`voice engine ${cmd} passed the time limit of ${ENGINE_TIMEOUT_MS} ms`));
    }, ENGINE_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      cleanup();
      reject(new Error(`voice engine ${cmd} failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      cleanup();
      if (code !== 0) return reject(new Error(`voice engine ${cmd} ended with exit code ${code}`));
      if (!existsSync(wavPath)) return reject(new Error(`voice engine ${cmd} did not write ${wavPath}`));
      resolve();
    });
  });
}

/**
 * Human-readable engine command. `none` when the platform has no default engine or the template
 * cannot be read (an unclosed quote). It does not check that the engine is installed on PATH.
 */
export function describeEngine(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  try {
    return engineTemplate(env, platform, "").join(" ");
  } catch {
    return "none (set OMC_VOICE_TTS_CMD)";
  }
}