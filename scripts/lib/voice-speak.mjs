/* global process, console */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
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
 * Reads the last assistant reply aloud while OMC_VOICE=1; the compiled speech
 * modules load only then. The reply goes to a detached process, which makes the
 * speech text (a model call with OMC_VOICE_REWRITE=model) and starts the engine,
 * so the Stop hook returns without waiting for them. Returns true when that
 * process was started.
 *
 * While OMC_VOICE is not 1 the reply is only stored, so `omc voice latest` can
 * read it. The store is synchronous and small; no speech starts.
 */
export async function speakStopReply(data, env = process.env) {
  const message = data?.last_assistant_message;
  if (typeof message !== 'string' || !message.trim()) return false;
  const modulePath = join(__dirname, '..', '..', 'dist', 'voice', 'reply.js');
  if (!existsSync(modulePath)) return false;
  if (env.OMC_VOICE !== '1') {
    await storeReply(modulePath, message);
    return false;
  }
  let replyPath;
  try {
    const pathsModule = join(__dirname, '..', '..', 'dist', 'utils', 'paths.js');
    const { getGlobalOmcStateRoot } = await import(pathToFileURL(pathsModule).href);
    const stateRoot = getGlobalOmcStateRoot();
    mkdirSync(stateRoot, { recursive: true });
    replyPath = join(stateRoot, `voice-reply-${randomUUID()}.txt`);
    writeFileSync(replyPath, message, { mode: 0o600 });
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', REPLY_RUNNER, pathToFileURL(modulePath).href, replyPath],
      { detached: true, stdio: 'ignore', windowsHide: true, env },
    );
    // A spawn failure is reported as an error event, and the runner never starts to remove the file: remove it here.
    // Without a listener the error event would end the hook.
    child.on('error', () => removeReply(replyPath));
    child.unref();
    if (child.pid === undefined) {
      removeReply(replyPath);
      return false;
    }
    return true;
  } catch (error) {
    // A reply file written before a failed spawn would otherwise stay, unredacted, in the state directory.
    if (replyPath !== undefined) removeReply(replyPath);
    // A failing speech engine must not turn the Stop hook into an error.
    console.error(`[voice] speech failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Stores the reply as the last reply, for `omc voice latest`. A failure is reported and does not end the hook. */
async function storeReply(modulePath, message) {
  try {
    const { rememberReply } = await import(pathToFileURL(modulePath).href);
    rememberReply(message);
  } catch (error) {
    console.error(`[voice] reply not stored: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Removes a reply file that no runner will read. A file that is already gone is not an error. */
function removeReply(replyPath) {
  try {
    unlinkSync(replyPath);
  } catch {
    // Already removed by the runner, or never written.
  }
}
