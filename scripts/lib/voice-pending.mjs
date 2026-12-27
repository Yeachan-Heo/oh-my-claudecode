/* global process */
// The note text follows oh-my-pi src/live/prompts/voice-request.md (MIT).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { processStartIdentity } from './state-lock.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** The marker `omc voice listen` writes when a spoken request reached this pane (src/voice/pending.ts builds the same name). */
export function voicePendingFile(paneId) {
  return `voice-pending-${paneId.replace(/[^A-Za-z0-9]/g, '_')}.json`;
}
/** Written by the speech engine runner (src/voice/tts.ts). */
export const VOICE_SPEAKER_PID_FILE = 'voice-speaker.pid';
export const VOICE_PENDING_MAX_AGE_MS = 60_000;
export const SPOKEN_REQUEST_NOTE =
  'Spoken request: answer in up to 3 short sentences, no tables or code, ask one question at a time.';

const SPOKEN_TEXT_FILE = /^voice-speech-[0-9a-f-]+\.txt$/;

/**
 * Stops the speech whose record is in stateRoot. The record is three lines: the runner's pid, its start identity,
 * and the spoken text file (src/voice/tts.ts). The speech is stopped only while the pid still has that identity:
 * a reused pid belongs to another process. The text file is removed either way, because the runner that wrote it
 * is gone once the record names a pid without that identity. A record of two lines, from before the text path was
 * recorded, has no text file to remove.
 */
function interruptSpeech(stateRoot) {
  const pidPath = join(stateRoot, VOICE_SPEAKER_PID_FILE);
  if (!existsSync(pidPath)) return;
  const [pidText = '', identity = '', textPath = ''] = readFileSync(pidPath, 'utf8').split('\n');
  rmSync(pidPath, { force: true });
  const pid = Number.parseInt(pidText, 10);
  const startIdentity = identity.trim();
  if (Number.isInteger(pid) && pid > 0 && startIdentity !== '' && processStartIdentity(pid) === startIdentity) {
    stopSpeechTree(pid);
  }
  removeSpokenText(stateRoot, textPath.trim());
}

function stopSpeechTree(pid) {
  try {
    if (process.platform === 'win32') {
      // Windows has no process group: taskkill /T ends the runner and the engine it started.
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      // The speech runner leads its own process group; the group holds the engine.
      process.kill(-pid, 'SIGTERM');
    }
  } catch {
    // Already finished.
  }
}

/** Removes the text file only when the record names a voice-speech file directly in stateRoot. */
function removeSpokenText(stateRoot, textPath) {
  if (textPath === '') return;
  const path = resolve(textPath);
  if (dirname(path) !== resolve(stateRoot) || !SPOKEN_TEXT_FILE.test(basename(path))) return;
  try {
    rmSync(path, { force: true });
  } catch {
    // Best effort: the engine may still hold the file open for a moment on Windows.
  }
}

/**
 * Consumes the marker of the pane in stateRoot. Returns the note for a request spoken less
 * than 60 seconds ago, and interrupts the speech then; an older or unreadable
 * marker is removed without a note.
 */
export function consumeVoicePending(stateRoot, now, paneId) {
  const markerPath = join(stateRoot, voicePendingFile(paneId));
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
  // The blank line ends this note as the other prompt notes do; without it the next note is glued to it.
  return `${SPOKEN_REQUEST_NOTE}\n\n`;
}

/**
 * Resolves the global state root from the compiled helper, then consumes the marker. A failure here (an unreadable
 * speaker record, a file where a record should be) yields no note: the prompt hook calls this on every prompt, and a
 * throw would drop all keyword handling for that prompt.
 */
export async function consumeSpokenRequestNote(now) {
  try {
    // A spoken request is typed into a terminal pane, so a session outside one has none.
    const paneId = process.env.TMUX_PANE || process.env.HERDR_PANE_ID;
    if (!paneId) return null;
    const pathsModule = join(__dirname, '..', '..', 'dist', 'utils', 'paths.js');
    if (!existsSync(pathsModule)) return null;
    const { getGlobalOmcStateRoot } = await import(pathToFileURL(pathsModule).href);
    return consumeVoicePending(getGlobalOmcStateRoot(), now, paneId);
  } catch {
    return null;
  }
}
