// Work context detection for Knowledge Work: tells whether a task is code work (dev) or document work (knowledge).
//
// The decision order follows claude-octopus (MIT), .claude/skills/skill-context-detection/SKILL.md: an explicit
// override first, then the terms in the prompt, then the project files, and dev when nothing points the other way.
// The term lists are written here. detectWorkContext reads and writes nothing; it only decides from its arguments.
//
// Exports: detectWorkContext (pure), and the stored mode: workContextStatePath, readWorkContextMode and
// writeWorkContextMode. Their types are in work-context.d.mts.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';

const MODES = new Set(['dev', 'knowledge', 'auto']);
const EXPLICIT_MODES = new Set(['dev', 'knowledge']);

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
