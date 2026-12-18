// Work context detection for Knowledge Work: tells whether a task is code work (dev) or document work (knowledge).
//
// The decision order follows claude-octopus (MIT), .claude/skills/skill-context-detection/SKILL.md: an explicit
// override first, then the terms in the prompt, then the project files, and dev when nothing points the other way.
// The term lists are written here. detectWorkContext reads and writes nothing; it only decides from its arguments.
//
// Exports: detectWorkContext (pure); the stored mode (workContextStatePath, readWorkContextMode, writeWorkContextMode);
// the project file scan (scanProjectFiles); the hook note (KNOWLEDGE_WORK_NOTE, workContextNoteFor). Types are in
// work-context.d.mts.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';

const MODES = new Set(['dev', 'knowledge', 'auto']);
const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const EXPLICIT_MODES = new Set(['dev', 'knowledge']);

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

// Root-level files that name a code project's package manager.
const MANIFESTS = ['package.json', 'cargo.toml', 'go.mod', 'pyproject.toml'];
const DOC_EXTENSIONS = new Set(['.md', '.docx', '.pdf']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java']);

function findTerms(text, stems) {
  const matchedStems = [];
  const words = [];
  for (const stem of stems) {
    const found = text.match(new RegExp(`(?<!\\p{L})${stem}\\p{L}*`, 'gu'));
    if (!found) continue;
    matchedStems.push(stem);
    words.push(...found);
  }
  return { count: matchedStems.length, words: [...new Set(words)] };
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

/** The stored mode. A missing, unreadable or unknown file reads as auto. */
export function readWorkContextMode(omcRoot) {
  try {
    const mode = JSON.parse(readFileSync(workContextStatePath(omcRoot), 'utf8')).mode;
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
 * Project file paths relative to the project root, with forward slashes. Two directory levels at most, at most 500 files;
 * dot directories and node_modules are skipped.
 */
export function scanProjectFiles(directory, limit = 500) {
  const files = [];
  const visit = (dir, prefix, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= limit) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isFile()) files.push(path);
      else if (entry.isDirectory() && depth < 2) visit(join(dir, entry.name), path, depth + 1);
    }
  };
  visit(directory, '', 0);
  return files;
}

function seenPath(omcRoot, sessionId) {
  return join(omcRoot, 'state', 'sessions', sessionId, 'work-context-seen.json');
}

function readSeen(path) {
  try {
    const context = JSON.parse(readFileSync(path, 'utf8')).context;
    return context === 'knowledge' || context === 'other' ? context : null;
  } catch {
    return null;
  }
}

/**
 * The hook note for this prompt, with its trailing blank line, or '' when none is due.
 * The note is due when the result is knowledge with high or medium confidence and the session has not had it since the
 * context last changed. The session file records the last result (knowledge or other), so a dev reading in between
 * gives the note again. Without a valid session id nothing is recorded, and the note is given on every due prompt.
 */
export function workContextNoteFor(omcRoot, sessionId, result) {
  const due = result.context === 'knowledge' && result.confidence !== 'low';
  const note = `${KNOWLEDGE_WORK_NOTE}\n\n`;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return due ? note : '';
  const path = seenPath(omcRoot, sessionId);
  const previous = readSeen(path);
  const recorded = due ? 'knowledge' : 'other';
  if (previous !== recorded) {
    try {
      atomicWriteFileSync(path, `${JSON.stringify({ context: recorded })}\n`);
    } catch {
      // The hook fails open: without a record the note can repeat, which is bounded by the block size.
    }
  }
  return due && previous !== 'knowledge' ? note : '';
}

function confidenceFor(lead) {
  if (lead >= 3) return 'high';
  if (lead === 2) return 'medium';
  return 'low';
}

/**
 * Decide the work context of a task.
 *
 * @param {{prompt?: string, files?: readonly string[], state?: string, override?: string}} [input]
 *   prompt: the user's prompt text. files: project file paths relative to the project root.
 *   state: the stored mode, dev | knowledge | auto. override: a mode passed by the caller, which wins over state.
 * @returns {{context: 'dev'|'knowledge', confidence: 'high'|'medium'|'low', signals: object}}
 */
export function detectWorkContext({ prompt = '', files = [], state, override } = {}) {
  const text = String(prompt).toLowerCase();
  const knowledge = findTerms(text, KNOWLEDGE_TERMS);
  const dev = findTerms(text, DEV_TERMS);
  const project = fileSignals(files);
  const explicit = [override, state].find((mode) => EXPLICIT_MODES.has(mode));
  const signals = {
    explicit_override: explicit !== undefined,
    knowledge_terms: knowledge.words,
    dev_terms: dev.words,
    manifests: project.manifests,
    doc_files: project.docFiles,
    code_files: project.codeFiles,
  };
  if (explicit !== undefined) return { context: explicit, confidence: 'high', signals };

  // The prompt decides when its terms differ; files decide only on a tie; dev is the default.
  let lead = knowledge.count - dev.count;
  if (lead === 0) lead = project.knowledgeKinds - project.devKinds;
  return {
    context: lead > 0 ? 'knowledge' : 'dev',
    confidence: confidenceFor(Math.abs(lead)),
    signals,
  };
}
