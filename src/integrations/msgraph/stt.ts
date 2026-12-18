/**
 * Speech-to-text fallback for a meeting that has no transcript. The recording is downloaded, ffmpeg converts it to a mono
 * WAV file, and the command in OMC_MSGRAPH_STT_CMD reads that file. The command is a template: `{wav}` is replaced by
 * the WAV path. It is split on whitespace and run without a shell, so the template cannot inject arguments.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GraphClient } from './client.js';

const execFileAsync = promisify(execFile);
const TOOL_TIMEOUT_MS = 10 * 60_000;
const TOOL_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export interface RecordingTranscriptInput {
  graph: GraphClient;
  meetingId: string;
  /** Folder for the recording, the WAV file and the transcript. */
  dir: string;
  env: NodeJS.ProcessEnv;
}

export interface RecordingTranscript {
  path: string;
  text: string;
}

/** Downloads the first recording of the meeting, converts it and returns the text the command printed. */
export async function transcribeRecording(input: RecordingTranscriptInput): Promise<RecordingTranscript> {
  const { graph, meetingId, dir, env } = input;
  const template = env.OMC_MSGRAPH_STT_CMD;
  if (!template) throw new Error('OMC_MSGRAPH_STT_CMD is not set');
  if (!template.includes('{wav}')) throw new Error('OMC_MSGRAPH_STT_CMD must contain {wav}');
  const [recordingId] = await graph.recordingIds(meetingId);
  if (recordingId === undefined) throw new Error('no transcript or recording for the meeting');
  // Checked before the download, so a missing tool costs no transfer.
  await runTool('ffmpeg', ['-version'], env);

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const video = join(dir, 'recording.mp4');
  const wav = join(dir, 'recording.wav');
  const path = join(dir, 'transcript.txt');
  try {
    writeFileSync(video, await graph.recordingContent(meetingId, recordingId), { mode: 0o600 });
    await runTool('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '16000', wav], env);
    const [command, ...args] = template
      .split(/\s+/)
      .filter((part) => part.length > 0)
      .map((part) => part.split('{wav}').join(wav));
    if (command === undefined) throw new Error('OMC_MSGRAPH_STT_CMD is empty');
    const text = (await runTool(command, args, env)).trim();
    if (text.length === 0) throw new Error('speech-to-text produced no text');
    writeFileSync(path, `${text}\n`, { mode: 0o600 });
    return { path, text };
  } finally {
    rmSync(video, { force: true });
    rmSync(wav, { force: true });
  }
}

/** Runs one program without a shell and returns its stdout. A program that is not installed is named in the error. */
async function runTool(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync(file, args, {
      encoding: 'utf8',
      env,
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: TOOL_MAX_BUFFER_BYTES,
      windowsHide: true,
    });
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${file} not found`);
    throw new Error(`${file} failed`);
  }
}
