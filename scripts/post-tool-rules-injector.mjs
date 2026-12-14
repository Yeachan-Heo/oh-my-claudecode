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
 * Each part is capped at PART_MAX_CHARS so that both fit into the context the platform keeps from one hook.
 */

import { isAbsolute, join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';
import { directoryContextFor } from './post-tool-directory-context-injector.mjs';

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

// Claude Code caps one hook's additionalContext at 10000 characters (over the cap it replaces the text with a file path), so
// the two parts together, with the separator, stay under it.
const PART_MAX_CHARS = 4900;
const PART_NOTICE = '\n...[truncated to fit the PostToolUse context limit]';

function capPart(text) {
  if (text.length <= PART_MAX_CHARS) return text;
  return `${text.slice(0, PART_MAX_CHARS - PART_NOTICE.length).trimEnd()}${PART_NOTICE}`;
}

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the rules file text read from disk is cleaned before it is
// injected. The header of each rule names its file and says which glob made it apply, so the paths of the rule files and
// the matching globs are identifiers: they are written exactly, and the text around them is cleaned (see
// cleanTextBlockKeeping). The module is loaded only when the switch is on; with the switch off the text is injected unchanged.
// Returns the rules text for one accessed file, or null when there is none.
async function rulesContextFor({ toolName, filePath, sessionId, cwd }) {
  if (!createRulesInjectorHook) return null;

  // createRulesInjectorHook uses cwd only for relative-path resolution.
  // Internally, processToolExecution calls findProjectRoot(filePath) to
  // determine the project boundary — so worktree isolation is maintained
  // even when cwd points to a parent repository.
  const hook = createRulesInjectorHook(cwd);
  const rulesText = hook.processToolExecution(toolName, filePath, sessionId);
  if (!rulesText) return null;

  const sanitize = await loadContextText();
  let names = [];
  if (sanitize && typeof hook.getRulesForFile === 'function') {
    try {
      names = hook.getRulesForFile(filePath).flatMap((rule) => [
        rule.relativePath,
        ...(String(rule.matchReason).startsWith('glob: ') ? [String(rule.matchReason).slice('glob: '.length)] : []),
      ]);
    } catch {
      // The names are not known: the text is cleaned as a whole.
    }
  }
  return sanitize ? sanitize.cleanTextBlockKeeping(rulesText, names) : rulesText;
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
    const args = { toolName, filePath, sessionId, cwd };

    // Each part fails on its own: an error in one leaves the other part in place.
    const parts = await Promise.all([
      rulesContextFor(args).catch(() => null),
      directoryContextFor(args).catch(() => null),
    ]);
    const texts = parts.filter(Boolean).map(capPart);

    if (texts.length > 0) {
      console.log(JSON.stringify({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: texts.join('\n\n'),
        },
      }));
    } else {
      console.log(JSON.stringify({ continue: true }));
    }
  } catch {
    // Always continue on error — context injection is additive only
    console.log(JSON.stringify({ continue: true }));
  }
}

main();
