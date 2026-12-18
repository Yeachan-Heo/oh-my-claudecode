/* global process */
// The note text follows oh-my-pi src/live/prompts/voice-request.md (MIT).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Written by `omc voice listen` when a spoken request reached a pane. */
export const VOICE_PENDING_FILE = 'voice-pending.json';
/** Written by the speech engine runner (src/voice/tts.ts). */
export const VOICE_SPEAKER_PID_FILE = 'voice-speaker.pid';
export const VOICE_PENDING_MAX_AGE_MS = 60_000;
export const SPOKEN_REQUEST_NOTE =
  'Spoken request: answer in up to 3 short sentences, no tables or code, ask one question at a time.';

function interruptSpeech(stateRoot) {
  const pidPath = join(stateRoot, VOICE_SPEAKER_PID_FILE);
  if (!existsSync(pidPath)) return;
  const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
  rmSync(pidPath, { force: true });
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    // The speech runner leads its own process group; the group holds the engine.
    process.kill(-pid, 'SIGTERM');
  } catch {
    // Already finished.
  }
}

/**
 * Consumes the marker in stateRoot. Returns the note for a request spoken less
 * than 60 seconds ago, and interrupts the speech then; an older or unreadable
 * marker is removed without a note.
 */
export function consumeVoicePending(stateRoot, now) {
  const markerPath = join(stateRoot, VOICE_PENDING_FILE);
  if (!existsSync(markerPath)) return null;
  let createdAt = Number.NaN;
  try {
    createdAt = JSON.parse(readFileSync(markerPath, 'utf8')).createdAt;
  } catch {
    // Unreadable marker: treated as stale below.
  }
  rmSync(markerPath, { force: true });
  const age = now - createdAt;
  if (!Number.isFinite(age) || age < 0 || age > VOICE_PENDING_MAX_AGE_MS) return null;
  interruptSpeech(stateRoot);
  return SPOKEN_REQUEST_NOTE;
}

/** Resolves the global state root from the compiled helper, then consumes the marker. */
export async function consumeSpokenRequestNote(now) {
  const pathsModule = join(__dirname, '..', '..', 'dist', 'utils', 'paths.js');
  if (!existsSync(pathsModule)) return null;
  const { getGlobalOmcStateRoot } = await import(pathToFileURL(pathsModule).href);
  return consumeVoicePending(getGlobalOmcStateRoot(), now);
}
