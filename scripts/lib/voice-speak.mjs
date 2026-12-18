/* global process, console */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Reads the last assistant reply aloud. Runs only while OMC_VOICE=1; the
 * compiled speech modules load only then. Returns true when speech started.
 */
export async function speakStopReply(data, env = process.env) {
  if (env.OMC_VOICE !== '1') return false;
  const message = data?.last_assistant_message;
  if (typeof message !== 'string' || !message.trim()) return false;
  const modulePath = join(__dirname, '..', '..', 'dist', 'voice', 'reply.js');
  if (!existsSync(modulePath)) return false;
  try {
    const { speakReply } = await import(pathToFileURL(modulePath).href);
    return await speakReply(message, env);
  } catch (error) {
    // A failing speech engine must not turn the Stop hook into an error.
    console.error(`[voice] speech failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
