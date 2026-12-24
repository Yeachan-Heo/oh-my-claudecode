// Work context detection for Knowledge Work: tells whether a task is code work (dev) or document work (knowledge).
//
// The decision order follows claude-octopus (MIT), .claude/skills/skill-context-detection/SKILL.md: an explicit
// override first, then the terms in the prompt, then the project files, and dev when nothing points the other way.
// The term lists are written here. detectWorkContext reads and writes nothing; it only decides from its arguments.
//
// Exports: detectWorkContext (pure); the stored mode (workContextStatePath, readWorkContextMode, writeWorkContextMode);
// the project file scan (scanProjectFiles); the hook note (KNOWLEDGE_WORK_NOTE, workContextNoteFor); the stage hint
// (suggestStageSkill, pure; stageHintNoteFor, once per session). Types are in work-context.d.mts.

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { readRegularFile } from './regular-file.mjs';

const MODES = new Set(['dev', 'knowledge', 'auto']);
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
export const KNOWLEDGE_TERMS = [
  'raport', 'report', 'badawcz', 'research', 'literatur', 'strategi', 'strategy',
  'prezentacj', 'presentation', 'podsumowani', 'summar', 'interview', 'market', 'stakeholder', 'proposal',
  'zbadaj', 'źród', 'rynk',
];
export const DEV_TERMS = [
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
 * The project root for a directory: the nearest git root, then (only when no git root holds the directory) the nearest
 * workspace marker, then the directory itself. The search stops before home, so a git repo at home is the root only for
 * a directory that is home itself. Independent of OMC_STATE_DIR so a centralized state directory never changes which
 * files are scanned.
 */
export function projectScanDirectory(directory) {
  const start = resolve(directory);
  const home = (() => { try { return resolve(homedir()); } catch { return null; } })();
  let cursor = start;
  for (;;) {
    if (cursor === home && cursor !== start) break;
    if (existsSync(join(cursor, '.git'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (process.env.OMC_DISABLE_MULTIREPO !== '1') {
    cursor = start;
    for (;;) {
      if (cursor === home) break;
      if (existsSync(join(cursor, '.omc-workspace'))) return cursor;
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return start;
}

/**
 * Project file paths relative to the project root, with forward slashes. The scan is breadth first, so the root's files
 * are listed before any subdirectory's, and it stops at `limit` files or at SCAN_DIRECTORY_LIMIT directories read and
 * scheduled.
 * It goes two directory levels down; dot directories and node_modules are skipped.
 */
export function scanProjectFiles(directory, limit = SCAN_FILE_LIMIT) {
  const files = [];
  const queue = [{ dir: directory, prefix: '', depth: 0 }];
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
 * paths is the session state pair from resolveSessionStatePathsForHook ({ readPath, writePath }), or null when the
 * session id is missing or invalid; without paths nothing is recorded, and the note is given on every due prompt.
 * The knowledge sentinel is written only by commit(), which the hook calls after it emits the note; a hook path that
 * drops the note leaves the sentinel unwritten so the next knowledge prompt gets it.
 */
export function workContextNoteFor(paths, result) {
  const due = result.context === 'knowledge' && result.confidence !== 'low';
  const note = `${KNOWLEDGE_WORK_NOTE}\n\n`;
  if (!paths) return { text: due ? note : '', commit() {} };
  const record = (context) => {
    try {
      atomicWriteFileSync(paths.writePath, `${JSON.stringify({ context })}\n`);
    } catch {
      // The hook fails open: without a record the note can repeat, which is bounded by the block size.
    }
  };
  const previous = readSeen(paths.readPath);
  if (!due && result.context === 'dev' && result.confidence !== 'low' && previous !== 'other') record('other');
  const text = due && previous !== 'knowledge' ? note : '';
  return {
    text,
    commit() {
      if (text) record('knowledge');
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

const STAGE_HINT_OFF = 'Off: unset OMC_STAGE_HINTS.';

// Stage rules per work context, checked in order; the first rule that matches the prompt wins. The stage table follows
// claude-octopus (MIT), skill-context-detection: the skill that fits the stage of the work, different for dev and knowledge.
// Each rule names a skill that exists in skills/.
const STAGE_RULES = new Map([
  ['dev', [
    {
      skill: 'debug', label: 'debugging', purpose: 'runs a systematic investigation',
      match: (text) => /(?<!\p{L})at\s.+:\d+:\d+|failing test|nie działa|błąd:/u.test(text),
    },
    {
      skill: 'release', label: 'a release', purpose: 'runs the release checklist',
      match: (text) => /(?<!\p{L})(?:release|ship|wydani)\p{L}*/u.test(text),
    },
    {
      skill: 'get-pr-comments', label: 'PR review comments', purpose: 'reads and answers the PR comments',
      match: (text) => /\/pull\/\d+|(?<!\p{L})pr\s*#\d+/u.test(text) && /(?<!\p{L})(?:comments|uwagi)(?!\p{L})/u.test(text),
    },
    {
      skill: 'brainstorm', label: 'idea work', purpose: 'runs a guided brainstorm',
      match: (text) => /(?<!\p{L})(?:brainstorm|ideas|burza mózg|pomysł)\p{L}*/u.test(text),
    },
    {
      skill: 'plan', label: 'planning', purpose: 'writes a plan before any code',
      match: (text) => /(?<!\p{L})(?:plan|zaplanuj)\p{L}*/u.test(text),
    },
  ]],
  ['knowledge', [
    {
      skill: 'research', label: 'research', purpose: 'collects and cites sources',
      match: (text) => /(?<!\p{L})(?:research|zbadaj|sources|źród)\p{L}*/u.test(text),
    },
    {
      skill: 'external-context', label: 'a docs question', purpose: 'pulls outside documentation',
      match: (text) => /(?<!\p{L})(?:docs|dokumentacj)\p{L}*/u.test(text),
    },
    {
      skill: 'technical-writing', label: 'writing', purpose: 'drafts the technical text',
      match: (text) => /(?<!\p{L})(?:write up|opisz)\p{L}*/u.test(text),
    },
  ]],
]);

/**
 * The skill that fits the stage of a plain prompt, or null. The rules are the table of the work context: dev or knowledge.
 * The note is one line of at most 160 bytes that names the skill and how to switch the hint off.
 */
export function suggestStageSkill({ prompt = '', context } = {}) {
  const text = String(prompt).toLowerCase();
  const rule = (STAGE_RULES.get(context) ?? []).find((candidate) => candidate.match(text));
  if (!rule) return null;
  return {
    skill: rule.skill,
    note: `Tip: this looks like ${rule.label}; /oh-my-claudecode:${rule.skill} ${rule.purpose}. ${STAGE_HINT_OFF}`,
  };
}

/** The skills already hinted in this session, from the state file. A missing file is an empty list; any other error throws. */
function readShownSkills(path) {
  let raw;
  try {
    raw = readRegularFile(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const shown = JSON.parse(raw).shown;
  if (!Array.isArray(shown)) throw new TypeError('stage hint state has no list of shown skills');
  return shown;
}

/**
 * The stage hint for this prompt with its trailing blank line, or '' when none is due. Each skill is hinted once per state
 * file (one per session). statePath is the session's stage-hints state file. A read or write error gives no hint.
 */
export function stageHintNoteFor(statePath, { prompt = '', context } = {}) {
  const suggestion = suggestStageSkill({ prompt, context });
  if (!suggestion) return '';
  try {
    const shown = readShownSkills(statePath);
    if (shown.includes(suggestion.skill)) return '';
    atomicWriteFileSync(statePath, `${JSON.stringify({ shown: [...shown, suggestion.skill] })}\n`);
  } catch {
    return '';
  }
  return `${suggestion.note}\n\n`;
}
