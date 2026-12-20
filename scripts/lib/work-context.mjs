// Work context detection for Knowledge Work: tells whether a task is code work (dev) or document work (knowledge).
//
// The decision order follows claude-octopus (MIT), .claude/skills/skill-context-detection/SKILL.md: an explicit
// override first, then the terms in the prompt, then the project files, and dev when nothing points the other way.
// The term lists are written here. detectWorkContext reads and writes nothing; it only decides from its arguments.
//
// Exports: detectWorkContext (pure); the stored mode (workContextStatePath, readWorkContextMode, writeWorkContextMode);
// the project file scan (scanProjectFiles); the hook note (KNOWLEDGE_WORK_NOTE, workContextNoteFor). Types are in
// work-context.d.mts.

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { readRegularFile } from './regular-file.mjs';
import { resolveProjectRoot, resolveSessionStatePathsForHook } from './state-root.mjs';

const MODES = new Set(['dev', 'knowledge', 'auto']);
const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const EXPLICIT_MODES = new Set(['dev', 'knowledge']);
const SCAN_FILE_LIMIT = 500;
const SCAN_DIRECTORY_LIMIT = 200;
const SCAN_DEPTH = 2;

// The hook note for knowledge work. The block is at most 520 bytes.
export const KNOWLEDGE_WORK_NOTE = [
  '[OMC WORK CONTEXT: knowledge]',
  'This task is document work (research, writing, analysis), not code. Use these agent roles:',
  'executor -> writer, code-reviewer -> critic, test-engineer -> verifier, debugger -> analyst,',
  'explore -> document-specialist, data work -> scientist.',
  'Answer with a summary, the sources you used (file paths or URLs), and the open questions.',
].join('\n');

// Word stems, matched at the start of a word (so 'api' matches 'api' but not 'capital').
const KNOWLEDGE_TERMS = [
  'raport', 'report', 'badawcz', 'research', 'literatur', 'literature', 'strategi', 'strategy',
  'prezentacj', 'presentation', 'podsumowani', 'summar', 'interview', 'market', 'stakeholder', 'proposal',
];
const DEV_TERMS = [
  'funkcj', 'function', 'błąd', 'bug', 'test', 'wdroż', 'deploy', 'implement', 'refactor', 'debug',
  'endpoint', 'api', 'kod', 'code', 'migrac', 'migration',
];

// Root-level files that name a code project's package manager or build system.
const MANIFESTS = ['package.json', 'cargo.toml', 'go.mod', 'pyproject.toml', 'cmakelists.txt', 'makefile', 'meson.build'];
const DOC_EXTENSIONS = new Set(['.md', '.docx', '.pdf']);
const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
]);

function findTerms(text, stems) {
  const matchedStems = [];
  const words = new Set();
  for (const stem of stems) {
    const found = text.match(new RegExp(`(?<!\\p{L})${stem}\\p{L}*`, 'gu'));
    if (!found) continue;
    matchedStems.push(stem);
    for (const word of found) words.add(word);
  }
  return { count: matchedStems.length, words: [...words] };
}

function fileSignals(files) {
  const manifests = MANIFESTS.filter((name) => files.some((file) => file.toLowerCase() === name));
  let docFiles = 0;
  let codeFiles = 0;
  const docKinds = new Set();
  for (const file of files) {
    const extension = /\.[^./\\]+$/.exec(file.toLowerCase())?.[0] ?? '';
    if (DOC_EXTENSIONS.has(extension)) {
      docFiles += 1;
      docKinds.add(extension);
    } else if (CODE_EXTENSIONS.has(extension)) {
      codeFiles += 1;
    }
  }
  // Document files count as one indicator per kind (.md, .docx, .pdf), and only when no package manager is present.
  const knowledgeKinds = manifests.length === 0 && docFiles > codeFiles ? docKinds.size : 0;
  return { manifests, docFiles, codeFiles, devKinds: manifests.length, knowledgeKinds };
}

/** The state file of the stored mode under an omc root: <omcRoot>/state/work-context.json. */
export function workContextStatePath(omcRoot) {
  return join(omcRoot, 'state', 'work-context.json');
}

/**
 * The stored mode. A missing, unreadable, non-regular (FIFO, device) or unknown file reads as auto. The state root is
 * project-local, so the file is read with readRegularFile, which never waits on a pipe or a device.
 */
export function readWorkContextMode(omcRoot) {
  try {
    const mode = JSON.parse(readRegularFile(workContextStatePath(omcRoot))).mode;
    return MODES.has(mode) ? mode : 'auto';
  } catch {
    return 'auto';
  }
}

/** Store the mode atomically. Throws when the mode is unknown or the file cannot be written. */
export function writeWorkContextMode(omcRoot, mode) {
  if (!MODES.has(mode)) throw new TypeError(`unknown work context mode: ${mode}`);
  atomicWriteFileSync(workContextStatePath(omcRoot), `${JSON.stringify({ mode }, null, 2)}\n`);
}

/**
 * Project file paths relative to the project root, with forward slashes. The scan resolves the project/worktree root
 * from `directory` first, then is breadth first, so the root's files are listed before any subdirectory's, and it stops
 * at `limit` files or at SCAN_DIRECTORY_LIMIT directories read and scheduled. It goes two directory levels down; dot
 * directories and node_modules are skipped.
 */
export function scanProjectFiles(directory, limit = SCAN_FILE_LIMIT) {
  const files = [];
  const queue = [{ dir: resolveProjectRoot(directory), prefix: '', depth: 0 }];
  for (let index = 0; index < queue.length && index < SCAN_DIRECTORY_LIMIT; index += 1) {
    const { dir, prefix, depth } = queue[index];
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isFile()) {
        if (files.length >= limit) return files;
        files.push(path);
      } else if (entry.isDirectory() && depth < SCAN_DEPTH && queue.length < SCAN_DIRECTORY_LIMIT) {
        queue.push({ dir: join(dir, entry.name), prefix: path, depth: depth + 1 });
      }
    }
  }
  return files;
}

function readSeen(path) {
  try {
    const context = JSON.parse(readRegularFile(path)).context;
    return context === 'knowledge' || context === 'other' ? context : null;
  } catch {
    return null;
  }
}

/**
 * The hook note for this prompt, with its trailing blank line, or '' when none is due.
 * The note is due when the result is knowledge with high or medium confidence and the session has not had it since the
 * context last changed. The session file records the last confident result: knowledge, or other for a dev reading with
 * high or medium confidence. A dev reading in between therefore gives the note again. A low-confidence reading leaves
 * the record as it is, so an unclear prompt between two knowledge prompts does not repeat the note.
 * The session record is resolved through the canonical session path helper with the custom file name
 * work-context-seen.json, so reads use its effective read path and writes its session-scoped write path. Without a valid
 * session id nothing is recorded, and the note is given on every due prompt. The record is written only when the caller
 * calls commit(), after the note is included in the hook output.
 */
export async function workContextNoteFor(directory, sessionId, result) {
  const due = result.context === 'knowledge' && result.confidence !== 'low';
  const note = `${KNOWLEDGE_WORK_NOTE}\n\n`;
  const none = { text: '', commit() {} };
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    return due ? { text: note, commit() {} } : none;
  }
  let paths;
  try {
    paths = await resolveSessionStatePathsForHook(directory, 'work-context', sessionId, {
      fileName: 'work-context-seen.json',
    });
  } catch {
    return due ? { text: note, commit() {} } : none;
  }
  const previous = readSeen(paths.readPath);
  let recorded = previous;
  if (due) recorded = 'knowledge';
  else if (result.context === 'dev' && result.confidence !== 'low') recorded = 'other';
  return {
    text: due && previous !== 'knowledge' ? note : '',
    commit() {
      if (recorded === previous) return;
      try {
        atomicWriteFileSync(paths.writePath, `${JSON.stringify({ context: recorded })}\n`);
      } catch {
        // The hook fails open: without a record the note can repeat, which is bounded by the block size.
      }
    },
  };
}

function confidenceFor(lead) {
  if (lead >= 3) return 'high';
  if (lead === 2) return 'medium';
  return 'low';
}

/**
 * Decide the work context of a task.
 *
 * @param {{prompt?: string, files?: readonly string[] | (() => readonly string[]), state?: string, override?: string}} [input]
 *   prompt: the user's prompt text. files: project file paths relative to the project root, or a function that returns
 *   them; the function is called only when the files can decide (no explicit mode and the prompt terms tie).
 *   state: the stored mode, dev | knowledge | auto. override: a mode passed by the caller, which wins over state.
 * @returns {{context: 'dev'|'knowledge', confidence: 'high'|'medium'|'low', signals: object}}
 */
export function detectWorkContext({ prompt = '', files = [], state, override } = {}) {
  const text = String(prompt).toLowerCase();
  const knowledge = findTerms(text, KNOWLEDGE_TERMS);
  const dev = findTerms(text, DEV_TERMS);
  const explicit = [override, state].find((mode) => EXPLICIT_MODES.has(mode));
  // The prompt decides when its terms differ; files decide only on a tie; dev is the default.
  let lead = knowledge.count - dev.count;
  const scan = explicit === undefined && lead === 0;
  const project = scan ? fileSignals(typeof files === 'function' ? files() : files) : null;
  if (project) lead = project.knowledgeKinds - project.devKinds;
  const signals = {
    explicit_override: explicit !== undefined,
    knowledge_terms: knowledge.words,
    dev_terms: dev.words,
    files_scanned: scan,
    manifests: project?.manifests ?? [],
    doc_files: project?.docFiles ?? 0,
    code_files: project?.codeFiles ?? 0,
  };
  if (explicit !== undefined) return { context: explicit, confidence: 'high', signals };
  return {
    context: lead > 0 ? 'knowledge' : 'dev',
    confidence: confidenceFor(Math.abs(lead)),
    signals,
  };
}
