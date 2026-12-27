/**
 * Builtin Skills Definitions
 *
 * Loads skills from bundled SKILL.md files in the skills directory.
 * This provides a single source of truth for skill definitions.
 *
 * Skills are loaded from project_root/skills/SKILLNAME/SKILL.md
 *
 * Adapted from oh-my-opencode's builtin-skills feature.
 */

import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, dirname, basename, resolve, relative, isAbsolute, win32 } from 'path';
import { fileURLToPath } from 'url';
import type { BuiltinSkill, SkillMcpConfig, SkillMcpServerConfig } from './types.js';
import { parseFrontmatter, parseFrontmatterAliases } from '../../utils/frontmatter.js';
import { rewriteOmcCliInvocations } from '../../utils/omc-cli-rendering.js';
import { parseSkillPipelineMetadata, renderSkillPipelineGuidance } from '../../utils/skill-pipeline.js';
import { renderSkillResourcesGuidance } from '../../utils/skill-resources.js';
import { renderSkillRuntimeGuidance } from './runtime-guidance.js';
import { isSkininthegamebrosUser } from '../../utils/skininthegamebros-user.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import entitlementManifest from '../../config/builtin-skill-entitlements.json' with { type: 'json' };

function getPackageDir(): string {
  if (typeof __dirname !== 'undefined' && __dirname) {
    const currentDirName = basename(__dirname);
    const parentDirName = basename(dirname(__dirname));
    const grandparentDirName = basename(dirname(dirname(__dirname)));

    if (currentDirName === 'bridge') {
      return join(__dirname, '..');
    }

    if (
      currentDirName === 'builtin-skills'
      && parentDirName === 'features'
      && (grandparentDirName === 'src' || grandparentDirName === 'dist')
    ) {
      return join(__dirname, '..', '..', '..');
    }
  }

  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    return join(__dirname, '..', '..', '..');
  } catch {
    return process.cwd();
  }
}

const SKILLS_DIR = join(getPackageDir(), 'skills');

/**
 * Claude Code native commands that must not be shadowed by OMC skill short names.
 * Skills with these names will still load but their name will be prefixed with 'omc-'
 * to avoid overriding built-in /review, /plan, /security-review etc.
 */
const CC_NATIVE_COMMANDS = new Set([
  'review',
  'plan',
  'security-review',
  'init',
  'doctor',
  'help',
  'config',
  'clear',
  'compact',
  'memory',
]);

const SKININTHEGAMEBROS_ONLY_SKILLS = new Set<string>(
  entitlementManifest.skininthegamebrosOnlySkills.map((skill: string) => skill.trim().toLowerCase()),
);

const DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD = 0.2;

function toSafeSkillName(name: string): string {
  const normalized = name.trim();
  return CC_NATIVE_COMMANDS.has(normalized.toLowerCase())
    ? `omc-${normalized}`
    : normalized;
}

function readJsonObject(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) {
    return null;
  }

  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readDeepInterviewThresholdFromSettings(path: string): number | null {
  const settings = readJsonObject(path);
  const omc = settings?.omc;
  if (!omc || typeof omc !== 'object' || Array.isArray(omc)) {
    return null;
  }

  const deepInterview = (omc as Record<string, unknown>).deepInterview;
  if (!deepInterview || typeof deepInterview !== 'object' || Array.isArray(deepInterview)) {
    return null;
  }

  const threshold = (deepInterview as Record<string, unknown>).ambiguityThreshold;
  return typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1
    ? threshold
    : null;
}

type DeepInterviewThresholdResolution = {
  threshold: number;
  source: string;
};

function getDeepInterviewAmbiguityThresholdResolution(): DeepInterviewThresholdResolution {
  const profileSettingsPath = join(getClaudeConfigDir(), 'settings.json');
  const projectSettingsPath = join(process.cwd(), '.claude', 'settings.json');
  const profileThreshold = readDeepInterviewThresholdFromSettings(profileSettingsPath);
  const projectThreshold = readDeepInterviewThresholdFromSettings(projectSettingsPath);

  if (projectThreshold !== null) {
    return { threshold: projectThreshold, source: './.claude/settings.json' };
  }

  if (profileThreshold !== null) {
    return { threshold: profileThreshold, source: '[$CLAUDE_CONFIG_DIR|~/.claude]/settings.json' };
  }

  return { threshold: DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD, source: 'default' };
}

function formatThresholdPercent(threshold: number): string {
  return `${(threshold * 100).toFixed(2).replace(/\.?0+$/, '')}%`;
}

function pathLooksWindows(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

export function isPathInsideOrEqual(parentPath: string, candidatePath: string): boolean {
  const pathApi = pathLooksWindows(parentPath) || pathLooksWindows(candidatePath) ? win32 : { relative, isAbsolute };
  const rel = pathApi.relative(parentPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
}

function getFrontmatterString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function readBundledSkillBody(skillPath: string, metadata: Record<string, unknown>, fallbackBody: string): string {
  const bodyPath = getFrontmatterString(metadata, 'omc-full-body');
  if (!bodyPath) {
    return fallbackBody;
  }

  const skillDir = dirname(skillPath);
  const resolvedBodyPath = resolve(skillDir, bodyPath);
  const packageRoot = resolve(getPackageDir());

  if (!isPathInsideOrEqual(packageRoot, resolvedBodyPath)) {
    return fallbackBody;
  }

  try {
    const fullContent = readFileSync(resolvedBodyPath, 'utf-8');
    const { body } = parseFrontmatter(fullContent);
    return body;
  } catch {
    return fallbackBody;
  }
}

function applyDeepInterviewRuntimeSettings(template: string): string {
  const { threshold, source } = getDeepInterviewAmbiguityThresholdResolution();
  const percent = formatThresholdPercent(threshold);

  const withResolvedPlaceholders = template
    .replaceAll('<resolvedThreshold>', `${threshold}`)
    .replaceAll('<resolvedThresholdPercent>', percent)
    .replaceAll('<resolvedThresholdSource>', source);

  const withRuntimeSettings = withResolvedPlaceholders.includes('3.5. **Load runtime settings**:')
    || withResolvedPlaceholders.includes('## Phase 0: Resolve Ambiguity Threshold')
    ? withResolvedPlaceholders
    : withResolvedPlaceholders.replace(
      '4. **Initialize state** via `state_write(mode="deep-interview")`:',
      [
        `3.5. **Load runtime settings** from \`~/.claude/settings.json\` and \`./.claude/settings.json\` before state init (project overrides profile). For this run, use \`ambiguityThreshold = ${threshold}\`.`,
        '4. **Initialize state** via `state_write(mode="deep-interview")`:',
      ].join('\n'),
    );

  return withRuntimeSettings
    .replace('"threshold": 0.2,', `"threshold": ${threshold},`)
    .replace(
      'We\'ll proceed to execution once ambiguity drops below 20%.',
      `We'll proceed to execution once ambiguity drops below ${percent}.`,
    )
    // Fix #2545: replace remaining hardcoded 20%/0.2 references that conflict with runtime threshold injection
    .replace('(default: 20%)', `(default: ${percent})`)
    .replace('(default 0.2)', `(default ${threshold})`)
    .replace('"ambiguityThreshold": 0.2,', `"ambiguityThreshold": ${threshold},`)
    .replace('Gate: ≤20% ambiguity', `Gate: ≤${percent} ambiguity`)
    .replace('(threshold: 20%).', `(threshold: ${percent}).`)
    .replace('ambiguity ≤ 20%', `ambiguity ≤ ${percent}`);
}

function normalizeSkillNameForRuntimeRendering(skillName: string): string {
  return skillName.trim().toLowerCase().replace(/^oh-my-claudecode:/, '').replace(/^omc:/, '');
}

export function renderBundledSkillBody(skillName: string, body: string): string {
  const normalizedSkillName = normalizeSkillNameForRuntimeRendering(skillName);
  const rewrittenBody = rewriteOmcCliInvocations(body.trim());
  return normalizedSkillName === 'deep-interview' || normalizedSkillName === 'deep-dive'
    ? applyDeepInterviewRuntimeSettings(rewrittenBody)
    : rewrittenBody;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every((item) => typeof item === 'string');
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** One server of `mcp-servers`, or undefined when its fields do not fit its type. */
function normalizeSkillMcpServer(value: unknown): SkillMcpServerConfig | undefined {
  if (!isPlainObject(value)) return undefined;
  const type = value.type ?? 'stdio';
  if (type === 'stdio') {
    const { command, args, env } = value;
    if (typeof command !== 'string' || command.trim() === '') return undefined;
    if (args !== undefined && (!Array.isArray(args) || !args.every((item) => typeof item === 'string'))) return undefined;
    if (env !== undefined && !isStringRecord(env)) return undefined;
    return {
      type: 'stdio',
      command,
      ...(args === undefined ? {} : { args: args as string[] }),
      ...(isStringRecord(env) ? { env } : {}),
    };
  }
  if (type === 'http' || type === 'sse') {
    const { url, headers } = value;
    if (typeof url !== 'string' || !isHttpUrl(url)) return undefined;
    if (headers !== undefined && !isStringRecord(headers)) return undefined;
    const kind = type === 'sse' ? 'sse' : 'http';
    return { type: kind, url, ...(isStringRecord(headers) ? { headers } : {}) };
  }
  return undefined;
}

/**
 * Reads the `mcp-servers` frontmatter value: one line of JSON, server name to server. A broken value or server is
 * dropped with a warning that names the skill and never the value, so the skill still loads without it.
 */
export function parseSkillMcpServers(skillName: string, raw: string | undefined): SkillMcpConfig | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn(`skill ${skillName}: mcp-servers is not valid JSON; its MCP servers are ignored`);
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    console.warn(`skill ${skillName}: mcp-servers is not a JSON object; its MCP servers are ignored`);
    return undefined;
  }
  const config: SkillMcpConfig = {};
  for (const [serverName, value] of Object.entries(parsed)) {
    const server = normalizeSkillMcpServer(value);
    if (server) config[serverName] = server;
    else console.warn(`skill ${skillName}: MCP server ${serverName} is not valid and is ignored`);
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

/**
 * Load a single skill from a SKILL.md file
 */
export function loadSkillFromFile(skillPath: string, skillName: string): BuiltinSkill[] {
  try {
    const content = readFileSync(skillPath, 'utf-8');
    const { metadata, body } = parseFrontmatter(content);
    const resolvedName = metadata.name || skillName;
    const safePrimaryName = toSafeSkillName(resolvedName);
    const pipeline = parseSkillPipelineMetadata(metadata);
    const mcpConfig = parseSkillMcpServers(safePrimaryName, metadata['mcp-servers']);
    const fullBody = readBundledSkillBody(skillPath, metadata, body);
    const renderedBody = renderBundledSkillBody(safePrimaryName, fullBody);
    const template = [
      renderedBody,
      renderSkillRuntimeGuidance(safePrimaryName),
      renderSkillPipelineGuidance(safePrimaryName, pipeline),
      renderSkillResourcesGuidance(skillPath),
    ].filter((section) => section.trim().length > 0).join('\n\n');

    const safeAliases = Array.from(
      new Set(
        parseFrontmatterAliases(metadata.aliases)
          .map((alias: string) => toSafeSkillName(alias))
          .filter((alias: string) => alias.length > 0 && alias.toLowerCase() !== safePrimaryName.toLowerCase())
      )
    );

    const allNames = [safePrimaryName, ...safeAliases];
    const skillEntries: BuiltinSkill[] = [];
    const seen = new Set<string>();

    for (const name of allNames) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      skillEntries.push({
        name,
        aliases: name === safePrimaryName ? safeAliases : undefined,
        aliasOf: name === safePrimaryName ? undefined : safePrimaryName,
        deprecatedAlias: name === safePrimaryName ? undefined : true,
        deprecationMessage: name === safePrimaryName
          ? undefined
          : `Skill alias "${name}" is deprecated. Use "${safePrimaryName}" instead.`,
        description: metadata.description || '',
        template,
        // Optional fields from frontmatter
        model: metadata.model,
        agent: metadata.agent,
        argumentHint: metadata['argument-hint'],
        pipeline: name === safePrimaryName ? pipeline : undefined,
        mcpConfig,
      });
    }

    return skillEntries;
  } catch {
    return [];
  }
}

/**
 * Load all skills from the skills/ directory
 */
function loadSkillsFromDirectory(): BuiltinSkill[] {
  if (!existsSync(SKILLS_DIR)) {
    cachedSkillPaths = new Map();
    return [];
  }

  const skills: BuiltinSkill[] = [];
  const seenNames = new Set<string>();
  const skillPaths = new Map<string, string>();

  try {
    const entries = readdirSync(SKILLS_DIR, { withFileTypes: true })
      .sort((a, b) => {
        // Public canonical skill-making surface must claim its deprecated
        // learner alias before the legacy compatibility skill is encountered.
        if (a.name === 'skillify') return -1;
        if (b.name === 'skillify') return 1;
        return a.name.localeCompare(b.name);
      });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKININTHEGAMEBROS_ONLY_SKILLS.has(entry.name.toLowerCase()) && !isSkininthegamebrosUser()) {
        continue;
      }

      const skillPath = join(SKILLS_DIR, entry.name, 'SKILL.md');
      if (existsSync(skillPath)) {
        const skillEntries = loadSkillFromFile(skillPath, entry.name);
        for (const skill of skillEntries) {
          const key = skill.name.toLowerCase();
          if (seenNames.has(key)) continue;
          seenNames.add(key);
          skillPaths.set(key, skillPath);
          skills.push(skill);
        }
      }
    }
  } catch {
    // Return empty array if directory read fails
    cachedSkillPaths = new Map();
    return [];
  }

  cachedSkillPaths = skillPaths;
  return skills;
}

// Cache loaded skills to avoid repeated file reads
let cachedSkills: BuiltinSkill[] | null = null;
let cachedSkillsKey: string | null = null;
let cachedSkillPaths: Map<string, string> | null = null;

function getBuiltinSkillsCacheKey(): string {
  return JSON.stringify({
    deepInterviewAmbiguityThreshold: getDeepInterviewAmbiguityThresholdResolution(),
  });
}

/**
 * Get all builtin skills
 *
 * Skills are loaded from bundled SKILL.md files in the skills/ directory.
 * Results are cached after first load.
 */
export function createBuiltinSkills(): BuiltinSkill[] {
  const cacheKey = getBuiltinSkillsCacheKey();
  if (cachedSkills === null || cachedSkillsKey !== cacheKey) {
    cachedSkills = loadSkillsFromDirectory();
    cachedSkillsKey = cacheKey;
  }
  return cachedSkills;
}

/**
 * Get a skill by name
 */
export function getBuiltinSkill(name: string): BuiltinSkill | undefined {
  const skills = createBuiltinSkills();
  return skills.find(s => s.name.toLowerCase() === name.toLowerCase());
}

/** Resolve a builtin skill name, including its frontmatter aliases, to its source file. */
export function getBuiltinSkillPath(name: string): string | undefined {
  createBuiltinSkills();
  return cachedSkillPaths?.get(name.toLowerCase());
}

export interface ListBuiltinSkillNamesOptions {
  includeAliases?: boolean;
}

/**
 * List all builtin skill names
 */
export function listBuiltinSkillNames(options?: ListBuiltinSkillNamesOptions): string[] {
  const { includeAliases = false } = options ?? {};
  const skills = createBuiltinSkills();
  if (includeAliases) {
    return skills.map((s) => s.name);
  }
  return skills.filter((s) => !s.aliasOf).map((s) => s.name);
}

/**
 * Clear the skills cache (useful for testing)
 */
export function clearSkillsCache(): void {
  cachedSkills = null;
  cachedSkillsKey = null;
  cachedSkillPaths = null;
}

/**
 * Get the skills directory path (useful for debugging)
 */
export function getSkillsDir(): string {
  return SKILLS_DIR;
}
