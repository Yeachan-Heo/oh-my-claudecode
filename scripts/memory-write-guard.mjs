#!/usr/bin/env node

/**
 * Memory write guard for native memory files (OMC_MEMORY_GUARD=1).
 *
 * Claude Code's own memory (a `memory` directory under a project's
 * `~/.claude/projects/<project>/`) is written by Write, Edit and MultiEdit, which
 * skip the MCP write paths. nativeMemoryWriteDecision judges such a write before it runs:
 *
 *   - the new text matches a blacklist entry            -> deny (BLACKLISTED:<id>)
 *   - the new text conflicts with a stored wiki page    -> ask (the user decides)
 *
 * The PreToolUse hook scripts/pre-tool-enforcer.mjs calls it, so the guard starts no node process of its own.
 * Run as a script, it judges one PreToolUse payload from stdin and prints the decision.
 * Any other tool, path or text gets no decision.
 */

import { createHash } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { join, resolve, sep, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

const MEMORY_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

/** The text a tool call would write: Write's content, Edit's new_string, or every MultiEdit new_string. */
export function writtenTexts(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return [];
  if (toolName === 'Write' && typeof toolInput.content === 'string') return [toolInput.content];
  if (toolName === 'Edit' && typeof toolInput.new_string === 'string') return [toolInput.new_string];
  if (toolName === 'MultiEdit' && Array.isArray(toolInput.edits)) {
    return toolInput.edits.map(edit => edit?.new_string).filter(text => typeof text === 'string');
  }
  return [];
}

/**
 * True when the path is a memory file: <config dir>/projects/<project>/memory/<name>.md.
 * The config dir is CLAUDE_CONFIG_DIR, or ~/.claude when it is not set.
 */
export function isNativeMemoryPath(filePath, configDir) {
  if (typeof filePath !== 'string' || filePath === '' || !configDir) return false;
  const abs = resolve(filePath);
  const parts = abs.slice(resolve(configDir).length + 1).split(sep);
  return abs.startsWith(resolve(configDir) + sep)
    && parts.length === 4
    && parts[0] === 'projects'
    && parts[2] === 'memory'
    && parts[3].endsWith('.md');
}

// The first entry the text matches, as { entry, unusable: false }. A regex entry that does not compile cannot be checked,
// so it returns { entry, unusable: true } and the caller asks instead of passing the write.
function blacklistMatch(entries, text) {
  for (const entry of entries) {
    if (entry.kind === 'substring') {
      if (text.toLowerCase().includes(String(entry.pattern).toLowerCase())) return { entry, unusable: false };
    } else {
      // Regex entries are checked by the MCP side, where safe-regex runs; the hook reads the same file.
      let regex;
      try {
        regex = new RegExp(entry.pattern, 'i');
      } catch {
        return { entry, unusable: true };
      }
      if (regex.test(text)) return { entry, unusable: false };
    }
  }
  return null;
}

async function loadCore() {
  const distRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  // Imported by file URL: a bare path such as C:\... or one containing '#' is not a valid import specifier.
  const load = (...parts) => import(pathToFileURL(join(distRoot, ...parts)).href);
  const config = await load('lib', 'memory-guard', 'config.js');
  const verdict = await load('lib', 'memory-guard', 'verdict.js');
  const blacklist = await load('lib', 'memory-guard', 'blacklist.js');
  const wiki = await load('hooks', 'wiki', 'storage.js');
  const paths = await load('lib', 'worktree-paths.js');
  return { config, verdict, blacklist, wiki, paths };
}

/**
 * The decision for one PreToolUse call: null when the call passes, else { decision, reason } with decision 'deny' or 'ask'.
 * `toolInput` is the tool's input and `cwd` the session directory. Nothing is judged unless OMC_MEMORY_GUARD=1.
 */
export async function nativeMemoryWriteDecision(toolName, toolInput, cwd) {
  if (process.env.OMC_MEMORY_GUARD !== '1') return null;
  if (!MEMORY_TOOLS.has(toolName)) return null;
  if (!isNativeMemoryPath(toolInput?.file_path, getClaudeConfigDir())) return null;

  const texts = writtenTexts(toolName, toolInput);
  if (texts.length === 0) return null;

  let core = null;
  try {
    core = await loadCore();
  } catch (error) {
    process.stderr.write(`memory-write-guard: the dist modules did not load (${error.message}); only the blacklist is checked. Run the build.\n`);
  }
  // The root and state directory the MCP tools use: the git top level of the session, then getOmcRoot (OMC_STATE_DIR).
  // The blacklist file is the one of the repository (blacklistPath), shared by its worktrees.
  // Without dist the blacklist still applies, read from the session directory.
  const root = core ? core.paths.getGitTopLevel(cwd) || cwd : cwd;
  const omcRoot = core ? core.paths.getOmcRoot(root) : join(cwd, '.omc');
  const blacklistFile = core ? core.blacklist.blacklistPath(root) : join(omcRoot, 'memory', 'blacklist.json');
  const entries = readJsonArray(blacklistFile);
  if (entries === null) {
    return {
      decision: 'ask',
      reason: `Memory guard: ${blacklistFile} is not a JSON array. Repair or remove the file; the write needs confirmation until then.`,
    };
  }

  for (const text of texts) {
    const hit = blacklistMatch(entries, text);
    if (hit?.unusable) {
      return {
        decision: 'ask',
        reason: `Memory guard: blacklist entry ${hit.entry.id} is not a valid regex, so the write cannot be checked. Repair or remove the entry with memory_blacklist; the write needs confirmation until then.`,
      };
    }
    if (hit) {
      return {
        decision: 'deny',
        reason: `BLACKLISTED:${hit.entry.id} (${hit.entry.reason || 'blacklisted text'}). Remove the text or remove the entry with memory_blacklist.`,
      };
    }
  }

  if (!core || !core.config.memoryGuardEnabled()) return null;
  const { verdict, wiki } = core;

  const pages = wiki.readAllPages(root).filter(wiki.isActivePage);
  const candidates = pages.map(page => ({
    id: `wiki:${page.filename.replace(/\.md$/, '')}`,
    kind: 'wiki',
    title: page.frontmatter.title,
    // The body only: the heading that createPage adds is not part of what was written.
    text: page.content.replace(/^\n# [^\n]*\n\n/, '').replace(/\n$/, ''),
    tags: page.frontmatter.tags,
    category: page.frontmatter.category,
  }));
  const allowed = allowedPairHashes(omcRoot);
  for (const text of texts) {
    // The file name is not written text, so it is not the title of the write.
    const judgement = verdict.judgeWrite(
      { kind: 'note', title: '', text, tags: [] },
      candidates.filter(candidate => !allowed.has(pairKey(text, candidate.text))),
    );
    if (judgement.verdict === 'conflict') {
      return {
        decision: 'ask',
        reason: `Memory guard: this write conflicts with ${judgement.with.join(', ')}. Confirm the write, or correct the wiki page it conflicts with.`,
      };
    }
  }
  return null;
}

// The pairs of texts the user allowed (memory_conflicts allow), by the sha256 of each text, as conflicts.ts stores them.
// An unreadable allowlist allows nothing, so a conflict is asked again rather than passed.
function allowedPairHashes(omcRoot) {
  const allowed = new Set();
  for (const entry of readJsonArray(join(omcRoot, 'memory', 'conflict-allowlist.json')) ?? []) {
    allowed.add(`${entry.a}|${entry.b}`);
  }
  return allowed;
}

// The entries of a JSON array file: [] when the file is missing, null when it is not a JSON array.
function readJsonArray(file) {
  if (!existsSync(file)) return [];
  try {
    const value = JSON.parse(readFileSync(file, 'utf-8'));
    return Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') : null;
  } catch {
    return null;
  }
}

function pairKey(a, b) {
  const ha = createHash('sha256').update(a).digest('hex');
  const hb = createHash('sha256').update(b).digest('hex');
  return ha < hb ? `${ha}|${hb}` : `${hb}|${ha}`;
}

function emit(permissionDecision, permissionDecisionReason) {
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
  })}\n`);
}

async function main() {
  hardenWindowsExeSearch();
  if (process.env.OMC_MEMORY_GUARD !== '1') process.exit(0);

  let payload = null;
  try {
    payload = JSON.parse(await readStdin(1000));
  } catch {
    process.exit(0);
  }
  if (!payload) process.exit(0);

  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const found = await nativeMemoryWriteDecision(payload.tool_name, payload.tool_input, cwd);
  if (found) emit(found.decision, found.reason);
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`memory-write-guard: ${error?.message ?? error}\n`);
    process.exit(0);
  });
}
