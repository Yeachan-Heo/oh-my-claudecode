/* global process */

/**
 * The media understanding step of the UserPromptSubmit hook skill-injector.mjs (switch: OMC_MEDIA_UNDERSTANDING=1, off by
 * default; the hook loads this module only while the switch is on).
 *
 * Audio files named in the prompt are transcribed by the recognizer queue of src/voice/stt.ts (the configured
 * recognizer first, then the local ones on the PATH). Each transcript is added as untrusted data, cut to
 * OMC_MEDIA_MAX_CHARS characters, and cached under the project's .omc/state/media-cache by the file's SHA-256, unless the
 * session is off-record (scripts/lib/off-record-gate.mjs: such a session reads the cache and writes none, and sends nothing
 * out, so no remote recognizer is used). Video
 * files get a 4x4 contact sheet of frames under .omc/artifacts/media (src/tools/media-frames.ts). With OMC_MEDIA_VIDEO_SPEECH=1
 * the audio of a video is transcribed below its sheet. The speech environment (speechEnv) keeps a remote OMC_VOICE_STT_URL
 * from getting the audio while OMC_MEDIA_ASK_REMOTE=1 and OMC_MEDIA_REMOTE is not 1; an off-record session holds it back
 * without OMC_MEDIA_REMOTE=1 as well. Local recognizers run in both cases.
 *
 * Behaviour follows openclaw's docs/nodes/media-understanding.md and docs/nodes/audio.md (MIT), and the contact sheet
 * with a frame by position follows oh-my-pi's prompts/system/video-attachment.md (MIT).
 *
 * The host ends a hook at its timeout and then drops its whole output, so the step has its own deadline
 * (OMC_MEDIA_DEADLINE_MS): it stops at the deadline, keeps the blocks it has, and says so in one line. The text of one
 * prompt stays within the room that skill-injector.mjs passes in, so the other blocks of the same field keep their room.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { basename, dirname, join, relative, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { untrustedEnvelope } from './context-text-sanitize.mjs';
import { findMediaPaths } from './media-paths.mjs';
import { isOffRecordEgress } from './off-record-gate.mjs';
import { projectOmcRoot } from './state-root.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const MIN_AUDIO_BYTES = 1024;
const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
const DEADLINE_LINE = '[Media] deadline reached';
/** A time limit set to the time left can end a moment before the clock shows the deadline. */
const DEADLINE_TOLERANCE_MS = 50;
const isDeadlineReached = (deadlineAt) => Date.now() >= deadlineAt - DEADLINE_TOLERANCE_MS;
const BLOCK_SEPARATOR = '\n\n';
// Named when remote recognition is off and no local recognizer worked: the user switch that turns it on.
const REMOTE_OFF_LINE = '[Media] remote recognition is off: set OMC_MEDIA_REMOTE=1 to send the audio to OMC_VOICE_STT_URL';
// Named when an off-record session holds back the remote recognizer and no local recognizer worked: no switch turns it on.
const OFF_RECORD_REMOTE_LINE = '[Media] off-record session: the audio is not sent to OMC_VOICE_STT_URL';
const AUDIO_CUT_NOTE =
  '[audio cut: the video has more audio than one read takes (600 s or OMC_MEDIA_MAX_BYTES); the rest was not transcribed]';
const VIDEO_SPEECH_LABEL = '[Video speech]';
const VIDEO_SPEECH_LEFT_OUT = `${VIDEO_SPEECH_LABEL} left out: the context has no room for it`;
// Room kept for the line that cutText adds when it cuts a transcript (that line is shorter than this).
const CUT_NOTE_RESERVE = 100;

// The transcriber and the frame functions come from the built rules injector, which is already committed on dev: the
// shipping gate follows only a literal dist path to a committed file, and the new modules ship with the next release
// build. The functions are loaded on first use by the injector's loadMediaUnderstanding(), so a prompt without media does
// not pay for them. A missing build, or one that predates the loader, makes the step say so instead of stopping the prompt.
let builtMedia;
async function loadBuilt() {
  if (builtMedia === undefined) {
    try {
      const runtimeBase = process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..', '..');
      const built = await import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'rules-injector', 'index.js')).href);
      builtMedia = typeof built.loadMediaUnderstanding === 'function' ? await built.loadMediaUnderstanding() : null;
    } catch {
      builtMedia = null;
    }
  }
  return builtMedia;
}

function oneLine(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The line above a transcript that the recognizer cut at its output limit: the rest of the recording was never read. */
const TRUNCATED_NOTE = '[transcript cut: the recognizer output was over its limit; the rest of the recording was not read]';

/** The transcript cut to `maxChars`, with a line that says how many characters were left out. */
function cutText(text, maxChars) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[transcript cut: ${text.length - maxChars} characters left out]`;
}

/** The short line of a file with no room left: it names the file without its path. */
function omittedLine(item) {
  return `[Media] ${basename(item.path)} is left out: the context has no room for it`;
}

function cachePath(omcRoot, sha) {
  return join(omcRoot, 'state', 'media-cache', `${sha}.txt`);
}

function readCache(omcRoot, sha) {
  const file = cachePath(omcRoot, sha);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function writeCache(omcRoot, sha, text) {
  const file = cachePath(omcRoot, sha);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
}

/** A failed cache write costs only a later recognizer run, so the transcript is still returned. */
function cacheQuietly(omcRoot, sha, text) {
  try {
    writeCache(omcRoot, sha, text);
  } catch (error) {
    console.error(`[omc media] cache not written: ${oneLine(error)}`);
  }
}

/** One audio file: its block for the prompt context, the transcript cut to fit `room` characters, or a deadline line. */
async function describeAudio(item, { settings, speech, deadlineAt, omcRoot, offRecord, room }) {
  if (item.size < MIN_AUDIO_BYTES) return '[Audio] (empty or corrupt file)';
  // The size is checked before the file is read, so a huge file is never hashed or sent.
  if (item.size > settings.maxBytes) return `[Audio] ${item.path}: file is larger than OMC_MEDIA_MAX_BYTES`;
  const head = `[Audio] ${item.path}\n`;
  const overhead = head.length + untrustedEnvelope('', 'file-content').length + CUT_NOTE_RESERVE;
  const maxChars = Math.min(settings.maxChars, room - overhead);
  // No room left: the file is not recognized, and its short line goes into the context instead.
  if (!(maxChars > 0)) return omittedLine(item);
  let sha;
  let text;
  let truncated = false;
  let recognizing = false;
  try {
    sha = sha256(item.path);
    text = readCache(omcRoot, sha);
    if (text === null) {
      const built = await loadBuilt();
      if (typeof built?.transcribeQueued !== 'function') throw new Error('the plugin build is missing');
      recognizing = true;
      const transcript = await built.transcribeQueued(item.path, { maxBytes: settings.maxBytes, deadlineAt, env: speech.env, projectDirs: speech.projectDirs });
      text = transcript.text;
      truncated = transcript.truncated === true;
      // Empty text is not cached, so a later prompt tries the recognizers again. A cut transcript is not cached either: the
      // cache keeps no notice, so a later prompt would read it as the whole recording.
      if (!offRecord && text !== '' && !truncated) cacheQuietly(omcRoot, sha, text);
    }
  } catch (error) {
    if (isDeadlineReached(deadlineAt)) return DEADLINE_LINE;
    const hint = recognizing && speech.blocked ? `\n${offRecord ? OFF_RECORD_REMOTE_LINE : REMOTE_OFF_LINE}` : '';
    return `[Audio] transcription failed: ${oneLine(error)}${hint}`;
  }
  if (truncated) {
    const textRoom = Math.max(0, maxChars - TRUNCATED_NOTE.length - 1);
    return `${head}${TRUNCATED_NOTE}\n${untrustedEnvelope(cutText(text, textRoom), 'file-content')}`;
  }
  return head + untrustedEnvelope(cutText(text, maxChars), 'file-content');
}

/**
 * One video file: its contact sheet and duration, or the reason no sheet was made. With OMC_MEDIA_VIDEO_SPEECH=1 the
 * transcript of its audio follows the sheet within `room`; a speech failure keeps the sheet.
 */
async function describeVideo(item, { media, settings, speech, videoSpeech, deadlineAt, omcRoot, offRecord, project, room }) {
  if (item.size > VIDEO_MAX_BYTES) return `[Video] ${item.path}: file is larger than 50 MB`;
  let sha;
  let sheetFile;
  let duration;
  try {
    sha = sha256(item.path);
    sheetFile = join(omcRoot, 'artifacts', 'media', `${sha.slice(0, 16)}.png`);
    mkdirSync(dirname(sheetFile), { recursive: true });
    ({ duration } = await media.writeContactSheet(item.path, sheetFile, deadlineAt));
  } catch (error) {
    if (isDeadlineReached(deadlineAt)) return DEADLINE_LINE;
    return `[Video] ${item.path}: ${oneLine(error)}`;
  }
  const sheet = relative(project, sheetFile).split(sep).join('/');
  const sheetBlock = [
    `[Video] ${item.path}`,
    `duration: ${duration.toFixed(1)} s`,
    `contact sheet (16 frames, 4x4): ${sheet}, read it with the Read tool`,
    'for one frame at full size, use the media_frame tool with the path and a position',
  ].join('\n');
  const speechRoom = room - sheetBlock.length - 1;
  if (!videoSpeech || speechRoom <= 0) return sheetBlock;
  const block = await videoSpeechBlock(item, { media, settings, speech, deadlineAt, omcRoot, offRecord, sha, room: speechRoom });
  // A block that does not fit the room is replaced by the short line, so the sheet above is kept whatever the speech says.
  const kept = block.length <= speechRoom ? block : VIDEO_SPEECH_LEFT_OUT;
  return kept.length <= speechRoom ? `${sheetBlock}\n${kept}` : sheetBlock;
}

/**
 * The transcript of a video's audio: the cached text, or the recognized text with its notes. `line` is the one line that says
 * why there is no text (a failure or the deadline), and `silent` marks a video with no audio stream. A transcript cut by the
 * audio limit or the recognizer limit is not cached, as an audio transcript is not.
 */
async function videoTranscript(item, { media, settings, speech, deadlineAt, omcRoot, offRecord, sha }) {
  const cached = readCache(omcRoot, sha);
  if (cached !== null) return { text: cached, notes: [] };
  // The WAV is made beside the sheets and removed when the step ends, whatever the outcome.
  const wav = join(omcRoot, 'artifacts', 'media', `${sha.slice(0, 16)}.wav`);
  let recognizing = false;
  try {
    const audioCut = await media.extractAudio(item.path, wav, deadlineAt);
    if (audioCut === null) return { silent: true };
    recognizing = true;
    const transcript = await media.transcribeQueued(wav, { maxBytes: settings.maxBytes, deadlineAt, env: speech.env, projectDirs: speech.projectDirs });
    const notes = [];
    if (audioCut) notes.push(AUDIO_CUT_NOTE);
    if (transcript.truncated === true) notes.push(TRUNCATED_NOTE);
    if (!offRecord && transcript.text !== '' && notes.length === 0) cacheQuietly(omcRoot, sha, transcript.text);
    return { text: transcript.text, notes };
  } catch (error) {
    if (isDeadlineReached(deadlineAt)) return { line: DEADLINE_LINE };
    const hint = recognizing && speech.blocked ? `\n${offRecord ? OFF_RECORD_REMOTE_LINE : REMOTE_OFF_LINE}` : '';
    return { line: `${VIDEO_SPEECH_LABEL} transcription failed: ${oneLine(error)}${hint}` };
  } finally {
    rmSync(wav, { force: true });
  }
}

/** The speech block of a video, at most `room` characters: the transcript cut like an audio transcript, or one line. */
async function videoSpeechBlock(item, { media, settings, speech, deadlineAt, omcRoot, offRecord, sha, room }) {
  const found = await videoTranscript(item, { media, settings, speech, deadlineAt, omcRoot, offRecord, sha });
  if (found.line !== undefined) return found.line;
  if (found.silent) return `${VIDEO_SPEECH_LABEL} the video has no audio track`;
  if (found.text === '') return `${VIDEO_SPEECH_LABEL} no speech was recognized in the audio`;
  const notes = found.notes.map((note) => `${note}\n`).join('');
  const overhead = VIDEO_SPEECH_LABEL.length + 1 + notes.length + untrustedEnvelope('', 'file-content').length + CUT_NOTE_RESERVE;
  const maxChars = Math.min(settings.maxChars, room - overhead);
  if (!(maxChars > 0)) return VIDEO_SPEECH_LEFT_OUT;
  return `${VIDEO_SPEECH_LABEL}\n${notes}${untrustedEnvelope(cutText(found.text, maxChars), 'file-content')}`;
}

/**
 * The media context of a prompt: the text the hook adds to the turn, or null when the prompt names no media. The text
 * stays within `maxChars` characters: a transcript is cut to the room left, and a block that still does not fit is
 * replaced by one short line. A failure is logged on stderr and answered with null, so the hook still answers the prompt.
 */
export async function mediaContext(data, maxChars = Infinity) {
  try {
    // Decided before any recording is looked at: a prompt that starts `omc: off-record` is off-record from its first read, while
    // the marker that the keyword detector writes for the same prompt may not exist yet.
    const offRecord = isOffRecordEgress({ sessionId: data.session_id || data.sessionId, prompt: data.prompt });
    const project = data.cwd || process.cwd();
    const items = findMediaPaths(data.prompt, project);
    if (items.length === 0) return null;
    const media = await loadBuilt();
    if (
      typeof media?.mediaSettings !== 'function' ||
      typeof media?.writeContactSheet !== 'function' ||
      typeof media?.extractAudio !== 'function' ||
      typeof media?.speechEnv !== 'function'
    ) {
      return '[Media] the plugin build is missing';
    }
    const settings = media.mediaSettings(process.env);
    // An off-record session (the switch is on and its marker stands, or its prompt starts the off-record command) keeps its
    // transcripts out of the cache and sends nothing out: its speech environment holds back a remote recognizer whatever
    // OMC_MEDIA_REMOTE says. Otherwise the process environment is used, with OMC_MEDIA_ASK_REMOTE=1 holding back a remote
    // recognizer without OMC_MEDIA_REMOTE=1.
    // The project directories are read for the switch that keeps a recording from a remote endpoint (disableExternalLLM).
    const speechEnv = media.speechEnv(offRecord ? { ...process.env, OMC_MEDIA_ASK_REMOTE: '1', OMC_MEDIA_REMOTE: '' } : process.env);
    const speech = { ...speechEnv, projectDirs: [project, process.cwd(), process.env.CLAUDE_PROJECT_DIR] };
    const videoSpeech = process.env.OMC_MEDIA_VIDEO_SPEECH === '1';
    // The .omc of the repository or workspace, or of the project outside git (never the home directory).
    const omcRoot = await projectOmcRoot(project);
    const deadlineAt = Date.now() + settings.deadlineMs;
    const blocks = [];
    let used = 0;
    const roomLeft = () => maxChars - used - (blocks.length === 0 ? 0 : BLOCK_SEPARATOR.length);
    // Keeps the block when it fits `room`, and the file's short line otherwise. False when not even the line fits.
    const place = (block, line, room) => {
      const kept = block.length <= room ? block : line;
      if (kept.length > room) return false;
      used += (blocks.length === 0 ? 0 : BLOCK_SEPARATOR.length) + kept.length;
      blocks.push(kept);
      return true;
    };
    for (const [index, item] of items.entries()) {
      if (isDeadlineReached(deadlineAt)) {
        place(DEADLINE_LINE, DEADLINE_LINE, roomLeft());
        break;
      }
      // The later files keep room for their short lines, so a file with no room left is still named.
      const keptForLater = items
        .slice(index + 1)
        .reduce((sum, next) => sum + BLOCK_SEPARATOR.length + omittedLine(next).length, 0);
      const room = roomLeft() - keptForLater;
      const block =
        item.kind === 'video'
          ? await describeVideo(item, { media, settings, speech, videoSpeech, deadlineAt, omcRoot, offRecord, project, room })
          : await describeAudio(item, { settings, speech, deadlineAt, omcRoot, offRecord, room });
      // A block that ends at the deadline (a sheet whose speech ran out of time) ends the loop as the deadline line does.
      if (!place(block, omittedLine(item), room) || block.endsWith(DEADLINE_LINE)) break;
    }
    return blocks.join(BLOCK_SEPARATOR);
  } catch (error) {
    console.error(`[omc media] ${oneLine(error)}`);
    return null;
  }
}
