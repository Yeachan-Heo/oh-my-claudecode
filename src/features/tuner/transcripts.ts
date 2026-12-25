/**
 * Reads the Claude Code transcripts of a project through the session history targets, for the tuners.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { encodeProjectPath, projectDirectoryPrefix } from '../../utils/encode-project-path.js';
import { buildCurrentProjectTargets, isWithinProject } from '../session-history-search/index.js';
import { isSessionTranscript } from '../session-history-search/transcript.js';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';

export interface TranscriptFile {
  sessionId: string;
  filePath: string;
}

export interface TranscriptMessage {
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  /** Epoch ms of the record, NaN when the record has no valid timestamp. */
  ts: number;
}

// The transcript file of each session of the project (<session>.jsonl): the sessions of the project's own directory, and the
// sessions started below the root (a package, a submodule).
export function projectTranscriptFiles(projectRoot: string): TranscriptFile[] {
  const own = buildCurrentProjectTargets(projectRoot)
    .filter((target) => target.sourceType === 'project-transcript' && isSessionTranscript(target.filePath))
    .map((target) => ({ sessionId: basename(target.filePath, '.jsonl'), filePath: target.filePath }));
  // An off-record session (OMC_OFF_RECORD=1 and its marker) is left out: the tuner sends its transcript to a model.
  return own.concat(sessionsBelow(projectRoot)).filter((file) => !offRecordMarkedSync(file.sessionId));
}

// The sessions started below the root. Their Claude project directories start with the encoded root, and so do those of a sibling
// project whose name begins the same way, so a transcript counts only when its recorded working directory is inside the root.
function sessionsBelow(projectRoot: string): TranscriptFile[] {
  const projectsDir = join(getClaudeConfigDir(), 'projects');
  const ownDir = encodeProjectPath(projectRoot);
  const prefix = `${projectDirectoryPrefix(projectRoot)}-`;
  let dirNames: string[];
  try {
    dirNames = readdirSync(projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== ownDir && entry.name.startsWith(prefix))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const files: TranscriptFile[] = [];
  for (const dirName of dirNames) {
    const dir = join(projectsDir, dirName);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const filePath = join(dir, name);
      if (!isSessionTranscript(filePath) || !isWithinProject(cwdOf(filePath), [projectRoot])) continue;
      files.push({ sessionId: basename(name, '.jsonl'), filePath });
    }
  }
  return files;
}

// The working directory the transcript records first, or undefined when no record has an absolute one.
function cwdOf(filePath: string): string | undefined {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  for (const line of content.split('\n')) {
    if (!line.includes('"cwd"')) continue;
    let cwd: unknown;
    try {
      cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
    } catch {
      continue;
    }
    if (typeof cwd === 'string' && isAbsolute(cwd)) return cwd;
  }
  return undefined;
}

// The last write time of a transcript file in epoch ms; 0 when the file cannot be read.
export function mtimeOf(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

// Blocks the host writes into user records. They are not words the user typed. A block runs to its closing tag, or to the end
// of the text when it is cut short.
const HOST_BLOCK = /<(task-notification|teammate-message|agent-message|system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

// What the user typed in a user record: host blocks and interrupt notices are cut out, the arguments of a command stay.
function stripHostText(text: string): string {
  return text
    .replace(HOST_BLOCK, '')
    .replace(/\[Request interrupted by user[^\]\n]*\]/g, '')
    .replace(/\[SYSTEM NOTIFICATION[\s\S]*$/, '')
    .replace(/<\/?command-args>/g, '')
    .trim();
}

// The text messages of a transcript: user and assistant text blocks. Tool results, sidechain, meta and compact-summary records and records without text are left out.
export function readMessages({ sessionId, filePath }: TranscriptFile): TranscriptMessage[] {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const messages: TranscriptMessage[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let record: { type?: unknown; timestamp?: unknown; isSidechain?: unknown; isMeta?: unknown; isCompactSummary?: unknown; message?: { content?: unknown } };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    // Subagent records and records the host injects (skill text, compact summaries) are not what the user typed.
    if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) continue;
    if (record.type !== 'user' && record.type !== 'assistant') continue;
    const blocks = record.message?.content;
    const parts = typeof blocks === 'string'
      ? [blocks]
      : Array.isArray(blocks)
        ? blocks.flatMap((block: { type?: unknown; text?: unknown }) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
        : [];
    const joined = parts.join('\n');
    const text = (record.type === 'user' ? stripHostText(joined) : joined).trim();
    if (!text) continue;
    const ts = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
    messages.push({ sessionId, role: record.type === 'user' ? 'user' : 'assistant', text, ts });
  }
  return messages;
}
