// PreToolUse guard of the effect acceptance rules: a call that a rule of .omc/effect-accept.json covers is denied, so the
// effect is performed by effect_commit through the provider (or by the owner), never by the model's own tool call. The
// rules file itself is owner-managed: a model call that writes it or the file it links to is denied, and so is a call
// that would remove or forge the journal records it relies on.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { EFFECT_ACCEPT_RULES_FILE, findProtectedRule, isEffectRulesWrite, isGuardedToolName, loadEffectAcceptRules } from './effect-accept.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** A tool name that can rewrite a path, including ast_grep_replace and an MCP write tool. */
const MUTATING_TOOL = /(write|edit|replace|patch|delete|remove|move|rename|apply|append|create)/i;
/** A shell command that can replace, remove or redirect content. Used only together with a protected path. */
const WRITE_OR_REMOVE =
  /(\b(?:rm|rmdir|unlink|mv|move|ren|rename|del|erase|rd|truncate|set-content|out-file|new-item|clean|remove-item|tee|cp|touch|sed|perl|python|node|open|write)\b|>>?)/i;

/** The real path when it exists, following links; undefined for a missing path or a broken link. */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isWithin(parent, path) {
  const rel = relative(parent, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether `target` is an existing directory that contains `path`; a recursive tool would reach the protected file there. */
function isDirectoryAncestor(target, path) {
  const real = canonicalPath(target);
  if (real === undefined) return false;
  try {
    if (!statSync(real).isDirectory()) return false;
  } catch {
    return false;
  }
  return isWithin(real, path);
}

function resolvedTarget(path, baseDir) {
  return isAbsolute(path) ? path : resolve(baseDir, path);
}

/** The path tokens of a shell command, with a trailing slash or glob removed. */
function shellTokens(command) {
  return command
    .split(/[\s'"`;&|()<>]+/)
    .filter(Boolean)
    .map((token) => token.replace(/\/\*+$/, '').replace(/\/+$/, ''));
}

/** `git clean` with force and directories or ignored files, aimed at the whole working tree rather than a named path. */
function isDirectoryWideCleanup(command) {
  const tokens = shellTokens(command);
  if (tokens[0] !== 'git' || tokens[1] !== 'clean') return false;
  let force = false;
  let directories = false;
  let ignored = false;
  let namedPath = false;
  for (const token of tokens.slice(2)) {
    if (token.startsWith('-')) {
      if (token.includes('f') || token === '--force') force = true;
      if (token.includes('d')) directories = true;
      if (token.includes('x')) ignored = true;
    } else if (token !== '.' && token !== './') {
      namedPath = true;
    }
  }
  return force && (directories || ignored) && !namedPath;
}

/**
 * Whether a destructive command names a record or permission below the journal directory. While effect state exists (`enabled`),
 * it also names the journal directory, one of its ancestors or the state directory that holds it: removing those removes the journal.
 */
function mentionsJournal(command, effectsDir, baseDir, enabled) {
  const effects = resolve(effectsDir);
  const stateDir = dirname(effects);
  const roots = new Set([resolve(dirname(stateDir)), stateDir, effects]);
  for (const token of shellTokens(command)) {
    const target = resolve(baseDir, token);
    if ((enabled && roots.has(target)) || isWithin(effects, target)) return true;
  }
  return false;
}

/** Whether a call can rewrite a path; a dry-run preview cannot. */
function isMutating(toolName, input) {
  if (WRITE_TOOLS.has(toolName)) return true;
  if (input.dryRun === true || !MUTATING_TOOL.test(toolName)) return false;
  if (toolName.startsWith('mcp__')) {
    // An MCP name such as mcp__calendar__create is not a file write unless it names a path or asks for a dry run.
    return ['file_path', 'notebook_path', 'path', 'target', 'file'].some((field) => typeof input[field] === 'string') || typeof input.dryRun === 'boolean';
  }
  return true;
}

/** Whether the tool can rewrite JSON: ast_grep_replace is limited to its language; other file tools are not. */
function affectsJson(toolName, input) {
  return toolName !== 'ast_grep_replace' || input.language === 'json';
}

/** The paths a mutating call can rewrite, or [] for a read-only tool. No path means the tool's working-directory default. */
function mutationTargets(toolName, input, baseDir) {
  if (!isMutating(toolName, input)) return [];
  const fields = ['file_path', 'notebook_path', 'path', 'target', 'file'].filter((field) => typeof input[field] === 'string');
  if (fields.length > 0) return fields.map((field) => input[field]);
  // Only a recursive file tool (ast_grep_replace, or one that declares dryRun) defaults to the working directory.
  // TaskCreate or TodoWrite also match a mutating verb but never touch project files.
  if (toolName === 'ast_grep_replace' || typeof input.dryRun === 'boolean') return [baseDir];
  return [];
}

/** Whether an `.omc` root holds effect state: a rules file, or a journal directory. */
function hasEffectState(omcRoot) {
  return existsSync(join(omcRoot, EFFECT_ACCEPT_RULES_FILE)) || existsSync(join(omcRoot, 'state', 'effects'));
}

/**
 * The `.omc` roots a call reaches: the state root of the hook and every `.omc` directory the call names, resolved against baseDir.
 * The names are the path tokens of a shell command or the paths a file tool writes. A named path below `.omc`
 * (`.omc/state/effects/x.json`) names that `.omc` too.
 * @returns {string[]}
 */
function stateRootsOf(toolName, toolInput, omcRoot, baseDir) {
  const roots = new Set([resolve(omcRoot)]);
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const names =
    SHELL_TOOLS.has(toolName) && typeof input.command === 'string' ? shellTokens(input.command) : mutationTargets(toolName, input, baseDir);
  for (const name of names) {
    for (let path = resolve(baseDir, name); ; path = dirname(path)) {
      if (basename(path) === '.omc') roots.add(path);
      if (dirname(path) === path) break;
    }
  }
  return [...roots];
}

/**
 * The denial for a write to the effect journal, where a forged terminal record would be replayed without the provider.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} effectsDir
 * @param {string} baseDir
 * @param {boolean} enabled whether effect state exists; the directory and its ancestors are refused only then
 * @returns {string | undefined}
 */
function journalWriteReason(toolName, toolInput, effectsDir, baseDir, enabled) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    const effectsReal = canonicalPath(effectsDir) ?? effectsDir;
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      const atRoot = enabled && target === effectsReal && affectsJson(toolName, input);
      const ancestor = enabled && isDirectoryAncestor(target, effectsReal) && affectsJson(toolName, input);
      if (isWithin(effectsReal, target) || atRoot || ancestor) {
        return `[EFFECT GUARD] ${toolName} writes an effect journal record under ${effectsDir}. The journal is written only by effect_commit; a model-written receipt would be replayed without the provider.`;
      }
    }
    return undefined;
  }
  if (SHELL_TOOLS.has(toolName) && typeof input.command === 'string') {
    if (mentionsJournal(input.command, effectsDir, baseDir, enabled) && WRITE_OR_REMOVE.test(input.command)) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove an effect journal record under ${effectsDir}. Only effect_commit writes the journal.`;
    }
  }
  return undefined;
}

/**
 * The denial for a write to the real target of a symlinked rules file. The basename check covers the link; this covers
 * the file it points at, which would otherwise let a model empty the policy through the target's own name.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} rulesPath
 * @param {string} baseDir
 * @returns {string | undefined}
 */
function policyTargetReason(toolName, toolInput, rulesPath, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesReal = canonicalPath(rulesPath) ?? resolve(rulesPath);
  const targetName = basename(rulesReal).toLowerCase();
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      if (target === rulesReal || (isDirectoryAncestor(target, rulesReal) && affectsJson(toolName, input))) {
        return `[EFFECT GUARD] ${toolName} writes the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed: only the owner edits it.`;
      }
    }
    return undefined;
  }
  if (SHELL_TOOLS.has(toolName) && typeof input.command === 'string' && targetName !== EFFECT_ACCEPT_RULES_FILE) {
    if (input.command.toLowerCase().includes(targetName) && WRITE_OR_REMOVE.test(input.command)) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed.`;
    }
  }
  return undefined;
}

/**
 * The denial for a call the rules file covers, or undefined when the call may run. A guarded call while the rules file
 * cannot be read is denied: a policy that cannot be read must not be mistaken for a policy that does not exist.
 * The guard is on while effect state exists: the rules file or the journal of the state root, or of a `.omc` directory that the
 * call names (resolved against baseDir). Then it also refuses a removal of the `.omc` directory or of its state, and a whole-tree
 * cleanup. Without that state it refuses neither, so a removal of an unrelated .omc or its state passes. A name of the rules file
 * and a write to a journal are refused in every case: a first record or rules file must not be forged.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} omcRoot the .omc root, where the rules file and state live
 * @param {string} baseDir the project directory that relative write paths resolve against
 * @returns {{ reason: string } | undefined}
 */
export function evaluateEffectGuard(toolName, toolInput, omcRoot, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesPath = join(omcRoot, EFFECT_ACCEPT_RULES_FILE);
  const stateRoots = stateRootsOf(toolName, toolInput, omcRoot, baseDir);
  const enabled = stateRoots.some((root) => hasEffectState(root));
  const targetWrite = policyTargetReason(toolName, toolInput, rulesPath, baseDir);
  if (targetWrite) return { reason: targetWrite };
  // A name of the rules file is refused in every case. A removal of a .omc directory is refused only while a root it names has effect state.
  if (isEffectRulesWrite(toolName, toolInput, enabled)) {
    return {
      reason:
        `[EFFECT GUARD] ${toolName} writes ${EFFECT_ACCEPT_RULES_FILE} or its directory. The effect rules file is owner-managed: ` +
        'only the owner edits it, so the model cannot remove the guard it applies.',
    };
  }
  for (const root of stateRoots) {
    const journalWrite = journalWriteReason(toolName, toolInput, join(root, 'state', 'effects'), baseDir, hasEffectState(root));
    if (journalWrite) return { reason: journalWrite };
  }
  if (
    enabled &&
    SHELL_TOOLS.has(toolName) &&
    typeof input.command === 'string' &&
    isDirectoryWideCleanup(input.command)
  ) {
    return {
      reason:
        `[EFFECT GUARD] this ${toolName} call cleans the whole working tree, which would remove ${EFFECT_ACCEPT_RULES_FILE} ` +
        'or the effect journal. Run it with an explicit path that does not contain owner-managed effect state.',
    };
  }
  if (!isGuardedToolName(toolName)) return undefined;
  const loaded = loadEffectAcceptRules(rulesPath);
  if (loaded.error) {
    return {
      reason:
        `[EFFECT GUARD] the effect rules file is invalid: ${loaded.error}. ` +
        `The ${toolName} call was not run; the owner must fix or remove ${EFFECT_ACCEPT_RULES_FILE}.`,
    };
  }
  const rule = findProtectedRule(loaded.rules, toolName, toolInput);
  if (!rule) return undefined;
  return {
    reason:
      `[EFFECT GUARD] this ${toolName} call performs the protected effect kind "${rule.effect_kind}". ` +
      'Do not run it directly: call effect_commit with effect_kind, a unique effect_id and args, so the provider ' +
      'checks its policy and the journal records the receipt. effect_commit needs OMC_EFFECT_ACCEPT=1.',
  };
}