/* global process, console */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Runs in a detached node process: reads the reply from its file, removes the file, then speaks it. */
const REPLY_RUNNER = `
import { readFileSync, unlinkSync } from "node:fs";
const [moduleUrl, replyPath] = process.argv.slice(1);
const message = readFileSync(replyPath, "utf8");
unlinkSync(replyPath);
const { speakReply } = await import(moduleUrl);
await speakReply(message, process.env);
`;

/**
 * Reads the last assistant reply aloud. Runs only while OMC_VOICE=1; the
 * compiled speech modules load only then. The reply goes to a detached process,
 * which makes the speech text (a model call with OMC_VOICE_REWRITE=model) and
 * starts the engine, so the Stop hook returns without waiting for them.
 * Returns true when that process was started.
 */
export async function speakStopReply(data, env = process.env) {
  if (env.OMC_VOICE !== '1') return false;
  const message = data?.last_assistant_message;
  if (typeof message !== 'string' || !message.trim()) return false;
  const modulePath = join(__dirname, '..', '..', 'dist', 'voice', 'reply.js');
  if (!existsSync(modulePath)) return false;
  try {
    const pathsModule = join(__dirname, '..', '..', 'dist', 'utils', 'paths.js');
    const { getGlobalOmcStateRoot } = await import(pathToFileURL(pathsModule).href);
    const stateRoot = getGlobalOmcStateRoot();
    mkdirSync(stateRoot, { recursive: true });
    const replyPath = join(stateRoot, `voice-reply-${randomUUID()}.txt`);
    writeFileSync(replyPath, message, { mode: 0o600 });
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', REPLY_RUNNER, pathToFileURL(modulePath).href, replyPath],
      { detached: true, stdio: 'ignore', windowsHide: true, env },
    );
    // A spawn failure is reported as an error event; without a listener it would end the hook.
    child.on('error', () => {});
    child.unref();
    return child.pid !== undefined;
  } catch (error) {
    // A failing speech engine must not turn the Stop hook into an error.
    console.error(`[voice] speech failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
