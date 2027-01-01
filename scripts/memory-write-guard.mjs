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
 * Any other tool, path or text gets no decision.
 */

import { createHash } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { join, resolve, sep, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { homedir } from 'os';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { isHomeOrFilesystemRoot } from './lib/memory-project.mjs';
import { memoryOmcRoot } from './lib/memory-root.mjs';
import { memorySwitch } from './lib/memory-switch.cjs';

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
      // A regex entry was checked by safe-regex when memory_blacklist added it; the hook only compiles it.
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
  // Literal dist paths, checked by scripts/plugin-shipping-surface.mjs. The library's wiki path comes from utils/paths.js: memory-index.js
  // imports modules that need npm packages, which a plugin copy may lack.
  const here = dirname(fileURLToPath(import.meta.url));
  // Imported by file URL: a bare path such as C:\... or one containing '#' is not a valid import specifier.
  const config = await import(pathToFileURL(join(here, '..', 'dist', 'lib', 'memory-guard', 'config.js')).href);
  const verdict = await import(pathToFileURL(join(here, '..', 'dist', 'lib', 'memory-guard', 'verdict.js')).href);
  const blacklist = await import(pathToFileURL(join(here, '..', 'dist', 'lib', 'memory-guard', 'blacklist.js')).href);
  const wiki = await import(pathToFileURL(join(here, '..', 'dist', 'hooks', 'wiki', 'storage.js')).href);
  const paths = await import(pathToFileURL(join(here, '..', 'dist', 'lib', 'worktree-paths.js')).href);
  const utilPaths = await import(pathToFileURL(join(here, '..', 'dist', 'utils', 'paths.js')).href);
  return { config, verdict, blacklist, wiki, paths, utilPaths };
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
  // The root the MCP tools use: the git top level of the session. The blacklist file is the one of the repository (blacklistPath),
  // shared by its worktrees; the conflict allowlist sits beside it.
  // With OMC_MEMORY=1 the home directory and a filesystem root are in no project: they have no project list and no project wiki, so the
  // write is checked against the library list alone, as memory_save checks a save from there.
  // Without dist the blacklist still applies, read from the memory location scripts/lib gives (OMC_MEMORY=1), or else the session directory.
  // A git top level that is the home directory (a dotfiles repository) is in no project: the session directory is the root then.
  const top = core ? core.paths.getGitTopLevel(cwd) : null;
  const root = top && !(memorySwitch('memory') && isHomeOrFilesystemRoot(top)) ? top : cwd;
  let noProject = false;
  let blacklistFile;
  if (core) {
    noProject = memorySwitch('memory') && isHomeOrFilesystemRoot(root);
    blacklistFile = noProject
      ? core.blacklist.libraryBlacklistPath(core.utilPaths.getGlobalWikiDir())
      : core.blacklist.blacklistPath(root);
  } else if (memorySwitch('memory') && isHomeOrFilesystemRoot(cwd)) {
    blacklistFile = libraryBlacklistFile();
  } else {
    const omcRoot = memorySwitch('memory') ? await memoryOmcRoot(cwd) : null;
    blacklistFile = join(omcRoot ?? join(cwd, '.omc'), 'memory', 'blacklist.json');
  }
  const entries = readJsonArray(blacklistFile);
  if (entries === null) {
    return {
      decision: 'ask',
      reason: `Memory guard: ${blacklistFile} is not a JSON array. Repair or remove the file; the write needs confirmation until then.`,
    };
  }

  // An entry the hook cannot judge makes the write unusable: the caller asks instead of passing the write.
  if (entries.some(entry => !usableBlacklistEntry(entry))) {
    return {
      decision: 'ask',
      reason: `Memory guard: a blacklist entry in ${blacklistFile} is malformed (it needs kind substring or regex and a string pattern), so the write cannot be checked. Repair or remove the entry with memory_blacklist; the write needs confirmation until then.`,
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

  if (!core || noProject || !core.config.memoryGuardEnabled()) return null;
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
  // The allowlist beside the blacklist file, as conflicts.ts keeps it, so a pair allowed from any worktree holds here.
  const allowed = allowedPairHashes(join(dirname(blacklistFile), 'conflict-allowlist.json'));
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
function allowedPairHashes(file) {
  const allowed = new Set();
  for (const entry of readJsonArray(file) ?? []) {
    if (entry && typeof entry === 'object') allowed.add(`${entry.a}|${entry.b}`);
  }
  return allowed;
}

// The entries of a JSON array file: [] when the file is missing, null when it is not a JSON array. Entries are returned as they are.
function readJsonArray(file) {
  if (!existsSync(file)) return [];
  try {
    const value = JSON.parse(readFileSync(file, 'utf-8'));
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// The library's list without dist: global-memory/blacklist.json under $OMC_HOME, or under the legacy ~/.omc, as getGlobalWikiDir resolves it.
// The home directory is read as getUserHomeDir in src/utils/paths.ts reads it.
function libraryBlacklistFile() {
  const home = process.platform === 'win32'
    ? process.env.USERPROFILE || process.env.HOME || homedir()
    : process.env.HOME || homedir();
  return join(process.env.OMC_HOME?.trim() || join(home, '.omc'), 'global-memory', 'blacklist.json');
}

// A blacklist entry the hook can judge: an object with the kind substring or regex and a string pattern.
function usableBlacklistEntry(entry) {
  return entry !== null && typeof entry === 'object'
    && (entry.kind === 'substring' || entry.kind === 'regex')
    && typeof entry.pattern === 'string';
}

function pairKey(a, b) {
  const ha = createHash('sha256').update(a).digest('hex');
  const hb = createHash('sha256').update(b).digest('hex');
  return ha < hb ? `${ha}|${hb}` : `${hb}|${ha}`;
}
