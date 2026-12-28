/* global process */
/**
 * Per-agent model resolution for the registered PreToolUse hook.
 *
 * Reads `agents.<name>.model` from the OMC user/project config (the same
 * JSONC files src/config/loader.ts loads) so native Task/Agent subagent
 * calls honor the user's per-agent model override instead of falling back
 * to the static `agents/*.md` frontmatter (issue #3242).
 *
 * Inlined (no dist/ import) so the hook stays build-independent, mirroring
 * the rest of scripts/pre-tool-enforcer.mjs.
 */

import { existsSync, readFileSync } from 'node:fs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Mirrors src/utils/paths.ts:getConfigDir
function getConfigDir() {
  if (process.platform === 'win32') {
    return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  }
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

// Mirrors src/config/loader.ts:getConfigPaths
function getConfigPaths(cwd) {
  return {
    user: join(getConfigDir(), 'claude-omc', 'config.jsonc'),
    project: join(cwd || process.cwd(), '.claude', 'omc.jsonc'),
  };
}

// Mirrors src/utils/jsonc.ts:stripJsoncComments
function stripComments(content) {
  let result = '';
  let i = 0;
  while (i < content.length) {
    if (content[i] === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (content[i] === '/' && content[i + 1] === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i++;
      if (i >= content.length) throw new SyntaxError('Unterminated JSONC block comment');
      i += 2;
      result += ' ';
      continue;
    }
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === '\\') {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }
    result += content[i];
    i++;
  }
  return result;
}

function loadJsoncFile(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(stripJsoncComments(readFileSync(path, 'utf-8')));
  } catch {
    return null;
  }
}

// Mirrors src/agents/definitions.ts:AGENT_CONFIG_KEY_MAP
const AGENT_CONFIG_KEY_MAP = {
  explore: 'explore',
  analyst: 'analyst',
  planner: 'planner',
  architect: 'architect',
  debugger: 'debugger',
  executor: 'executor',
  verifier: 'verifier',
  'security-reviewer': 'securityReviewer',
  'code-reviewer': 'codeReviewer',
  'test-engineer': 'testEngineer',
  designer: 'designer',
  writer: 'writer',
  'qa-tester': 'qaTester',
  scientist: 'scientist',
  tracer: 'tracer',
  'git-master': 'gitMaster',
  'code-simplifier': 'codeSimplifier',
  critic: 'critic',
  'document-specialist': 'documentSpecialist',
};

// Mirrors src/features/delegation-routing/types.ts:DEPRECATED_ROLE_ALIASES
const DEPRECATED_ROLE_ALIASES = {
  researcher: 'document-specialist',
  'tdd-guide': 'test-engineer',
  'api-reviewer': 'code-reviewer',
  'performance-reviewer': 'code-reviewer',
  'dependency-expert': 'document-specialist',
  'quality-strategist': 'code-reviewer',
  vision: 'document-specialist',
  'quality-reviewer': 'code-reviewer',
  'deep-executor': 'executor',
  'build-fixer': 'debugger',
  'harsh-critic': 'critic',
  reviewer: 'code-reviewer',
};

// Mirrors src/config/model-profiles.ts:selectModelProfileName. OMC_MODEL_PROFILE wins;
// otherwise activeModelProfile from the project file, then from the user file.
function selectModelProfileName(user, project, envName) {
  const fromEnv = typeof envName === 'string' ? envName.trim() : '';
  if (fromEnv) return fromEnv;
  const fromFile = typeof project?.activeModelProfile === 'string'
    ? project.activeModelProfile
    : typeof user?.activeModelProfile === 'string' ? user.activeModelProfile : '';
  return fromFile.trim() || undefined;
}

/**
 * Resolve the configured per-agent model for a subagent_type from config.jsonc.
 * Returns the raw configured model string (e.g. "sonnet", "claude-opus-4-6"),
 * or null when no per-agent override is configured. Same order as loadConfig():
 * the active profile (project over user) sits above the base agents (project
 * over user). An unknown profile name leaves the base agents in charge.
 */
export function resolveConfiguredAgentModel(subagentType, cwd) {
  const raw = (typeof subagentType === 'string' ? subagentType : '').replace(/^oh-my-claudecode:/, '');
  if (!raw || !/^[a-zA-Z0-9_-]+$/.test(raw)) return null;
  const canonical = DEPRECATED_ROLE_ALIASES[raw] ?? raw;
  const key = AGENT_CONFIG_KEY_MAP[canonical];
  if (!key) return null;

  const paths = getConfigPaths(cwd);
  const user = loadJsoncFile(paths.user);
  const project = loadJsoncFile(paths.project);
  const profileName = selectModelProfileName(user, project, process.env.OMC_MODEL_PROFILE);
  const profileAgents = (config) => (profileName ? config?.modelProfiles?.[profileName]?.agents : undefined);
  for (const agents of [profileAgents(project), profileAgents(user), project?.agents, user?.agents]) {
    const model = agents?.[key]?.model;
    if (typeof model === 'string' && model.trim()) return model.trim();
  }
  return null;
}

const MODEL_ALIAS_GROUPS = ['haiku', 'sonnet', 'opus', 'fable'];
const MODEL_ALIAS_TARGETS = [...MODEL_ALIAS_GROUPS, 'inherit'];

/**
 * Resolve routing.modelAliases for one model group. The first source that is set wins:
 * OMC_MODEL_ALIAS_<GROUP>, then the project file, then the user file. Returns the lowercased
 * target (a tier alias or `inherit`), or null when no source is set or the value is unknown.
 */
export function resolveConfiguredModelAlias(group, cwd) {
  if (!MODEL_ALIAS_GROUPS.includes(group)) return null;
  const paths = getConfigPaths(cwd);
  const user = loadJsoncFile(paths.user);
  const project = loadJsoncFile(paths.project);
  const value = [
    process.env[`OMC_MODEL_ALIAS_${group.toUpperCase()}`],
    project?.routing?.modelAliases?.[group],
    user?.routing?.modelAliases?.[group],
  ].find((source) => typeof source === 'string' && source.trim());
  if (value === undefined) return null;
  const target = value.trim().toLowerCase();
  return MODEL_ALIAS_TARGETS.includes(target) ? target : null;
}

// Keep BOM and trailing-comma support aligned with src/utils/jsonc.ts.
export function stripJsoncComments(content) {
  return stripTrailingCommas(stripComments(stripLeadingUtf8Bom(content)));
}


function stripTrailingCommas(content) {
  let result = '';
  let i = 0;

  while (i < content.length) {
    // Copy string literals verbatim so their contents are never altered.
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === '\\') {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }

    // Drop a comma followed only by whitespace before a closing brace/bracket.
    if (content[i] === ',') {
      let j = i + 1;
      while (j < content.length && /\s/.test(content[j])) {
        j++;
      }
      if (content[j] === '}' || content[j] === ']') {
        i++; // skip the comma; whitespace is preserved by the next iteration
        continue;
      }
    }

    result += content[i];
    i++;
  }

  return result;
}
