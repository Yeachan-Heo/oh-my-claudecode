#!/usr/bin/env node

/**
 * PostToolUse Hook: Rules and directory context (issue #2577 bug 2, issue #4006 finding 1)
 *
 * The one PostToolUse handler for Read, Write, Edit and MultiEdit. It injects two kinds of context:
 * - rule files (.claude/rules, .github/instructions, .cursor/rules, ~/.claude/rules) that apply to the accessed file;
 * - the nearest README.md / AGENTS.md files between the accessed file and the working directory root
 *   (post-tool-directory-context-injector.mjs, loaded as a module).
 *
 * Uses content-hash + realpath dedup (via rules-injector storage) so the same
 * rule is never injected more than once per session regardless of how many
 * files are accessed.
 *
 * Worktree safety (bug 3): project root is derived from the ACCESSED FILE's
 * path via findProjectRoot, not from data.cwd. A .git FILE at the worktree
 * root stops the upward walk, preventing parent-repo rules from leaking in.
 *
 * Both parts together fit CONTEXT_LIMIT_CHARS. Whole entries are packed into the budget; an entry that does not fit is left
 * out and not marked as injected, and a notice names its path.
 */

import { isAbsolute, join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { loadContextText, loadEnvelope } from './lib/context-text-loader.mjs';
import { directoryContextFor } from './post-tool-directory-context-injector.mjs';
import { historyHasContext, isContextDedupEnabled } from './lib/hook-context-dedup.mjs';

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
  const ruleModules = join(getRuntimeBaseDir(), 'dist', 'hooks', 'rules-injector');
  const storage = await import(pathToFileURL(join(ruleModules, 'storage.js')).href);
  const matcher = await import(pathToFileURL(join(ruleModules, 'matcher.js')).href);
  ruleStore = {
    load: storage.loadInjectedRules,
    save: storage.saveInjectedRules,
    hash: matcher.createContentHash,
  };
} catch {
  // dist not available — the dedup path is skipped
}

// Claude Code caps one hook's additionalContext at 10000 characters (over the cap it replaces the text with a file path).
// Measure each candidate with identifier escaping and the decode note before marking it injected.
const CONTEXT_LIMIT_CHARS = 9000;
const PART_SEPARATOR = '\n\n';

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the rules file text read from disk is cleaned before it is
// injected. The header of each rule names its file and says which glob made it apply, so the paths of the rule files and
// the matching globs are identifiers: they are written exactly, and the text around them is cleaned (see
// cleanTextBlockKeeping). The module is loaded only when the switch is on; with the switch off the text is injected unchanged.
// Stage the cache update until the combined handler has finished directory I/O.
// A stored rule counts as injected only while its block is in the transcript after the last compact_boundary. A stored
// rule whose block is gone is removed from the store, so the injector writes it again. Runs before the injector reads the store.
function forgetRulesNotInHistory(hook, filePath, sessionId, transcriptPath) {
  if (!ruleStore || typeof hook.getRulesForFile !== 'function') return;
  const rules = hook.getRulesForFile(filePath);
  if (rules.length === 0) return;
  const stored = ruleStore.load(sessionId);
  let changed = false;
  for (const rule of rules) {
    const hash = ruleStore.hash(rule.content);
    if (!stored.contentHashes.has(hash) && !stored.realPaths.has(rule.realPath)) continue;
    const block = `[Rule: ${rule.relativePath}]\n[Match: ${rule.matchReason}]\n${rule.content}`;
    if (historyHasContext(transcriptPath, block, { hookEvent: 'PostToolUse' })) continue;
    stored.contentHashes.delete(hash);
    stored.realPaths.delete(rule.realPath);
    changed = true;
  }
  if (changed) ruleStore.save(sessionId, stored);
}

async function rulesContextFor({ toolName, filePath, sessionId, cwd, transcriptPath }, maxChars) {
  if (!createRulesInjectorHook) return null;

  // createRulesInjectorHook uses cwd only for relative-path resolution.
  // Internally, processToolExecution calls findProjectRoot(filePath) to
  // determine the project boundary — so worktree isolation is maintained
  // even when cwd points to a parent repository.
  const hook = createRulesInjectorHook(cwd);
  if (transcriptPath && hook.isTrackedTool(toolName) && isContextDedupEnabled()) {
    // A failed check leaves the store as it is, which is the behaviour without the switch.
    try { forgetRulesNotInHistory(hook, filePath, sessionId, transcriptPath); } catch { /* store unchanged */ }
  }
  const sanitize = await loadContextText();
  // Opt-in untrusted-data envelope (OMC_UNTRUSTED_ENVELOPE=1 or true): the whole rules text is framed after it is cleaned.
  // The frame is part of what measure returns, so the packing budget counts it.
  const envelope = await loadEnvelope();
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
    .filter(name => sanitize.escapeIdentifier(name) !== name);
  const render = text => {
    if (!text || (!sanitize && !envelope)) return text;
    const cleaned = sanitize ? sanitize.cleanTextBlockKeeping(text, identifiers()) : text;
    return envelope ? envelope.untrustedEnvelopeAround(cleaned, 'file-content') : cleaned;
  };
  const measure = text => {
    if (!sanitize && !envelope) return text.length;
    if (!text) return text.length;
    // Plain ASCII cleaning preserves length except for structure markers. The frame adds length, so it is measured as well.
    if (!envelope && !identifiers().length && !/[<\u0080-\uFFFF]/.test(text)) return text.length;
    return render(text).length;
  };
  let commit;
  const rulesText = hook.processToolExecution(toolName, filePath, sessionId, maxChars,
    measure, save => { commit = save; });
  return rulesText ? { text: render(rulesText), commit } : null;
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
    const args = { toolName, filePath, sessionId, cwd, transcriptPath };

    // Each part fails on its own: an error in one leaves the other part in place. Rules come first; the directory
    // context gets the budget that the rules left.
    const rules = await rulesContextFor(args, CONTEXT_LIMIT_CHARS).catch(() => null);
    const rulesText = rules?.text ?? '';
    const directoryBudget = CONTEXT_LIMIT_CHARS - (rulesText ? rulesText.length + PART_SEPARATOR.length : 0);
    const directoryText = (await directoryContextFor(args, directoryBudget).catch(() => null)) ?? '';
    const texts = [rulesText, directoryText].filter(Boolean);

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
