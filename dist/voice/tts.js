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
import { killProcessTreeSync } from "../platform/process-utils.js";
/** A WAV render that runs longer than this is ended and rejected, so a hung engine cannot hold its caller. */
const ENGINE_TIMEOUT_MS = 60_000;
/**
 * A name with a credential word as an underscore-delimited segment: FOO_API_KEY, GITHUB_TOKEN, DB_PASSWORD,
 * AWS_SECRET_ACCESS_KEY and AWS_ACCESS_KEY_ID. Matching the whole name, not just its suffix, keeps compound
 * credential names such as the AWS key pair out of the engine environment.
 */
const SECRET_NAME = /(^|_)(KEY|KEYS|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|CREDS)(_|$)/i;
/** Environment for the engine: no OMC_* variables and no credential-looking names. */
export function engineEnv(env) {
    const out = {};
    for (const [name, value] of Object.entries(env)) {
        if (value === undefined || name.startsWith("OMC_") || SECRET_NAME.test(name))
            continue;
        out[name] = value;
    }
    return out;
}
/** Splits an argv template on whitespace; single and double quotes group a token. */
export function splitArgv(template, variable) {
    const tokens = [];
    let current = "";
    let quote = null;
    let inToken = false;
    for (const ch of template) {
        if (quote) {
            if (ch === quote)
                quote = null;
            else
                current += ch;
        }
        else if (ch === '"' || ch === "'") {
            quote = ch;
            inToken = true;
        }
        else if (/\s/.test(ch)) {
            if (inToken)
                tokens.push(current);
            current = "";
            inToken = false;
        }
        else {
            current += ch;
            inToken = true;
        }
    }
    if (quote)
        throw new Error(`${variable} has an unclosed quote`);
    if (inToken)
        tokens.push(current);
    return tokens;
}
function fill(token, values) {
    return token.replace(/\{(text_path|audio_path|voice)\}/g, (_, key) => values[key] ?? "");
}
/**
 * The argv template of the file render: OMC_VOICE_TTS_WAV_CMD, else the platform engine's form that writes {audio_path}.
 */
function engineTemplate(env, platform, voice) {
    const configured = env.OMC_VOICE_TTS_WAV_CMD?.trim();
    if (configured)
        return splitArgv(configured, "OMC_VOICE_TTS_WAV_CMD");
    const voiceArgs = voice ? ["-v", "{voice}"] : [];
    if (platform === "darwin") {
        return ["say", ...voiceArgs, "-f", "{text_path}", "-o", "{audio_path}", "--data-format=LEI16@22050"];
    }
    if (platform === "linux") {
        return ["espeak-ng", ...voiceArgs, "-f", "{text_path}", "-w", "{audio_path}"];
    }
    throw new Error(`no default voice engine on ${platform}; set OMC_VOICE_TTS_WAV_CMD`);
}
/**
 * Renders the text to a WAV file at wavPath with the engine and resolves once the engine has exited 0 and written the
 * file. The engine reads the text from a temporary directory, which is removed when the engine ends. The engine is ended
 * and the promise rejected after ENGINE_TIMEOUT_MS; a template without {audio_path} is rejected before the engine runs.
 */
export function synthesizeToFile(text, wavPath, options = {}) {
    if (text.trim() === "")
        return Promise.reject(new Error("nothing to synthesize: the text is empty"));
    const env = options.env ?? process.env;
    let template;
    try {
        template = engineTemplate(env, options.platform ?? process.platform, options.voice ?? "");
    }
    catch (error) {
        return Promise.reject(error);
    }
    // Checked before the engine runs: a template without {audio_path} would play the speech on this machine and then fail.
    if (!template.some((token) => token.includes("{audio_path}"))) {
        return Promise.reject(new Error("OMC_VOICE_TTS_WAV_CMD has no {audio_path}, so it cannot write the WAV file a voice note needs"));
    }
    const workDir = mkdtempSync(join(tmpdir(), "omc-tts-"));
    const textPath = join(workDir, "text.txt");
    writeFileSync(textPath, text, { mode: 0o600 });
    const [cmd, ...args] = template.map((token) => fill(token, { text_path: textPath, audio_path: wavPath, voice: options.voice ?? "" }));
    return new Promise((resolve, reject) => {
        const cleanup = () => rmSync(workDir, { recursive: true, force: true });
        let child;
        try {
            child = spawn(cmd, args, {
                stdio: "ignore",
                windowsHide: true,
                env: engineEnv(env),
                // On POSIX the engine leads its own process group, so a timeout signals every process it started.
                detached: process.platform !== "win32",
            });
        }
        catch (error) {
            // A synchronous spawn failure (EINVAL for a .cmd file without a shell, for example) must not leave the text directory behind.
            cleanup();
            reject(new Error(`voice engine ${cmd} failed to start: ${error instanceof Error ? error.message : String(error)}`));
            return;
        }
        const timer = setTimeout(() => {
            if (child.pid !== undefined)
                killProcessTreeSync(child.pid, "SIGKILL");
            else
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
            if (code !== 0)
                return reject(new Error(`voice engine ${cmd} ended with exit code ${code}`));
            if (!existsSync(wavPath))
                return reject(new Error(`voice engine ${cmd} did not write ${wavPath}`));
            resolve();
        });
    });
}
