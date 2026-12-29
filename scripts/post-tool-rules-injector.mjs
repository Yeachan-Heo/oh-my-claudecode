#!/usr/bin/env node
/* global process, console */

/**
 * PostToolUse Hook: Rules and directory context (issue #2577 bug 2, issue #4006 finding 1)
 *
 * The one PostToolUse handler for Read, Write, Edit and MultiEdit. It injects three kinds of context:
 * - rule files (.claude/rules, .github/instructions, .cursor/rules, ~/.claude/rules) that apply to the accessed file;
 * - the nearest README.md / AGENTS.md files between the accessed file and the working directory root
 *   (post-tool-directory-context-injector.mjs, loaded as a module);
 * - the note of the opt-in formatter after an edit (post-tool-formatter.mjs, loaded as a module, OMC_FORMATTER=1).
 * With OMC_CONFLICT_HINT=1, a Read of a file with git conflict markers also gets a conflict hint, placed before the rules.
 *
 * Uses content-hash + realpath dedup (via rules-injector storage) so the same
 * rule is never injected more than once per session regardless of how many
 * files are accessed. A subagent keeps its own record, so the rules it receives
 * do not hide them from the main session, and the other way round.
 *
 * Worktree safety (bug 3): project root is derived from the ACCESSED FILE's
 * path via findProjectRoot, not from data.cwd. A .git FILE at the worktree
 * root stops the upward walk, preventing parent-repo rules from leaking in.
 *
 * The parts together fit CONTEXT_LIMIT_CHARS. Whole entries are packed into the budget; an entry that does not fit is left
 * out and not marked as injected, and a notice names its path.
 */

import { isAbsolute, join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readFileSync, statSync } from 'fs';
import { readStdin } from './lib/stdin.mjs';
import { loadContextText, loadEnvelope } from './lib/context-text-loader.mjs';
import { scanConflictLines } from './lib/conflict-scan.mjs';
import { isToolGroupEnabled } from './lib/tool-groups.mjs';
import { directoryContextFor } from './post-tool-directory-context-injector.mjs';
import { formatterContextFor } from './post-tool-formatter.mjs';
import { readDedupEnabled, recordReadDedup } from './lib/read-dedup.mjs';
import { historyHasContext, isContextDedupEnabled } from './lib/hook-context-dedup.mjs';
import { historyPathOf } from './lib/transcript-reader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function getRuntimeBaseDir() {
  return process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..');
}

// Dynamic import — graceful no-op when dist/ is not built (first run / dev)
let createRulesInjectorHook = null;
try {
  const runtimeBase = getRuntimeBaseDir();
  const mod = await import(
    pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'rules-injector', 'index.js')).href
  );
  createRulesInjectorHook = mod.createRulesInjectorHook;
} catch {
  // dist not available — skip rules injection silently
}

// The store of the injected rules (dist), used only by the context dedup path (OMC_CONTEXT_DEDUP=1).
let ruleStore = null;
try {
  // Literal dist path, checked by scripts/plugin-shipping-surface.mjs.
  const runtimeBase = getRuntimeBaseDir();
  const storage = await import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'rules-injector', 'storage.js')).href);
  const matcher = await import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'rules-injector', 'matcher.js')).href);
  ruleStore = {
    load: storage.loadInjectedRules,
    save: storage.saveInjectedRules,
    hash: matcher.createContentHash,
    key: storage.injectedRulesStoreKey,
  };
} catch {
  // dist not available — the dedup path is skipped
}

// Claude Code caps one hook's additionalContext at 10000 characters (over the cap it replaces the text with a file path).
// Measure each candidate with identifier escaping and the decode note before marking it injected.
const CONTEXT_LIMIT_CHARS = 9000;
const PART_SEPARATOR = '\n\n';

// Conflict hint (opt-in, OMC_CONFLICT_HINT=1): a Read of a file with git conflict markers gets one line with its block count
// and line ranges. The parts are bounded (the path to 300 characters, ten ranges), so the hint is well within 1200 characters.
const CONFLICT_SCAN_MAX_BYTES = 2 * 1024 * 1024;
const CONFLICT_HINT_RANGES = 10;
const CONFLICT_HINT_PATH_MAX = 300;

async function conflictHintFor({ toolName, filePath }, offset, displayPath) {
  if (process.env.OMC_CONFLICT_HINT !== '1' || toolName !== 'Read') return '';
  if (offset !== undefined && offset !== null && offset !== '' && Number(offset) !== 1) return '';
  let content;
  try {
    // Only a regular file is read: a named pipe or a device can report size 0 and would block the read.
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > CONFLICT_SCAN_MAX_BYTES) return '';
    content = readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
  // A bare marker (no label) is a valid conflict too: the prefix alone is the pre-check, scanConflictLines decides the blocks.
  if (!content.includes('<<<<<<<')) return '';
  const lines = content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const blocks = scanConflictLines(lines, 1);
  if (blocks.length === 0) return '';
  // The path is a name the model reads: a removed character or a structure marker is escaped, not written (see escapeIdentifier).
  const { escapeIdentifier } = await import('./lib/context-text-sanitize.mjs');
  const shown = escapeIdentifier(displayPath.length > CONFLICT_HINT_PATH_MAX
    ? `...${displayPath.slice(-(CONFLICT_HINT_PATH_MAX - 3))}`
    : displayPath);
  const ranges = blocks.slice(0, CONFLICT_HINT_RANGES).map((block) => `L${block.startLine}-${block.endLine}`).join(', ');
  const more = blocks.length > CONFLICT_HINT_RANGES ? ` and ${blocks.length - CONFLICT_HINT_RANGES} more` : '';
  const word = blocks.length === 1 ? 'conflict' : 'conflicts';
  const next = isToolGroupEnabled('conflict', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)
    ? 'Use conflict_list to see the blocks and conflict_resolve to replace one.'
    : 'Load fix-merge-conflicts through the skill-router skill for the procedure.';
  return `Merge conflict markers: ${blocks.length} ${word} in ${shown}, at ${ranges}${more}. ${next}`;
}

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the rules file text read from disk is cleaned before it is
// injected. The header of each rule names its file and says which glob made it apply, so the paths of the rule files and
// the matching globs are identifiers: they are written exactly, and the text around them is cleaned (see
// cleanTextBlockKeeping). The module is loaded only when the switch is on; with the switch off the text is injected unchanged.
// Stage the cache update until the combined handler has finished directory I/O.
// A stored rule counts as injected only while its block is in the transcript after the last compact_boundary. A stored
// rule whose block is gone is removed from the store, so the injector writes it again. Runs before the injector reads the store.
function forgetRulesNotInHistory(hook, filePath, sessionId, transcriptPath, agentId) {
  if (!ruleStore || typeof hook.getRulesForFile !== 'function') return;
  const rules = hook.getRulesForFile(filePath);
  if (rules.length === 0) return;
  // The store is keyed per subagent, the transcript path is built from the session id and the agent id.
  const storeKey = ruleStore.key(sessionId, agentId);
  const stored = ruleStore.load(storeKey);
  const history = historyPathOf(transcriptPath, sessionId, agentId);
  // No history to read (a subagent without its own transcript): nothing shows the delivery, so the stored rules stay as they are.
  if (!history) return;
  const candidates = rules
    .map((rule) => ({ rule, hash: ruleStore.hash(rule.content) }))
    .filter(({ rule, hash }) => stored.contentHashes.has(hash) || stored.realPaths.has(rule.realPath));
  // The same text can sit in several rule files (a rule in .claude/rules and in .cursor/rules), and the header of the file read now
  // can name another match reason. A text counts as delivered when the block, the header or the body of any copy is in the history.
  const delivered = new Set();
  for (const { rule, hash } of candidates) {
    if (delivered.has(hash)) continue;
    // The content may be cleaned or cut before it is written, so the block, the header alone and the body alone are checked.
    const header = `[Rule: ${rule.relativePath}]\n[Match: ${rule.matchReason}]`;
    const parts = [`${header}\n${rule.content}`, header, ...(rule.content ? [rule.content] : [])];
    if (parts.some((part) => historyHasContext(history, part, { hookEvent: 'PostToolUse' }))) delivered.add(hash);
  }
  let changed = false;
  for (const { rule, hash } of candidates) {
    if (delivered.has(hash)) continue;
    stored.contentHashes.delete(hash);
    stored.realPaths.delete(rule.realPath);
    changed = true;
  }
  if (changed) ruleStore.save(storeKey, stored);
}

async function rulesContextFor({ toolName, filePath, sessionId, cwd, transcriptPath, agentId }, maxChars) {
  if (!createRulesInjectorHook) return null;

  // createRulesInjectorHook uses cwd only for relative-path resolution.
  // Internally, processToolExecution calls findProjectRoot(filePath) to
  // determine the project boundary — so worktree isolation is maintained
  // even when cwd points to a parent repository.
  const hook = createRulesInjectorHook(cwd);
  if (transcriptPath && hook.isTrackedTool(toolName) && isContextDedupEnabled()) {
    // A failed check leaves the store as it is, which is the behaviour without the switch.
    try { forgetRulesNotInHistory(hook, filePath, sessionId, transcriptPath, agentId); } catch { /* store unchanged */ }
  }
  const sanitize = await loadContextText();
  // Opt-in untrusted-data envelope (OMC_UNTRUSTED_ENVELOPE=1 or true): the whole rules text is framed, and the frame cleans it
  // (see untrustedEnvelopeAround). The frame is part of what measure returns, so the packing budget counts it.
  const envelope = await loadEnvelope();
  // The same module as the cleaning switch loads when only the envelope is on (see the loader); with neither, nothing is cleaned.
  const cleaner = sanitize ?? envelope;
  function ruleNames() {
    if (typeof hook.getRulesForFile !== 'function') return [];
    try {
      return hook.getRulesForFile(filePath).flatMap((rule) => [
        rule.relativePath,
        ...(rule.realPath ? [rule.realPath] : []),
        ...(String(rule.matchReason).startsWith('glob: ') ? [String(rule.matchReason).slice('glob: '.length)] : []),
      ]);
    } catch {
      // The names are not known: the text is cleaned as a whole.
      return [];
    }
  }
  // Packing measures even an empty cache hit. Only discover identifiers for nonempty output.
  // Only identifiers that change when escaped affect rendering. Filter once,
  // rather than searching every candidate prefix for every discovered path.
  let escapedNames;
  const identifiers = () => escapedNames ??= [...new Set(ruleNames())]
    .filter(name => cleaner.escapeIdentifier(name) !== name);
  const render = text => {
    if (!text || !cleaner) return text;
    const cleaned = cleaner.cleanTextBlockKeeping(text, identifiers());
    return envelope ? envelope.untrustedEnvelopeAround(cleaned, 'file-content') : cleaned;
  };
  const measure = text => {
    if (!cleaner) return text.length;
    if (!text) return text.length;
    // Plain ASCII cleaning preserves length except for structure markers. The frame adds length, so it is measured as well.
    if (!envelope && !identifiers().length && !/[<\u0080-\uFFFF]/.test(text)) return text.length;
    return render(text).length;
  };
  let commit;
  const rulesText = hook.processToolExecution(toolName, filePath, sessionId, maxChars,
    measure, save => { commit = save; }, agentId);
  return rulesText ? { text: render(rulesText), commit } : null;
}

// A plain Read of a page file (<wiki dir>/<page>.md) gets the **Check:** lines of the page's file sources. The path is tested
// first: any other path returns here without touching the disk or loading a module. The wiki root is the one of the call's
// cwd, and the page must sit in that root's wiki directory, so OMC_STATE_DIR is followed.
const WIKI_PAGE_PATH = /[\\/]wiki[\\/][^\\/]+\.md$/;

async function wikiPageCheckFor(filePath, cwd) {
  if (!WIKI_PAGE_PATH.test(filePath)) return '';
  try {
    const base = getRuntimeBaseDir();
    const { resolveWikiRoot } = await import(pathToFileURL(join(base, 'dist', 'tools', 'wiki-root.js')).href);
    const resolved = resolveWikiRoot(cwd);
    if (!resolved.ok) return '';
    const wiki = await import(pathToFileURL(join(base, 'dist', 'hooks', 'wiki', 'wiki-evidence.js')).href);
    return wiki.staleLinesForPageFile(resolved.root, filePath).map((line) => `**Check:** ${line}`).join('\n');
  } catch {
    return '';
  }
}

async function main() {
  // Skip guard: honor the documented kill switches (see issues #838, #3253).
  // Both parts inject context on PostToolUse alongside post-tool-verifier.mjs, so they
  // accept the same `post-tool-use` event token.
  const _skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    _skipHooks.includes('post-tool-use')
  ) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  try {
    const input = await readStdin();
    if (!input.trim()) {
      console.log(JSON.stringify({ continue: true }));
      return;
    }

    let data = {};
    try { data = JSON.parse(input); } catch { /* ignore parse errors */ }

    const toolName  = data.tool_name  || data.toolName  || '';
    const toolInput = data.tool_input || data.toolInput  || {};
    const sessionId = data.session_id || data.sessionId  || 'unknown';
    const cwd       = data.cwd        || process.cwd();

    const rawPath = toolInput.file_path || toolInput.path || null;
    if (!rawPath) {
      console.log(JSON.stringify({ continue: true }));
      return;
    }

    // Resolve relative paths against the shell CWD
    const filePath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
    const transcriptPath = data.transcript_path || data.transcriptPath || '';
    const agentId = typeof data.agent_id === 'string' ? data.agent_id : '';
    const args = { toolName, filePath, sessionId, cwd, transcriptPath, agentId };

    // A plain Read of a project wiki page also gets the Check lines of its file sources (see wikiPageCheckFor).
    const pageCheckText = toolName === 'Read' ? await wikiPageCheckFor(filePath, cwd) : '';

    // Unchanged-file read placeholder (OMC_READ_DEDUP=1, lib/read-dedup.mjs): remember what this agent read, forget what it wrote.
    if (readDedupEnabled()) {
      try {
        await recordReadDedup({
          directory: cwd,
          sessionId: typeof data.session_id === 'string' ? data.session_id : '',
          agentId: typeof data.agent_id === 'string' ? data.agent_id : '',
          toolName,
          toolInput,
          filePath,
        });
      } catch {
        // Fail open: the record is best effort.
      }
    }

    // Each part fails on its own: an error in one leaves the other part in place. The hashline tag line of a Read
    // (OMC_HASHLINE=1), the conflict hint and the formatter note take their room from the budget first; the rules come next,
    // and the directory context gets what the others left.
    let hashlineText = '';
    if (process.env.OMC_HASHLINE === '1' && toolName === 'Read') {
      // Loaded only with the switch on, so a broken library cannot stop the rules and the directory context.
      try {
        const { hashlineForRead } = await import('./lib/hashline-state.mjs');
        hashlineText = hashlineForRead({ displayPath: rawPath, filePath });
      } catch {
        hashlineText = '';
      }
    }
    const hintText = await conflictHintFor(args, toolInput.offset, rawPath).catch(() => '');
    const budget = [pageCheckText, hashlineText, hintText].reduce((left, text) => left - (text ? text.length + PART_SEPARATOR.length : 0), CONTEXT_LIMIT_CHARS);
    const formatterText = (await formatterContextFor(args).catch(() => null)) ?? '';
    const formatterBudget = formatterText ? formatterText.length + PART_SEPARATOR.length : 0;
    const rules = await rulesContextFor(args, budget - formatterBudget).catch(() => null);
    const rulesText = rules?.text ?? '';
    const directoryBudget = budget - formatterBudget - (rulesText ? rulesText.length + PART_SEPARATOR.length : 0);
    const directoryText = (await directoryContextFor(args, directoryBudget).catch(() => null)) ?? '';
    const texts = [pageCheckText, hashlineText, hintText, rulesText, directoryText, formatterText].filter(Boolean);

    if (texts.length > 0) {
      console.log(JSON.stringify({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: texts.join('\n\n'),
        },
      }));
      try { rules?.commit?.(); } catch { /* Cache writes are best effort. */ }
    } else {
      console.log(JSON.stringify({ continue: true }));
    }
  } catch {
    // Always continue on error — context injection is additive only
    console.log(JSON.stringify({ continue: true }));
  }
}

main();
