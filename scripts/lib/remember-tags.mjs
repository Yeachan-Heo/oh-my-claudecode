// The <remember> tags of a subagent's final report, saved to the working notes of the session. The SubagentStop hook
// (scripts/subagent-tracker.mjs) calls rememberSubagentReport once for each stop that is not blocked, so a foreground and a
// background agent are read alike and one report gives one note per tag. The PostToolUse hook reads no tags: the Task result
// of a background agent carries no report.

import process from 'node:process';
import { createHash } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hookSessionId, sessionDirPath } from './agent-result-store.mjs';
import { maskHighConfidenceSecrets } from './jev-mask.mjs';
import { offRecordMarkedSync } from './off-record-gate.mjs';
import { loadSecretLiterals } from './secret-literals.mjs';
import { maskStoredSecretsWith } from './secret-mask.mjs';
import { resolveOmcStateRoot, sharedProjectDir } from './state-root.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Literal dist path, checked by scripts/plugin-shipping-surface.mjs.
const NOTEPAD_MODULE = join(__dirname, '..', '..', 'dist', 'hooks', 'notepad', 'index.js');
// Under the session directory: one empty file per saved note.
const CLAIMS_DIR = 'remember-claims';

const PRIORITY_TAG = /<remember\s+priority>([\s\S]*?)<\/remember>/gi;
const REGULAR_TAG = /<remember>([\s\S]*?)<\/remember>/gi;
// Claude Code runs an agent with isolation `worktree` in <repo>/.claude/worktrees/agent-<id>. Its notes belong to the main session,
// not to that worktree, which Claude Code removes when the agent changed nothing. Any other directory, such as a team worker's worktree,
// keeps its own notes.
const ISOLATED_AGENT_WORKTREE = /[\\/]\.claude[\\/]worktrees[\\/]agent-[^\\/]+(?:[\\/]|$)/;
/** The non-empty tags of a report: the priority ones first, then the regular ones. */
export function rememberTagsOf(text) {
  const notes = [];
  for (const [priority, regex] of [[true, PRIORITY_TAG], [false, REGULAR_TAG]]) {
    for (const match of text.matchAll(regex)) {
      const content = match[1].trim();
      if (content) notes.push({ priority, content });
    }
  }
  return notes;
}

// The directory whose notes the main session reads: the project of the session (CLAUDE_PROJECT_DIR), else the primary worktree of the
// repository. The directory of the hook for any other agent.
function sessionDirectoryOf(directory) {
  if (!ISOLATED_AGENT_WORKTREE.test(directory)) return directory;
  return process.env.CLAUDE_PROJECT_DIR || sharedProjectDir(directory);
}

// One save per note: an exclusive create of a file named by the SHA-256 of the agent id, the report and the note's position. A hook that
// runs again for the same stop finds the file and saves nothing. Returns the file, or undefined when the note is already claimed or the
// claim cannot be created.
function claimNote(omcRoot, sessionId, agentId, text, position) {
  const dir = sessionDirPath(omcRoot, sessionId, CLAIMS_DIR);
  if (dir === undefined) return undefined;
  const file = join(dir, createHash('sha256').update(`${agentId}\n${position}\n${text}`).digest('hex'));
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

/**
 * Saves the <remember> tags of the last message of a stopped agent to the session's working notes: a priority tag to the
 * Priority Context, any other to Working Memory. Each note is framed as untrusted agent output and masked with the stored
 * secrets and the high-confidence secret patterns. An off-record session saves nothing. Fail-open: the stop is answered anyway.
 */
export async function rememberSubagentReport(data) {
  try {
    const text = typeof data?.last_assistant_message === 'string' ? data.last_assistant_message : '';
    if (!text.includes('<remember')) return;
    const notes = rememberTagsOf(text);
    const sessionId = hookSessionId(data);
    if (notes.length === 0 || !sessionId || typeof data.agent_id !== 'string' || data.agent_id === '') return;
    if (offRecordMarkedSync(sessionId)) return;
    // An unreadable secret store: a value that no pattern catches could be saved unmasked, so nothing is saved or claimed. A later stop retries.
    const { literals, notice } = loadSecretLiterals({});
    if (notice) {
      process.stderr.write(`${notice}\n`);
      return;
    }
    const { addPriorityNote, addWorkingMemoryEntry } = await import(pathToFileURL(NOTEPAD_MODULE).href);
    const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
    const directory = sessionDirectoryOf(cwd);
    const omcRoot = await resolveOmcStateRoot(directory);
    const source = typeof data.agent_type === 'string' && data.agent_type ? data.agent_type : 'subagent';
    // Without addPriorityNote (a module built before it) priority notes go to Working Memory instead of being lost.
    const addPriority = addPriorityNote ?? addWorkingMemoryEntry;
    for (const [position, { priority, content }] of notes.entries()) {
      const claim = claimNote(omcRoot, sessionId, data.agent_id, text, position);
      if (claim === undefined) continue;
      const masked = maskStoredSecretsWith(content, literals, maskHighConfidenceSecrets);
      const framed = `[untrusted agent output from ${source}]\n${masked}`;
      let saved = false;
      try {
        // The session id puts a marker on a Working Memory entry (OMC_MEMORY=1 only), so the notes of this session can be read back.
        saved = (priority ? addPriority(directory, framed) : addWorkingMemoryEntry(directory, framed, sessionId)) === true;
      } catch {
        // A note that throws is not saved, as one that returns false: the others still go on.
      }
      if (!saved) {
        // The claim goes, so the next stop with the same report saves this note again.
        try {
          unlinkSync(claim);
        } catch {
          // The claim stays: this note is not retried.
        }
        process.stderr.write('[remember] a working note could not be saved; the next stop with the same report retries it\n');
      }
    }
  } catch {
    // Fail-open: a failure here never changes the answer to the stop.
  }
}
