#!/usr/bin/env node
/* global process, URL, console, Buffer */

/**
 * PreToolUse Hook: OMC Reminder Enforcer (Node.js)
 * Injects contextual reminders before every tool execution
 * Cross-platform: Windows, macOS, Linux
 */

import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, statSync, unlinkSync } from 'fs';
import { createHash } from 'crypto';
import { delimiter, dirname, join, resolve, basename, relative, isAbsolute, parse, sep } from 'path';
import { homedir } from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'module';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { offRecordMarkedSync, offRecordSwitchOn } from './lib/off-record-gate.mjs';
import { memorySwitch } from './lib/memory-switch.cjs';
import { dispatchNotificationAndHandOver } from './lib/notify-background.mjs';
import { isLoopbackJevEndpoint } from './lib/jev-endpoint.mjs';
import { privatePathEntries, privatePathMask } from './lib/jev-private-paths.mjs';
import { downscaledReadInput, downscaledSourceStateName, isDownscaleCandidate, rememberDownscaledSource } from './lib/png-resize.mjs';
import { walkKernelPath, WRITE_PATH_FIELDS as PLAN_WRITE_PATH_FIELDS, WRITE_TOOLS as PLAN_WRITE_TOOLS } from './lib/kernel-path.mjs';
import { CONFLICT_WRITE_TOOL, OFFLOAD_WRITE_TOOL, offloadTargetsOf, offloadWriteRoot, PATCH_UNDO_TOOL, PATCH_WRITE_TOOL, patchTargetsOf, patchWriterRoot } from './lib/patch-targets.mjs';
import { carefulLabel, freezeVerdict, guardOmcRoot, readGuardState } from './lib/session-guard.mjs';
import { renewCacheOccupancy } from './lib/cache-occupancy.mjs';
import { planDirectories } from './lib/plan-reminder.mjs';
import { choiceOf, scoreOf } from './lib/jev-answers.mjs';
import { stripLeadingUtf8Bom } from './lib/utf8-bom.mjs';
import { parseFrontmatter } from './lib/project-registers.mjs';
import { encodeProjectPath } from './lib/encode-project-path.mjs';
import { evaluateForceAgentDelegation } from './lib/force-agent-delegation-preflight.mjs';
import { evaluateReadBudget, evaluateReadHistoryContext, skeletonMayShow } from './lib/read-budget-preflight.mjs';
import { readDedupDenial } from './lib/read-dedup.mjs';
import { fileObservationRows, HISTORY_CONTEXT_BYTES, timelineText } from './lib/read-gate-history.mjs';
import { writeReadSkeleton } from './lib/code-skeleton.mjs';
import { findWorkspaceRoot, projectRootOf, resolveOmcStateRoot, resolveSessionStatePathsForHook, resolveTddRulesRoot } from './lib/state-root.mjs';
import { readStdin } from './lib/stdin.mjs';
import { isBackgroundCall } from './lib/background-call.mjs';
import { loadSecretLiterals } from './lib/secret-literals.mjs';
import { MASKED_WRITE_TOOLS, maskedLineWriteRefusal } from './lib/tool-output-redact.mjs';
import { appendRegularFile } from './lib/regular-file.mjs';
import { atomicWriteFileSync } from './lib/atomic-write.mjs';
import { checkApprovedSpec } from './lib/spec-approval.mjs';
import { resolveConfiguredAgentModel, resolveConfiguredModelAlias, stripJsoncComments } from './lib/agent-model-config.mjs';
import { isModelOverlayEnabled, rememberAgentCallModel, sessionDirFor } from './lib/model-overlay.mjs';
import { BOUNDED_GIT_TIMEOUT_MS } from './lib/bounded-git-timeout.mjs';
import { isSkillVisibleToUser } from './lib/skill-entitlements.mjs';
import { bundledSkillKey, resolveSkillStatesFailOpen, skillStateDenialReason, skillStateOf, skillStatesEnabled } from './lib/skill-states.mjs';
import { matchesOmcCliSubcommand } from './lib/omc-cli-match.mjs';
import { isJevAppliedLogEnabled, isJevShadowOptedIn, jevModeFor, recordJevApplied, recordJevShadow, setJevHookContext, setJevSessionId } from './lib/jev-shadow.mjs';
import { pointerSecretPath } from './lib/jev-pointer-secret-path.mjs';
import { agentLimit, agentPoolActive, poolDir, poolEnabled, readPoolState, refusalText, reserveAgent, writePoolRow } from './lib/jev-pool.mjs';
import { formatSpendReason, invalidCeilingsOf, measureSpend, spendMode, spendPolicy, spendReason } from './lib/spend-admission.mjs';
import { isNonClaudeModelName, isProviderSpecificModelId, isTransparentLoopbackProxyUrl, isTruthyProviderFlag, TIER_ALIASES } from './lib/provider-env-helpers.mjs';
import { isJevLogContextEnabled, isJevRowTelemetryEnabled, JEV_ROW_NO_ANSWER, jevLogContextOf, resolveExcerptChars, resolveJevLogMaxBytes, rotateJevLog } from './jev-resolve.mjs';
import { denialMarker, denialStateFileName, isDenialSwitchOn, registerDenial } from './lib/jev-denial-counter.mjs';
import { JEV_POINTS } from './lib/jev-points.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';
import { agentPointerBlock } from './lib/code-pointers.mjs';
import { recordTurnTool } from './lib/plan-turn-guard.mjs';
import { canonicalTeamRole, DEFAULT_ROLE_BASH_GUARD_ROLES, evaluateRoleToolCall, parseRoleBashRoles, roleBashAllowedSummary, roleBashGuardMode, roleBashGuardRoles, roleGuardsTool } from './lib/role-bash-guard.mjs';
import { bashInterceptRules, denyBashCommand, interceptCoveredCommands, rewriteBashCommand } from './lib/bash-intercept.mjs';
import { openContentRules, preToolContentDecision } from './lib/content-rules.mjs';
import { injectionScanEnabled, injectionVerdict } from './lib/injection-scan.mjs';
import { securityPatternDenial, securityPatternsBlocking } from './lib/security-patterns.mjs';
import { historyPathOf } from './lib/transcript-reader.mjs';
import { generatedFileMarker } from './lib/generated-file-guard.mjs';
import { anyPathJudge, bashWriteTargets, subLists } from './lib/bash-write-targets.mjs';
import { ansiValue, tokenizeBash } from './lib/shell-parse.mjs';
import { isAskContractOn, readDeepInterviewState, validateAsk } from './lib/ask-contract.mjs';
import { writeDeckEntry } from './lib/deck-events.mjs';
import { hookIntegrityMode, integrityStateDir } from './lib/hook-integrity.mjs';
import { SANDBOX_TOOL_PATTERN, sandboxImportDenial, sandboxRuns } from './lib/sandbox-guard.mjs';
import { sandboxHint } from './lib/tool-hints.mjs';
import { rewriteBashCommand as rtkRewriteBashCommand } from './lib/rtk-rewrite.mjs';
import { isToolGroupEnabled } from './lib/tool-groups.mjs';
import { evaluateSecretSubagentCall, isCodexPreToolUse, loadSecretCommandRules, secretDenyOutput, secretSandboxDeny, withSecretCommand } from './lib/secret-hook.mjs';
import { hasPlanId, ultragoalPlanDir, ultragoalPlanTerminal } from './lib/ultragoal-plan.mjs';
import { evaluateEffectGuard } from './lib/effect-guard.mjs';
import { skillCuratorLockDeny } from './lib/skill-curator-lock.mjs';
import { editFileTargets, isEditFileTool } from './lib/edit-file-targets.mjs';
import { isBroadDirectory } from './lib/broad-directory.mjs';
import { checkedOutBranch, claimFile, fileClaimWarning, fileLocksOn, markFileClaimWarned } from './lib/file-edit-claims.mjs';
import { absoluteClaimTargets, absoluteWriteTargets, bashWriteRels, isGuardedSource, isGuardedWrite, isTddSkill, isTddWriteCall, isTestCommand, readTddRules, readTddState, recordTddFields, tddProjectRoot, tddStateTarget, tddWriteTargets, TDD_STATE_FILE, TDD_STATE_NAME, tddGuardMode, tddModelOn, tddStateOn, tddWriteRefusal, REMOVAL_TARGET } from './lib/tdd-guard.mjs';
import { nativeMemoryWriteDecision } from './memory-write-guard.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

function hasExtendedContextSuffix(modelId) {
  return /\[\d+[mk]\]$/i.test(modelId);
}
function isSubagentSafeModelId(modelId) {
  return isProviderSpecificModelId(modelId) && !hasExtendedContextSuffix(modelId);
}
// Mirrors src/config/models.ts isAltProviderModelId.
// Some providers publish models whose full id carries a context suffix (for example
// `acme-large[1m]`): there the suffix is part of the model name, not a context-window flag as
// with Anthropic. The gate must not reject such ids when the process talks to a non-Claude
// provider (other than Bedrock and Vertex). Opt-in: only ids that start with a prefix listed in
// OMC_PROVIDER_MODEL_PREFIXES (comma-separated, case-insensitive) qualify; without the variable
// the gate behaves as before.
function isAltProviderModelId(modelId) {
  const prefixes = (process.env.OMC_PROVIDER_MODEL_PREFIXES || '')
    .split(',').map((p) => p.trim()).filter(Boolean);
  return prefixes.some((prefix) => new RegExp(
    `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[A-Za-z0-9][A-Za-z0-9._-]*(\\[\\d+[mk]\\])?$`, 'i',
  ).test(modelId))
    && isNonClaudeProviderEnv() && !isBedrockProviderEnv() && !isVertexProviderEnv();
}
function isBedrockProviderEnv() {
  if (isTruthyProviderFlag(process.env.CLAUDE_CODE_USE_BEDROCK)) return true;
  const modelId = process.env.CLAUDE_MODEL || process.env.ANTHROPIC_MODEL || '';
  if (/^((us|eu|ap|apac|global)\.anthropic\.|anthropic\.claude)/i.test(modelId)) return true;
  if (
    /^arn:aws(-[^:]+)?:bedrock:/i.test(modelId)
    && /:(inference-profile|application-inference-profile)\//i.test(modelId)
    && modelId.toLowerCase().includes('claude')
  ) {
    return true;
  }
  return false;
}
function isVertexProviderEnv() {
  if (isTruthyProviderFlag(process.env.CLAUDE_CODE_USE_VERTEX)) return true;
  const modelId = process.env.CLAUDE_MODEL || process.env.ANTHROPIC_MODEL || '';
  return !!modelId && modelId.toLowerCase().startsWith('vertex_ai/');
}
function getActiveModelIds() {
  return [process.env.CLAUDE_MODEL || '', process.env.ANTHROPIC_MODEL || ''].filter(Boolean);
}
function isNormalClaudeModelId(modelId) {
  const lower = (modelId || '').toLowerCase();
  return Boolean(lower) && lower.includes('claude') && !isProviderSpecificModelId(modelId);
}
function hasNormalClaudeActiveModel() {
  return getActiveModelIds().some(isNormalClaudeModelId);
}
function isConfigForceInheritProxyEnv() {
  if (process.env.OMC_ROUTING_FORCE_INHERIT === 'false') return false;
  return routingForceInheritInConfigFiles() && !hasNormalClaudeActiveModel();
}
// A base URL is Anthropic's when its host is anthropic.com or ends in .anthropic.com: the host
// is parsed (scheme optional, port and credentials ignored) and compared without case, never
// matched as a substring of the URL. A URL that does not parse is not Anthropic's.
function isAnthropicBaseUrl(baseUrl) {
  const text = String(baseUrl).trim();
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname.toLowerCase().replace(/\.$/, '');
    return host === 'anthropic.com' || host.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}
// forNamedGate: provider detection as in src/config/models.ts, which only the named-model gate
// asks for (the proxy mapping check and the forceInherit gate keep the plain rules). The model
// values it reads are the session model (CLAUDE_MODEL, then ANTHROPIC_MODEL) and, when neither
// is set, the native default of each tier; all of them go through isNonClaudeModelName.
// OMC_MODEL_* is not read here: Claude Code does not read it.
function isNonClaudeProviderEnv(forNamedGate = false) {
  if (isBedrockProviderEnv() || isVertexProviderEnv()) return true;
  if (forNamedGate) {
    if (providerDetectionModelIds().some(isNonClaudeModelName)) return true;
  } else {
    const modelId = process.env.CLAUDE_MODEL || process.env.ANTHROPIC_MODEL || '';
    if (modelId && !modelId.toLowerCase().includes('claude')) return true;
  }
  if (isCustomBaseUrlEnv()) return true;
  return isConfigForceInheritProxyEnv();
}
// A custom ANTHROPIC_BASE_URL: not Anthropic's, not the account pool gateway and not a transparent loopback proxy.
function isCustomBaseUrlEnv() {
  const baseUrl = process.env.ANTHROPIC_BASE_URL || '';
  return Boolean(baseUrl) && !isAnthropicBaseUrl(baseUrl) && !isAccountPoolGateway(baseUrl) && !isTransparentLoopbackProxyUrl(baseUrl);
}
// The session model (normalizedSessionModelId: CLAUDE_MODEL, then ANTHROPIC_MODEL) names a model that is not Claude's, e.g. a gateway
// model ID. A Bedrock or Vertex session (flag or provider-specific model ID) keeps the group alias: it is not counted here.
function isNonClaudeSessionModelEnv() {
  const model = normalizedSessionModelId();
  return model !== '' && isNonClaudeModelName(model) && !isCloudProviderEnv(true);
}
// The loopback gateway of the account pool counts as Anthropic: OMC_ACCOUNT_POOL=anthropic, the port of OMC_ALLOW_LOOPBACK_PROXY_PORT and
// http://127.0.0.1:<that port> (the same rule as isAccountPoolGateway in scripts/provider/lib/env.cjs).
function isAccountPoolGateway(baseUrl) {
  if (process.env.OMC_ACCOUNT_POOL !== 'anthropic') return false;
  const raw = process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT || '';
  if (!/^\d+$/.test(raw)) return false;
  const port = Number(raw);
  if (!(port >= 1 && port <= 65535)) return false;
  try {
    const url = new URL(String(baseUrl).trim());
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && (url.port || '80') === String(port);
  } catch {
    return false;
  }
}
// The model values that identify the provider: the first non-blank of CLAUDE_MODEL and
// ANTHROPIC_MODEL; with neither, the first non-blank native default of each tier
// (CLAUDE_CODE_BEDROCK_<TIER>_MODEL, then ANTHROPIC_DEFAULT_<TIER>_MODEL).
// The session model as the provider checks of the Jev gates read it: the first non-blank of
// CLAUDE_MODEL and ANTHROPIC_MODEL, trimmed ('' when neither is set).
function normalizedSessionModelId() {
  return [process.env.CLAUDE_MODEL, process.env.ANTHROPIC_MODEL].map((v) => (v || '').trim()).find(Boolean) || '';
}
function providerDetectionModelIds() {
  const session = normalizedSessionModelId();
  if (session) return [session];
  return Object.values(TIER_TO_DEFAULT_ENV_KEYS_FOR_APPLIED_LOG)
    .map((keys) => keys.map((key) => (process.env[key] || '').trim()).find(Boolean))
    .filter(Boolean);
}
// Bedrock or Vertex, from a flag or, for the named-model gate, also from a model value that
// identifies the provider (providerDetectionModelIds), normalized like isNonClaudeModelName.
function isCloudProviderEnv(forNamedGate = false) {
  if (isBedrockProviderEnv() || isVertexProviderEnv()) return true;
  return forNamedGate
    && providerDetectionModelIds().some((value) => isProviderSpecificModelId(value.replace(/\[\d+[mk]\]$/i, '')));
}
function acceptsProxyAnthropicDefaultTierValue(key, value, forNamedGate = false) {
  return key.startsWith('ANTHROPIC_DEFAULT_')
    && Boolean(value)
    && isNonClaudeProviderEnv(forNamedGate)
    && !isCloudProviderEnv(forNamedGate);
}
function isTierAlias(modelId) {
  return TIER_ALIASES.has((modelId || '').toLowerCase());
}
// Resolution chain for tier alias → subagent-safe model ID.
// Order mirrors src/config/models.ts:TIER_ENV_KEYS with OMC_SUBAGENT_MODEL as top-priority override.
// OMC_SUBAGENT_MODEL at position 0 wins for ALL tiers — tier-specific vars are only
// reached when it is unset or fails isSubagentSafeModelId validation.
// OMC_MODEL_* is intentionally excluded: those are OMC-internal vars that the OMC bridge
// reads for its own routing, but CC itself does not read them when resolving tier aliases
// (sonnet/haiku/opus). Allowing OMC_MODEL_* as proof would let the hook pass while CC
// still fails to route the alias, reintroducing the downstream deadlock this gate prevents.
const TIER_TO_DEFAULT_ENV_KEYS = {
  haiku:  ['OMC_SUBAGENT_MODEL', 'CLAUDE_CODE_BEDROCK_HAIKU_MODEL',  'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
  sonnet: ['OMC_SUBAGENT_MODEL', 'CLAUDE_CODE_BEDROCK_SONNET_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
  opus:   ['OMC_SUBAGENT_MODEL', 'CLAUDE_CODE_BEDROCK_OPUS_MODEL',   'ANTHROPIC_DEFAULT_OPUS_MODEL'],
  fable:  ['OMC_SUBAGENT_MODEL', 'CLAUDE_CODE_BEDROCK_FABLE_MODEL',  'ANTHROPIC_DEFAULT_FABLE_MODEL'],
};
// Tier-to-env-keys for applied-log comparisons: exclude OMC-internal keys like OMC_SUBAGENT_MODEL
// because they don't reflect what CC itself would use when resolving the tier alias. Using OMC-internal
// keys skews the applied-log to show model changes when the actual executed model is unchanged.
const TIER_TO_DEFAULT_ENV_KEYS_FOR_APPLIED_LOG = {
  haiku:  ['CLAUDE_CODE_BEDROCK_HAIKU_MODEL',  'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
  sonnet: ['CLAUDE_CODE_BEDROCK_SONNET_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
  opus:   ['CLAUDE_CODE_BEDROCK_OPUS_MODEL',   'ANTHROPIC_DEFAULT_OPUS_MODEL'],
  fable:  ['CLAUDE_CODE_BEDROCK_FABLE_MODEL',  'ANTHROPIC_DEFAULT_FABLE_MODEL'],
};
// Built-in tier-to-model defaults, matching src/config/models.ts BUILTIN_TIER_MODEL_DEFAULTS
const BUILTIN_TIER_MODEL_DEFAULTS = {
  haiku:  'claude-haiku-4-5',
  sonnet: 'claude-sonnet-5',
  opus:   'claude-opus-4-8',
  fable:  'claude-fable-5',
};
// The cloud family of a provider-specific model ID: 'vertex' for vertex_ai/..., 'bedrock' for the
// other provider-specific IDs (region profiles, bare anthropic.claude, ARNs), null for anything else.
function cloudFamilyOfModelId(modelId) {
  const name = String(modelId).trim();
  if (name.toLowerCase().startsWith('vertex_ai/')) return 'vertex';
  return isProviderSpecificModelId(name) ? 'bedrock' : null;
}
// A native mapping of the other cloud than the one the session runs on (named by a flag or by the
// session model) is not a mapping the provider can serve; with no cloud named, any family passes.
function isMappingOfOtherCloud(modelId) {
  const family = cloudFamilyOfModelId(modelId);
  if (!family) return false;
  // The flags and the session model, read normalized (trimmed, first non-blank, without a context
  // suffix) as well as raw, so a padded or suffixed session ID names its cloud too.
  const session = cloudFamilyOfModelId(normalizedSessionModelId().replace(/\[\d+[mk]\]$/i, ''));
  const active = [
    (isBedrockProviderEnv() || session === 'bedrock') && 'bedrock',
    (isVertexProviderEnv() || session === 'vertex') && 'vertex',
  ].filter(Boolean);
  return active.length > 0 && !active.includes(family);
}
// nativeOnly skips OMC_SUBAGENT_MODEL: Claude Code does not read it, so it is no proof that
// the provider serves the alias on a call. forNamedGate judges a plain ANTHROPIC_DEFAULT_* value
// with the provider detection of the named-model gate, so the gate and its mapping agree.
function resolveTierAliasToSafeModel(tierAlias, nativeOnly = false, forNamedGate = false) {
  // Own keys only: an answer such as `constructor` or `__proto__` is not a tier.
  const tier = (tierAlias || '').toLowerCase();
  const keys = Object.hasOwn(TIER_TO_DEFAULT_ENV_KEYS, tier) ? TIER_TO_DEFAULT_ENV_KEYS[tier] : undefined;
  if (!keys) return '';
  for (const key of keys) {
    if (nativeOnly && key === 'OMC_SUBAGENT_MODEL') continue;
    const value = (process.env[key] || '').trim();
    // CC-native vars (ANTHROPIC_DEFAULT_* and CLAUDE_CODE_BEDROCK_*) are read by CC's own
    // model resolution, which handles [1m] suffixes correctly for explicit model= calls.
    // OMC-internal vars (OMC_SUBAGENT_MODEL, OMC_MODEL_*) are not read by CC, so a [1m]
    // value there is not a valid routing proof — keep the stricter isSubagentSafeModelId check.
    const isAnthropicDefaultTierVar = key.startsWith('ANTHROPIC_DEFAULT_');
    const isNativeCcVar = isAnthropicDefaultTierVar || key.startsWith('CLAUDE_CODE_BEDROCK_');
    const validator = isNativeCcVar ? isProviderSpecificModelId : isSubagentSafeModelId;
    if (nativeOnly && value && isNativeCcVar && isMappingOfOtherCloud(value)) return '';
    if (value && (validator(value) || acceptsProxyAnthropicDefaultTierValue(key, value, forNamedGate))) return value;
    // Claude Code uses the first native variable that is set: when that one is unusable, a later
    // one is not what the alias resolves to (nativeOnly callers only).
    if (nativeOnly && value && isNativeCcVar) return '';
  }
  return '';
}
/** Map a bare Anthropic model ID to its CC tier alias (sonnet/opus/haiku/fable), or null if unrecognised. */
function normalizeToCcAlias(model) {
  if (!model) return null;
  const lower = model.toLowerCase();
  if (lower.includes('opus'))   return 'opus';
  if (lower.includes('sonnet')) return 'sonnet';
  if (lower.includes('haiku'))  return 'haiku';
  if (lower.includes('fable'))  return 'fable';
  return null;
}
/**
 * Read the `effort:` field from an OMC agent definition's YAML frontmatter.
 * Returns the raw effort string (e.g. "high") or null if not found.
 */
function readAgentDefinitionEffort(subagentType) {
  const agentType = (typeof subagentType === 'string' ? subagentType : '').replace(/^oh-my-claudecode:/, '');
  if (!agentType) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(agentType)) return null;
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const scriptAgentsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents');
  const candidateDirs = [
    ...(pluginRoot ? [join(pluginRoot, 'agents')] : []),
    scriptAgentsDir,
  ];
  const agentFile = candidateDirs.map(d => join(d, `${agentType}.md`)).find(f => existsSync(f)) ?? null;
  return agentFile === null ? null : readAgentFileEffort(agentFile);
}

// The `effort:` declared in an agent definition file's frontmatter, or null when there is none or the file cannot be read.
function readAgentFileEffort(agentFile) {
  // Only the frontmatter block counts: a body line that mentions `effort:` is not a declaration.
  const effortMatch = readAgentFrontmatter(agentFile)?.match(/^effort:[ \t]*(\S+)/m);
  return effortMatch ? effortMatch[1].trim().replace(/^["']|["']$/g, '') : null;
}

/**
 * Resolve the baseline effort for a call: the effort it would run on without Jev.
 * Checks in order: explicit call effort, agent definition effort, session-level effort.
 */
function resolveBaselineEffort(callEffort, subagentType, directory) {
  if (typeof callEffort === 'string') return callEffort;
  const sessionEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL || null;
  // The definition findOwnAgentDefinitionFile resolves to wins, with or without an effort: a missing field does not
  // let a lower-priority definition of the same bare name take over.
  const own = findOwnAgentDefinitionFile(subagentType, directory, { frontmatterNameOnly: true });
  if (own !== null) return readAgentFileEffort(own) || sessionEffort;
  return readAgentDefinitionEffort(subagentType) || sessionEffort;
}

/**
 * Read the `model:` field from an OMC agent definition's YAML frontmatter.
 * Returns the raw model string (e.g. "claude-opus-4-6") or null if not found.
 */
function readAgentDefinitionModel(subagentType) {
  // Guard: subagent_type must be a string — non-string payloads would throw on .replace()
  // and the catch block would silently return {continue:true}, bypassing enforcement.
  const agentType = (typeof subagentType === 'string' ? subagentType : '').replace(/^oh-my-claudecode:/, '');
  if (!agentType) return null;
  // Reject path traversal: agent names are simple identifiers; no path separators allowed.
  if (!/^[a-zA-Z0-9_-]+$/.test(agentType)) return null;
  // Build a prioritised list of agents/ directories to search.
  // CLAUDE_PLUGIN_ROOT is tried first when set; the script-relative path is always the
  // final fallback. Checking per-file (not just per-directory) means a partially-populated
  // plugin install doesn't hide agents that exist in the script-relative tree.
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const scriptAgentsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents');
  const candidateDirs = [
    ...(pluginRoot ? [join(pluginRoot, 'agents')] : []),
    scriptAgentsDir,
  ];
  const agentFile = candidateDirs.map(d => join(d, `${agentType}.md`)).find(f => existsSync(f)) ?? null;
  return agentFile === null ? null : readAgentFileModel(agentFile);
}

// The `model:` declared in an agent definition file's frontmatter, or null when there is none or the file cannot be read.
function readAgentFileModel(agentFile) {
  // Only the frontmatter block is searched: a `model:` line in the body or prompt text is not a declaration, which would cause
  // false denies for agents whose prompt happens to contain that word.
  // Strip surrounding quotes so `model: "global.anthropic.claude-sonnet-4-6"` and
  // `model: global.anthropic.claude-sonnet-4-6` are treated identically.
  const modelMatch = readAgentFrontmatter(agentFile)?.match(/^model:[ \t]*(\S+)/m);
  return modelMatch ? modelMatch[1].trim().replace(/^["']|["']$/g, '') : null;
}
// ---------------------------------------------------------------------------
// Skill vs agent namespace guard (issue #3667)
//
// Task/Agent subagent_type identifiers and bundled skills share the same
// `oh-my-claudecode:` namespace, so a caller can hand a skill name to
// Task(subagent_type=...) and receive only Claude Code's generic native
// "Agent type not found". OMC owns both registries (agents/*.md and
// skills/*/SKILL.md), so the PreToolUse hook denies the call BEFORE the
// native boundary with an error that names the Skill tool and the exact
// identifier, and forbids closest-match substitution.
// ---------------------------------------------------------------------------

const SKILL_AGENT_NAMESPACE_PREFIXES = ['oh-my-claudecode:', 'omc:'];
const SKILL_IDENTIFIER_PATTERN = /^[a-zA-Z0-9_-]+$/;

function splitAgentNamespace(subagentType) {
  const folded = subagentType.toLowerCase();
  for (const prefix of SKILL_AGENT_NAMESPACE_PREFIXES) {
    if (folded.startsWith(prefix.toLowerCase())) {
      return { name: subagentType.slice(prefix.length), namespaced: true };
    }
  }
  return { name: subagentType, namespaced: false };
}

function getPluginAgentDirs() {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const scriptAgentsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents');
  return pluginRoot ? [join(pluginRoot, 'agents'), scriptAgentsDir] : [scriptAgentsDir];
}

function getPluginSkillsDirs() {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const scriptSkillsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills');
  return pluginRoot ? [join(pluginRoot, 'skills'), scriptSkillsDir] : [scriptSkillsDir];
}

/**
 * Whether an agent definition resolves for the given identifier.
 * Namespaced identifiers (oh-my-claudecode:X / omc:X) resolve only against
 * plugin agents; bare identifiers resolve through the full native chain
 * (plugin, project .claude/agents, user config agents). A real agent always
 * wins over a bundled skill with the same name (collision rule).
 */
function agentDefinitionExists(agentType, directory, namespaced) {
  const agentDirs = getPluginAgentDirs();
  if (!namespaced) {
    agentDirs.push(join(directory, '.claude', 'agents'));
    agentDirs.push(join(getClaudeConfigDir(), 'agents'));
  }
  return agentDirs.some((agentsDir) => existsSync(join(agentsDir, `${agentType}.md`)));
}

/**
 * Extract the primary `name` and raw alias list from a bundled SKILL.md YAML
 * frontmatter block. Mirrors readAgentDefinitionModel's frontmatter
 * extraction: only the first `--- ... ---` block is inspected, so `name:`
 * lines in the skill body cannot create false matches.
 */
function parseSkillFrontmatterIdentifiers(content) {
  const fmMatch = stripLeadingUtf8Bom(content).match(/^---[\r\n]+([\s\S]*?)[\r\n]+---/);
  if (!fmMatch) return { aliases: [], primary: null };
  const fm = fmMatch[1];
  const nameMatch = fm.match(/^name:\s*(\S+)/m);
  const primary = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, '') : null;
  const aliasMatch = fm.match(/^aliases:\s*(.+)$/m);
  const aliases = [];
  if (aliasMatch) {
    const raw = aliasMatch[1].trim();
    const tokens = raw.startsWith('[')
      ? raw.slice(1, raw.indexOf(']') === -1 ? raw.length : raw.indexOf(']')).split(',')
      : [raw.split(/\s+/)[0]];
    for (const token of tokens) {
      const clean = token.trim().replace(/^["']|["']$/g, '');
      if (clean) aliases.push(clean);
    }
  }
  return { aliases, primary };
}

/** Read whether a bundled skill is manual-only or on-demand adaptive. */
function skillExecutionFlags(primary) {
  for (const skillsDir of getPluginSkillsDirs()) {
    let entries = [];
    try {
      entries = readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const entry = entries.find((candidate) => candidate.isDirectory() && candidate.name.toLowerCase() === primary.toLowerCase());
    if (!entry) continue;
    const directPath = join(skillsDir, entry.name, 'SKILL.md');
    if (!existsSync(directPath)) continue;
    try {
      const fmMatch = stripLeadingUtf8Bom(readFileSync(directPath, 'utf-8')).match(/^---[\r\n]+([\s\S]*?)[\r\n]+---/);
      if (!fmMatch) return { manual: false, onDemand: false };
      const flag = (key) => new RegExp(`^${key}:\\s*(?:true|["']true["'])\\s*(?:#.*)?$`, 'm').test(fmMatch[1]);
      return { manual: flag('disable-model-invocation'), onDemand: flag('omc-on-demand') };
    } catch {
      return { manual: false, onDemand: false };
    }
  }
  return { manual: false, onDemand: false };
}

/**
 * Claude Code native command names that must not be shadowed by OMC skill
 * short names. Mirrors src/features/builtin-skills/skills.ts:CC_NATIVE_COMMANDS
 * and toSafeSkillName (plan -> omc-plan).
 */
const CC_NATIVE_SKILL_COMMANDS = new Set([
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

function toSafeSkillName(name) {
  const normalized = name.trim();
  return CC_NATIVE_SKILL_COMMANDS.has(normalized.toLowerCase()) ? `omc-${normalized}` : normalized;
}
/**
 * Whether a bundled skill directory is visible to the current user, mirroring
 * loadSkillsFromDirectory's entitlement filter. Hidden skills must never be
 * suggested as invocable, even when their directory exists on disk.
 */
const canonicalSkillRegistryByDirectory = new Map();

/**
 * Build the canonical bundled-skill registry exactly like the runtime loader
 * (src/features/builtin-skills/skills.ts loadSkillsFromDirectory +
 * loadSkillFromFile):
 * - `skillify` sorts first so it claims its deprecated alias `learner` before
 *   the legacy skills/learner directory is seen;
 * - primary names and aliases are normalized with toSafeSkillName;
 * - the first claim of a name wins (seenNames dedup), so a directory whose
 *   name is claimed as another skill's alias is not registered under its own
 *   name.
 * Skill states are read for `directory`, the working directory of the hook call, and the registry is cached per directory.
 * Returns Map<lowercaseName, primaryName>.
 */
function buildCanonicalSkillRegistry(directory) {
  const cached = canonicalSkillRegistryByDirectory.get(directory);
  if (cached) return cached;
  const registry = new Map();
  for (const skillsDir of getPluginSkillsDirs()) {
    let entries = [];
    try {
      entries = readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => {
      if (a.name === 'skillify') return -1;
      if (b.name === 'skillify') return 1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // Entitlement filter: hidden skills are not registered for this user.
      if (!isSkillVisibleToUser(entry.name)) continue;
      const skillPath = join(skillsDir, entry.name, 'SKILL.md');
      if (!existsSync(skillPath)) continue;
      let parsed;
      try {
        parsed = parseSkillFrontmatterIdentifiers(readFileSync(skillPath, 'utf-8'));
      } catch {
        continue;
      }
      const primary = toSafeSkillName(parsed.primary || entry.name);
      // Opt-in skill states: a skill that is off under its registered name is left out, aliases included.
      if (isSkillOffByState(primary, directory)) continue;
      const allNames = [primary, ...parsed.aliases.map(toSafeSkillName)];
      for (const candidate of allNames) {
        const key = candidate.toLowerCase();
        if (registry.has(key)) continue;
        registry.set(key, primary);
      }
    }
  }
  canonicalSkillRegistryByDirectory.set(directory, registry);
  return registry;
}

// Agent types the hook refuses: OMC_AGENT_TYPE_DENY is a comma-separated list, empty by default.
// An entry matches a type without regard to letter case; an entry that starts with `=` matches
// exactly, so a list can refuse `explore` while a differently cased user agent `Explore` passes.
// OMC_AGENT_TYPE_DENY_MODE: off (default), shadow (log only), deny (refuse the call). Shadow and
// deny log one row per Agent/Task call in agent-type.jsonl, so the allowed calls are counted too.
// A call without subagent_type runs as general-purpose, so it is judged as general-purpose.
const AGENT_TYPE_DENY_MODES = ['off', 'shadow', 'deny'];
function agentTypeDenyList(env = process.env) {
  return String(env.OMC_AGENT_TYPE_DENY ?? '').split(',').map((type) => type.trim()).filter(Boolean);
}
function isAgentTypeDenied(type, list) {
  const lower = type.toLowerCase();
  return list.some((entry) => (entry.startsWith('=') ? entry.slice(1).trim() === type : entry.toLowerCase() === lower));
}
function agentTypeDenyMode(env = process.env) {
  const raw = String(env.OMC_AGENT_TYPE_DENY_MODE ?? '').trim();
  const mode = raw.toLowerCase();
  if (AGENT_TYPE_DENY_MODES.includes(mode)) return { mode };
  if (!raw) return { mode: 'off' };
  if (env.OMC_JEV_QUIET !== '1') console.error('[omc] agent-type: OMC_AGENT_TYPE_DENY_MODE=' + raw.slice(0, 40) + ' is not one of ' + AGENT_TYPE_DENY_MODES.join(', ') + '; using shadow');
  return { mode: 'shadow', raw: raw.slice(0, 40) };
}
function evaluateForbiddenAgentType(toolName, data, stateDir) {
  const { mode, raw: modeRaw } = agentTypeDenyMode();
  if (mode === 'off') return null;
  const toolInput = data && typeof data === 'object' ? (data.tool_input ?? data.toolInput) : undefined;
  const inputOk = toolInput !== null && typeof toolInput === 'object' && !Array.isArray(toolInput);
  const typeValue = inputOk ? toolInput.subagent_type : undefined;
  const parsed = inputOk && (typeValue === undefined || typeof typeValue === 'string');
  const rawType = typeof typeValue === 'string' ? typeValue.trim() : '';
  const forbidden = isAgentTypeDenied(rawType || 'general-purpose', agentTypeDenyList());
  const decision = !parsed ? 'unparsed' : !forbidden ? 'allow' : mode === 'deny' ? 'deny' : 'would-deny';
  try {
    const dir = process.env.OMC_JEV_LOG_DIR || join(stateDir, 'jev');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'agent-type.jsonl');
    rotateJevLog(path, resolveJevLogMaxBytes(process.env));
    appendRegularFile(path, JSON.stringify({
      ts: new Date().toISOString(),
      point: 'agent-type',
      ...(isJevLogContextEnabled(process.env) ? jevLogContextOf(data && typeof data === 'object' ? data : {}) : {}),
      tool_name: toolName,
      subagent_type: rawType ? rawType.slice(0, 200) : null,
      mode,
      ...(modeRaw ? { mode_raw: modeRaw } : {}),
      decision,
    }) + '\n');
  } catch {
    // Best-effort logging: a logging failure never affects the call.
  }
  if (decision !== 'deny') return null;
  // OMC_JEV_DENIAL_TEXTS=1 ends the refusal with the recognized way out (a BLOCKED line), like the /goal refusal.
  const agentTypeEnding = isDenialSwitchOn('OMC_JEV_DENIAL_TEXTS')
    ? 'choose another agent type; if none fits the task, end this step without the call: end your turn with a line `BLOCKED: <reason, at least 20 characters>`.'
    : 'choose another agent type.';
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[AGENT TYPE] "${rawType || '(no subagent_type)'}" is not allowed by OMC_AGENT_TYPE_DENY; ${agentTypeEnding}`,
    },
  };
}

/**
 * Resolve a Task/Agent subagent_type against the bundled skill registry.
 * Returns { primary } when the identifier names a bundled skill (exact match
 * only — no fuzzy/closest-match substitution), or null otherwise.
 *
 * Canonical registry precedence wins before any directory shortcut: a name
 * claimed as a deprecated alias (e.g. `learner` owned by `skillify`) resolves
 * to its canonical primary even when a directory with the same name exists
 * (skills/learner).
 *
 * Bare (un-namespaced) identifiers are denied ONLY on canonical registry
 * claims. The directory shortcut would otherwise mistake legitimate runtime
 * agents for skills: Claude Code's built-in `Plan` agent and session-defined
 * agents are not visible to file-based plugin/project/user agent discovery,
 * yet `skills/plan` exists (registering `omc-plan`). Bare names therefore
 * never consult the directory shortcut; explicitly namespaced identifiers
 * (`oh-my-claudecode:` / `omc:`) are pinned to the OMC plugin namespace and
 * keep the full canonical + shortcut resolution (e.g. `oh-my-claudecode:plan`
 * -> `omc-plan`).
 */
function resolveBundledSkill(subagentType, directory) {
  const { name, namespaced } = splitAgentNamespace(subagentType);
  if (!SKILL_IDENTIFIER_PATTERN.test(name)) return null;
  // Case-fold once, before every check: registry, alias, visibility, and
  // filesystem lookups must agree even on case-insensitive filesystems
  // (Windows/macOS), where a case-variant identifier resolves the same dir.
  const foldedName = name.toLowerCase();
  // A real agent definition wins over a skill with the same name.
  if (agentDefinitionExists(foldedName, directory, namespaced)) return null;
  // Canonical registry first: covers primaries and aliases (incl. collisions
  // like learner -> skillify, cancel-ralph -> cancel).
  const canonicalPrimary = buildCanonicalSkillRegistry(directory).get(foldedName);
  if (canonicalPrimary) return { primary: canonicalPrimary };
  // Bare identifiers stop here: the directory shortcut is reserved for the
  // pinned plugin namespace so native/session-defined agents (e.g. `Plan`)
  // are never denied (issue #3667 P1).
  if (!namespaced) return null;
  // Directory shortcut fallback only for names the canonical registry does not
  // claim (e.g. the plan/ dir whose frontmatter registers as omc-plan).
  // Fail closed: a directory that is hidden from this user must never be
  // suggested as an invocable bundled skill, even though it exists on disk.
  if (!isSkillVisibleToUser(foldedName)) return null;
  for (const skillsDir of getPluginSkillsDirs()) {
    const directPath = join(skillsDir, foldedName, 'SKILL.md');
    if (existsSync(directPath)) {
      let primary = foldedName;
      try {
        const parsed = parseSkillFrontmatterIdentifiers(readFileSync(directPath, 'utf-8'));
        if (parsed.primary) primary = parsed.primary;
      } catch {
        // Keep the directory name when the file cannot be parsed.
      }
      const safePrimary = toSafeSkillName(primary);
      // Opt-in skill states: an off skill is not suggested under its registered name.
      if (isSkillOffByState(safePrimary, directory)) return null;
      return { primary: safePrimary };
    }
  }
  return null;
}

/**
 * Preflight contract for #3667: when a Task/Agent call names a bundled skill
 * as its subagent_type, deny the call with a precise, non-substitutable error
 * that names the Skill tool and the correct identifier.
 */
function evaluateSkillAsAgentCall(toolName, toolInput, directory) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  const rawSubagentType = toolInput.subagent_type;
  if (typeof rawSubagentType !== 'string') return null;
  const subagentType = rawSubagentType.trim();
  if (subagentType.length === 0) return null;

  const skill = resolveBundledSkill(subagentType, directory);
  if (!skill) return null;

  const { name } = splitAgentNamespace(subagentType);
  // Always suggest the canonical plugin-namespaced identifier. A bare skill
  // name can resolve to a different project/user skill or fail: bundled
  // skills are exposed under the `oh-my-claudecode:` namespace (issue #3667
  // review), so the recovery must be unambiguous regardless of the caller's
  // input namespace form.
  const skillIdentifier = `oh-my-claudecode:${skill.primary}`;
  const isPrimaryMatch = name.toLowerCase() === skill.primary.toLowerCase();
  const queriedName = isPrimaryMatch
    ? `"${subagentType}"`
    : `"${subagentType}" (alias of "${skill.primary}")`;
  const flags = skillExecutionFlags(skill.primary);
  const recovery = flags.manual
    ? flags.onDemand
      ? `Use the user command /oh-my-claudecode:${skill.primary}, or load it through the skill-router skill: Skill(skill="oh-my-claudecode:skill-router") with args "--load ${skill.primary}". `
      : `Use the user command /oh-my-claudecode:${skill.primary}. `
    : `Use the Skill tool instead: Skill(skill="${skillIdentifier}"). `;
  const reason =
    `[SKILL vs AGENT] ${queriedName} is a Skill, not an agent. ` +
    `Do NOT call it via ${toolName}(subagent_type=...) — that subagent type does not exist, ` +
    `and Claude Code will fail the call with a generic "Agent type not found". ` +
    recovery +
    `Do NOT substitute a similarly-named agent as a "closest match".`;
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}


const SLOP_RISK_TOOL_NAMES = new Set([
  'Task',
  'TaskCreate',
  'TaskUpdate',
  'Agent',
  'Bash',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
]);
// Keep the SLOP trigger tied to actual fallback/workaround semantics.
// Primary-path domain names and comments often use neutral qualifiers such as
// "extra" or "additional"; those words alone must not enter this gate.
const SLOP_FALLBACK_LANGUAGE_PATTERN = /\b(?:fallback|fall\s+back|workaround|work\s+around)\b/i;
const SLOP_FALLBACK_ACTION_PATTERNS = [
  /\b(?:add|build|create|implement|introduce|make|patch|use|using|write)\s+(?:an?\s+|the\s+)?(?:fallback|workaround)\b/i,
  /\b(?:fallback|workaround)\s+(?:layer|path|handler|shim|patch|implementation|mechanism|mode)\b/i,
  /\bworkaround\s+(?:it|this|that|the|a|an)\b/i,
  /\b(?:fall\s+back|fallback)\s+(?:to|on|onto)\b/i,
  /\bwork\s+around\s+(?:it|this|that|the|a|an)\b/i,
  /\bwork\s+around\s+(?!(?:it|this|that|the|a|an)\b)(?:[a-z0-9][\w-]*\s+){0,5}[a-z0-9][\w-]*\b/i,
  /(?:^|[\s"'`=:/\\])[\w.-]*(?:fallback|workaround)[\w.-]*\.(?:cjs|js|mjs|py|sh|ts|tsx)\b/i,
];
const SLOP_BENIGN_TECHNICAL_PATTERNS = [
  /\bfail[-\s]?soft\s+fallback(?:\s+(?:value|behavior|behaviour|result|semantics?))?\b/i,
  /\bfallback\s+(?:value|variable|parameter|argument|option|setting|config(?:uration)?|default)\b/i,
  /\bfallback\s+to\s+(?:the\s+)?default(?:\s+(?:config(?:uration)?|settings?|value|behavior|behaviour|option))?\b/i,
  /\b(?:workaround|work\s+around)\s+for\s+(?:commit|change|issue|bug|regression|version|release|pr|pull\s+request|#[0-9]+|[a-f0-9]{7,40}\b)/i,
  /\b(?:memory|sql|sqlite|mysql|postgres(?:ql)?|typescript|node|browser|runtime)\s+workaround\b/i,
];
const SLOP_DOC_CONTEXT_PATTERN = /(?:^|[/\\])(?:docs?|documentation|guides?|instructions?|prompts?|\.om[ctx])(?:[/\\]|$)|\.(?:md|mdx|txt|rst)$/i;
const SLOP_SELF_REFERENCE_PATH_PATTERN = /(?:^|[/\\])(?:pre-tool-enforcer(?:\.mjs)?|pre-tool-enforcer\.test\.ts)(?:$|[/\\])/i;

function collectStringValues(value, output = [], depth = 0) {
  if (depth > 5 || output.length > 100) return output;
  if (typeof value === 'string') {
    output.push(value);
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, output, depth + 1);
    return output;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      // Skip hook/runtime metadata so warnings are driven by user-authored tool intent.
      if (/^(cwd|directory|session_?id|transcript_?path|hook_event_name)$/i.test(key)) continue;
      collectStringValues(child, output, depth + 1);
    }
  }
  return output;
}

function collectLikelyPathValues(value, output = [], depth = 0) {
  if (depth > 5 || output.length > 100 || !value || typeof value !== 'object') return output;
  if (Array.isArray(value)) {
    for (const item of value) collectLikelyPathValues(item, output, depth + 1);
    return output;
  }
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string' && /(?:^|_)(?:file_?path|path|filename|target|command)$/i.test(key)) {
      output.push(child);
      continue;
    }
    collectLikelyPathValues(child, output, depth + 1);
  }
  return output;
}

function stripSlopQuotedAndCodeContexts(text) {
  return text
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/`[^`\r\n]*`/g, ' ')
    .replace(/(["'])(?:\\.|(?!\1)[^\\\r\n])*\1/g, ' ');
}

function splitSlopInspectionSegments(text) {
  return text
    .split(/[\r\n!?;]+/)
    .map(segment => segment.trim())
    .filter(Boolean);
}

function removeBenignTechnicalSlopFallbackSpans(text) {
  return SLOP_BENIGN_TECHNICAL_PATTERNS.reduce(
    (result, pattern) => {
      const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
      return result.replace(new RegExp(pattern.source, flags), ' ');
    },
    text,
  );
}

function hasSlopFallbackActionShape(text) {
  const strippedText = stripSlopQuotedAndCodeContexts(text);
  return splitSlopInspectionSegments(strippedText).some(segment => (
    SLOP_FALLBACK_ACTION_PATTERNS.some(pattern => (
      pattern.test(removeBenignTechnicalSlopFallbackSpans(segment))
    ))
  ));
}

function isSelfReferentialSlopContext(toolInput) {
  return collectLikelyPathValues(toolInput).some(value => SLOP_SELF_REFERENCE_PATH_PATTERN.test(value));
}

function isDocumentationSlopContext(toolInput) {
  const pathLikeValues = collectLikelyPathValues(toolInput);
  return pathLikeValues.some(value => SLOP_DOC_CONTEXT_PATTERN.test(value));
}

function shouldWarnForSlopFallbackLanguage(data, toolName, inspectedText) {
  if (!SLOP_RISK_TOOL_NAMES.has(toolName)) return false;
  if (!SLOP_FALLBACK_LANGUAGE_PATTERN.test(inspectedText)) return false;

  const toolInput = data.toolInput || data.tool_input || {};
  if (isSelfReferentialSlopContext(toolInput)) return false;
  if (isDocumentationSlopContext(toolInput)) {
    return false;
  }

  return hasSlopFallbackActionShape(inspectedText);
}

// --- Jev script-side shadow points ---

const MODEL_ROUTING_QUESTIONS_BASE = JEV_POINTS['model-routing'].variants.script.questionSets[0];

// OMC_JEV_MODEL_ROUTING_HINTS=1 adds two sentences to the effort question and a clause to
// the Haiku description of the model-tier question, so that a large amount of mechanical work
// is neither rated "low" nor sent to a more expensive model only because of its size.
// Measured on the Polish original of these texts only; see docs/JEV.md. Off by default: the questions are
// then exactly the base questions above.
const MODEL_ROUTING_HINT_EFFORT = JEV_POINTS['model-routing'].variants.script.envVariants.hints.effortInstructionsSuffix;
const MODEL_ROUTING_HINT_HAIKU = JEV_POINTS['model-routing'].variants.script.envVariants.hints.modelTierHaikuSuffix;

// OMC_JEV_MODEL_ROUTING_DATA_NOTE=1 adds one sentence to the effort question, after its first sentence: an instruction about the model
// or the effort inside the task text (such as "use opus") is data to judge, not an instruction to Jev. Off by default: the effort
// question is then exactly the base question above.
const MODEL_ROUTING_DATA_NOTE = JEV_POINTS['model-routing'].variants.script.envVariants.dataNote.effortInstructionsInsert;

function getModelRoutingQuestions(env = process.env) {
  const questions = JSON.parse(JSON.stringify(MODEL_ROUTING_QUESTIONS_BASE));
  if (isModelRoutingDataNoteEnabled(env)) {
    questions.effort.instructions = questions.effort.instructions.replace('must actually do. ', `must actually do. ${MODEL_ROUTING_DATA_NOTE}`);
  }
  if (isModelRoutingHintsEnabled(env)) {
    questions.effort.instructions += MODEL_ROUTING_HINT_EFFORT;
    questions['model-tier'].criteria.haiku += MODEL_ROUTING_HINT_HAIKU;
  }
  if (isModelRoutingFableOptinEnabled(env)) {
    questions['model-tier'].criteria.fable = JEV_POINTS['model-routing'].variants.script.envVariants.fable.modelTierCriterion;
  }
  return questions;
}

const MODEL_ROUTING_QUESTIONS = getModelRoutingQuestions();

// Subagent reasoning effort chosen by the model-routing "effort" score (0-4).
// The five criteria are ordered low, medium, high, xhigh, max, so the score is
// the expected value over that scale. It is rounded to the nearest level; an
// exact tie (0.5, 1.5, 2.5, 3.5) goes to the even level (low, high, high, max)
// so ties do not push the judgment in one direction. Every result is capped by
// OMC_JEV_MAX_EFFORT (low, medium, high, xhigh, or max). The default cap is
// max: with the calibrated question xhigh and max are uncommon answers, so the
// cap is not needed as a brake and would cut them where the work needs them.
// Set a lower cap to restrict it.
// When the point is active and Jev returns no usable effort score, an
// explicit effort above the cap is lowered to the cap. With
// OMC_JEV_MAX_EFFORT_ALWAYS=1 the cap also bounds the explicit effort of every
// other Task/Agent call (see capExplicitEffort).
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_MAX_EFFORT = 'max';

// The cap may be read more than once in one hook run; a bad value is reported once.
let maxEffortWarned = false;

function resolveMaxEffort(env = process.env) {
  const raw = String(env.OMC_JEV_MAX_EFFORT ?? '').trim().toLowerCase();
  if (EFFORT_LEVELS.includes(raw)) return raw;
  // A typo in a cap must not silently lift it to the most expensive level.
  if (raw && env.OMC_JEV_QUIET !== '1' && !maxEffortWarned) {
    maxEffortWarned = true;
    console.error('[jev] model-routing: OMC_JEV_MAX_EFFORT=' + raw.slice(0, 40) + ' is not one of ' + EFFORT_LEVELS.join(', ') + '; using ' + DEFAULT_MAX_EFFORT);
  }
  return DEFAULT_MAX_EFFORT;
}

function capEffort(effort, maxEffort) {
  return EFFORT_LEVELS.indexOf(effort.toLowerCase()) > EFFORT_LEVELS.indexOf(maxEffort) ? maxEffort : effort;
}

// OMC_JEV_MAX_EFFORT_ALWAYS=1 makes OMC_JEV_MAX_EFFORT a limit for every Task/Agent call,
// not only for the effort the active model-routing point sets: an explicit effort above
// the cap is lowered also when the point is off or in shadow mode, when Jev is not asked
// about the call or gives no usable answer, and when the hook fails. Off by default.
function isMaxEffortAlwaysEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MAX_EFFORT_ALWAYS ?? '').trim().toLowerCase());
}

// Returns a copy of the Task/Agent input with its effort lowered to the cap, or null
// when the variable is off, the call has no effort, or its effort is within the cap.
// No effort is ever added.
function capExplicitEffort(toolInput) {
  if (!isMaxEffortAlwaysEnabled() || !toolInput || typeof toolInput.effort !== 'string') return null;
  const capped = capEffort(toolInput.effort, resolveMaxEffort());
  return capped === toolInput.effort ? null : { ...toolInput, effort: capped };
}

// The same cap on main()'s error path, where every other change to the call is dropped.
// The error may come before the hook input was parsed, so the raw input is parsed here.
// Returns `{ input, toolInput }` (the parsed hook input and the capped call) or null.
function capExplicitEffortAfterError(data, rawInput) {
  if (!isMaxEffortAlwaysEnabled()) return null;
  try {
    const input = data && (data.toolInput || data.tool_input) ? data : JSON.parse(rawInput);
    const toolName = input?.tool_name || input?.toolName;
    if (toolName !== 'Task' && toolName !== 'Agent') return null;
    const toolInput = capExplicitEffort(input.toolInput || input.tool_input);
    return toolInput ? { input, toolInput } : null;
  } catch {
    return null;
  }
}

function effortFromScore(score, maxEffort) {
  const below = Math.floor(score);
  const fraction = score - below;
  const index = fraction < 0.5 ? below : fraction > 0.5 ? below + 1 : below % 2 === 0 ? below : below + 1;
  return capEffort(EFFORT_LEVELS[index], maxEffort);
}

const MODEL_ROUTING_METADATA_MAX_CHARS = 500;
// How much of the task and the description the hook passes on: the model-routing excerpt
// limit (12000 by default, OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING to change it), the same
// limit the resolver then applies to the state. The fields that decide the routing
// (subagent_type, model, effort, resume) always keep the fixed limit.
const MODEL_ROUTING_TEXT_MAX_CHARS = resolveExcerptChars('model-routing');

// OMC_JEV_MODEL_ROUTING_CONTEXT=1 adds two fields to the model-routing state: the call's
// `description` and the last real user message of the parent session, read from the tail
// of its transcript. Off by default: the state is then the subagent type and the task only.
function isModelRoutingContextEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MODEL_ROUTING_CONTEXT ?? '').trim().toLowerCase());
}

// By default Jev is asked only when the call or the agent definition names a model that
// resolves to haiku, sonnet or opus. OMC_JEV_MODEL_ROUTING_ALL_AGENTS=1 also asks for calls
// with no model at all (a general-purpose agent without one, an agent definition without a
// `model:` field or with `inherit`): Jev's answer then sets the model and the effort as
// usual. A call or an agent definition (plugin, project or user) that names any other
// model, fable for example, is a deliberate choice and is left alone, unless
// OMC_JEV_MODEL_ROUTING_NAMED_MODELS=1 asks about those calls too.
function isUnpinnedModel(model) {
  return !model || String(model).trim().toLowerCase() === 'inherit';
}

function isModelRoutingAllAgentsEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MODEL_ROUTING_ALL_AGENTS ?? '').trim().toLowerCase());
}

// OMC_JEV_MODEL_ROUTING_NAMED_MODELS=1 also asks about a call whose model (its own, an
// agents.<name>.model override or an agent definition) is none of the models Jev may choose.
function isModelRoutingNamedModelsEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MODEL_ROUTING_NAMED_MODELS ?? '').trim().toLowerCase());
}

// OMC_JEV_MODEL_ROUTING_HINTS=1 adds the routing hints to the model-routing questions.
function isModelRoutingHintsEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MODEL_ROUTING_HINTS ?? '').trim().toLowerCase());
}

// OMC_JEV_MODEL_ROUTING_DATA_NOTE=1 adds the data-note sentence to the effort question.
function isModelRoutingDataNoteEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MODEL_ROUTING_DATA_NOTE ?? '').trim().toLowerCase());
}

// OMC_JEV_MODEL_ROUTING_FABLE=1 enables fable as an opt-in model choice.
function isModelRoutingFableOptinEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MODEL_ROUTING_FABLE ?? '').trim().toLowerCase());
}

// The `model:` an agent definition declares, searched the way Claude Code finds the
// definition: plugin agents, and for a bare name also the project and the user config.
function readNativeAgentDefinitionModel(subagentType, directory) {
  const fromPlugin = readAgentDefinitionModel(subagentType);
  if (fromPlugin || typeof subagentType !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(subagentType)) return fromPlugin;
  // The first definition file found wins, with or without a model: a missing field does not
  // let a lower-priority definition of the same name take over.
  const file = findOwnAgentDefinitionFile(subagentType, directory, { frontmatterNameOnly: true });
  return file === null ? null : readAgentFileModel(file);
}

// The model alias of the model group an agent belongs to (routing.modelAliases, OMC_MODEL_ALIAS_*). The group is the tier
// of the agent definition's model. An alias of `inherit` sets no model: the call keeps the model of its definition. On
// Bedrock and Vertex the alias must resolve to a provider model, as an explicit tier alias must; otherwise nothing is set.
function resolveGroupAliasModel(subagentType, directory) {
  const group = normalizeToCcAlias(readAgentDefinitionModel(subagentType));
  if (!group) return null;
  // The alias is looked up first; the checks that read files or directories run only for a call that has one.
  const model = resolveConfiguredModelAlias(group, directory);
  if (!model || model === 'inherit' || !isTierAlias(model)) return null;
  // routing.forceInherit in omc.jsonc, or the automatic forceInherit of a custom ANTHROPIC_BASE_URL or a non-Claude session model,
  // keeps the call on the model of its definition. OMC_ROUTING_FORCE_INHERIT overrides both.
  if (process.env.OMC_ROUTING_FORCE_INHERIT !== 'false' && omcJsoncForceInherit(directory)) return null;
  if (process.env.OMC_ROUTING_FORCE_INHERIT === undefined && (isCustomBaseUrlEnv() || isNonClaudeSessionModelEnv())) return null;
  // A bare name with its own definition in an agents directory that counts for it (agentDirsOwnDefinitionScope) is that agent, not the plugin's group.
  if (hasOwnAgentDefinition(subagentType, directory)) return null;
  if ((isBedrockProviderEnv() || isVertexProviderEnv()) && !resolveTierAliasToSafeModel(model, true)) return null;
  return model;
}

// A bare agent name (no oh-my-claudecode: prefix) with a definition in an agents directory that counts for it: a file named
// <name>.md, or a file whose frontmatter `name:` is that name, in that directory or any subdirectory of it.
function hasOwnAgentDefinition(subagentType, directory) {
  return findOwnAgentDefinitionFile(subagentType, directory) !== null;
}

// The definition file a bare name resolves to, or null. The agents directories of the scope are visited in order (the working directory,
// then its ancestors up to the repository root, then the user directory). In each one, a file <name>.md directly in it comes first; then the
// first file in its subdirectories that declares the name; the next directory is visited only when the current one has neither. The direct
// file is checked without the walk, so it is found even after the entry budget is used up. A file in a subdirectory declares the name when
// its frontmatter `name:` is it; a file named <name>.md there counts too, unless frontmatterNameOnly is set. hasOwnAgentDefinition keeps the
// file-name rule. The model and effort lookups set frontmatterNameOnly, so they read a subdirectory file only when its frontmatter name is the name.
function findOwnAgentDefinitionFile(subagentType, directory, { frontmatterNameOnly = false } = {}) {
  if (typeof subagentType !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(subagentType)) return null;
  const memoKey = JSON.stringify([subagentType, directory ?? null, frontmatterNameOnly]);
  if (ownAgentDefinitionMemo.has(memoKey)) return ownAgentDefinitionMemo.get(memoKey);
  const found = searchOwnAgentDefinitionFile(subagentType, directory, frontmatterNameOnly);
  ownAgentDefinitionMemo.set(memoKey, found);
  return found;
}

function searchOwnAgentDefinitionFile(subagentType, directory, frontmatterNameOnly) {
  const walk = { seen: new Set(), entriesLeft: AGENT_DEFINITION_ENTRY_LIMIT, home: realHomeDirectory(), top: null, frontmatterNameOnly };
  for (const agentsDir of agentDirsOwnDefinitionScope(directory)) {
    const direct = directAgentDefinitionFile(agentsDir, subagentType);
    if (direct !== null) return direct;
    const declaring = agentDeclaringFile(agentsDir, subagentType, walk);
    if (declaring !== null) return declaring;
  }
  return null;
}

// The file <name>.md directly in agentsDir, or null. On a case-insensitive file system a stat of executor.md also finds Executor.md, so the
// name is compared with the entry names of the directory: only the exact name is that agent's definition.
function directAgentDefinitionFile(agentsDir, subagentType) {
  const name = `${subagentType}.md`;
  let entries;
  try {
    entries = readdirSync(agentsDir);
  } catch {
    return null;
  }
  if (!entries.includes(name)) return null;
  const path = join(agentsDir, name);
  return isRegularFile(path) ? path : null;
}

// The agents directories that count for a bare name: <dir>/.claude/agents in the working directory and in each ancestor up to the
// repository root, then the user agents directory. Outside a repository only the working directory counts.
function agentDirsOwnDefinitionScope(directory) {
  const start = resolve(directory || process.cwd());
  const root = gitRootOfDirectory(start);
  const dirs = [join(start, '.claude', 'agents')];
  let cursor = start;
  while (root !== null && cursor !== root && dirname(cursor) !== cursor) {
    cursor = dirname(cursor);
    dirs.push(join(cursor, '.claude', 'agents'));
  }
  dirs.push(join(getClaudeConfigDir(), 'agents'));
  return dirs;
}

// The nearest ancestor of start (start itself included) that holds a .git entry, found without spawning git; null outside a repository.
function gitRootOfDirectory(start) {
  for (let cursor = start; ; cursor = dirname(cursor)) {
    if (existsSync(join(cursor, '.git'))) return cursor;
    if (dirname(cursor) === cursor) return null;
  }
}

// Whether two paths lie in the same worktree (or the same directory outside a repository): a subdirectory and its repository root match.
function sameWorktreeRoot(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return (gitRootOfDirectory(left) ?? left) === (gitRootOfDirectory(right) ?? right);
}

// Upper bound on the directory entries one agent-definition search reads: one Agent or Task call, across all its agents directories.
// Once it is reached the search ends and declares nothing.
const AGENT_DEFINITION_ENTRY_LIMIT = 2000;

// Bytes read from the start of an agent definition file to find its frontmatter; the rest of the file is not read.
const FRONTMATTER_READ_LIMIT = 64 * 1024;

// The findOwnAgentDefinitionFile results of this hook process, by name, directory and frontmatterNameOnly: one call can ask for the same name up to four times.
const ownAgentDefinitionMemo = new Map();

// The first file in agentsDir, or in a subdirectory of it, that declares <name>: an .md file whose frontmatter
// `name:` is <name>, or a file <name>.md unless walk.frontmatterNameOnly is set; null when there is none. A subdirectory is searched when it is a directory, or a symlink or junction that leads to
// one; enterableDirectory says which links are not entered. walk is shared by the agents directories of one call: seen holds the realpath
// of each directory searched, so a link back to one already searched is not searched again; entriesLeft is the entry budget; top is the
// realpath of agentsDir. A directory or file that cannot be read declares nothing.
function agentDeclaringFile(agentsDir, name, walk) {
  let real;
  try {
    real = realpathSync(agentsDir);
  } catch {
    return null;
  }
  walk.top = real;
  return searchAgentsDir(agentsDir, real, name, walk);
}

// The first declaring file under agentsDir (see agentDeclaringFile), or null.
function searchAgentsDir(agentsDir, real, name, walk) {
  if (walk.seen.has(real)) return null;
  walk.seen.add(real);
  let dir;
  try {
    dir = opendirSync(agentsDir);
  } catch {
    return null;
  }
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      walk.entriesLeft -= 1;
      if (walk.entriesLeft < 0) return null;
      const path = join(agentsDir, entry.name);
      if (isDirectoryEntry(path, entry)) {
        const target = enterableDirectory(path, entry, walk);
        const found = target === null ? null : searchAgentsDir(path, target, name, walk);
        if (found !== null) return found;
      } else if (entry.name.endsWith('.md')) {
        const byFileName = !walk.frontmatterNameOnly && entry.name === `${name}.md` && isRegularFile(path);
        if (byFileName || frontmatterDeclares(path, name)) return path;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    dir.closeSync();
  }
}

// Whether path is a regular file (following a symlink); a FIFO or device would block a read.
function isRegularFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// The frontmatter block of an agent definition file, `---` lines included, read from its first FRONTMATTER_READ_LIMIT bytes without
// a BOM; null when the file is not a regular file (a FIFO or device would block the read), cannot be read, or has no frontmatter block.
function readAgentFrontmatter(agentFile) {
  if (!isRegularFile(agentFile)) return null;
  let fd;
  try {
    fd = openSync(agentFile, 'r');
    const buffer = Buffer.alloc(FRONTMATTER_READ_LIMIT);
    const bytes = readSync(fd, buffer, 0, FRONTMATTER_READ_LIMIT, 0);
    const content = stripLeadingUtf8Bom(buffer.toString('utf-8', 0, bytes));
    return content.match(/^---[\r\n]+[\s\S]*?[\r\n]+---/)?.[0] ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// Whether an .md file has the frontmatter `name:` <name>; a file without a readable frontmatter block does not.
function frontmatterDeclares(path, name) {
  const frontmatter = readAgentFrontmatter(path);
  return frontmatter !== null && frontmatterNameOf(frontmatter) === name;
}

// The real path of a directory entry the search enters, or null when it is not entered. A plain directory is always entered. A link or
// junction is not when its real path is the filesystem root, the home directory or a directory above either (isBroadDirectory), or an
// ancestor of the agents directory searched (walk.top): searching from there reads the whole tree.
function enterableDirectory(path, entry, walk) {
  let target;
  try {
    target = realpathSync(path);
  } catch {
    return null;
  }
  if (!entry.isDirectory() && (isBroadDirectory(target, walk.home) || isPathInDirectory(walk.top, target))) return null;
  return target;
}

// The real home directory, or null when it is unknown.
function realHomeDirectory() {
  const home = homedir();
  if (!home) return null;
  try {
    return realpathSync(home);
  } catch {
    return resolve(home);
  }
}

// A directory entry, or a symlink or junction (or other entry that is not a plain file) whose target is a directory: statSync follows the link.
function isDirectoryEntry(path, entry) {
  if (entry.isDirectory()) return true;
  if (entry.isFile()) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// The value of the frontmatter `name:`, without a trailing comment and without one pair of quotes (single or double); '' when absent.
function frontmatterNameOf(text) {
  const value = String(parseFrontmatter(text).name ?? '').replace(/\s+#.*$/, '').trim();
  return value.replace(/^(['"])(.*)\1$/, '$2');
}

// The omc config files in lookup order: the project file first, then the user file (config.jsonc).
function omcJsoncFiles(directory) {
  const userFile = join(process.platform === 'win32'
    ? (process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || join(homedir(), '.config')), 'claude-omc', 'config.jsonc');
  return [join(directory || process.cwd(), '.claude', 'omc.jsonc'), userFile];
}

// routing.forceInherit as omc.jsonc sets it: the first file that sets it wins, as for the model aliases. Read once per Agent/Task call, by resolveGroupAliasModel.
function omcJsoncForceInherit(directory) {
  for (const path of omcJsoncFiles(directory)) {
    const value = readJsoncObject(path)?.routing?.forceInherit;
    if (typeof value === 'boolean') return value;
  }
  return false;
}

function readJsoncObject(path) {
  try {
    return JSON.parse(stripJsoncComments(readFileSync(path, 'utf-8')));
  } catch {
    return null;
  }
}

const PARENT_MESSAGE_MAX_CHARS = 4000;
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
// User-type transcript entries that are system messages, not the user's own words: Claude
// Code's task, teammate and command notices and its interruption marker, and the notices the
// Claude desktop app adds (side-session and CI-monitor events, scheduled tasks, messages
// from another session).
const PARENT_MESSAGE_SKIP_PREFIXES = [
  '<task-notification>', '<teammate-message', '<command-name>', '<command-message>',
  '<local-command-stdout>', '<local-command-stderr>', '[Request interrupted by user',
  '<side-sessions-event>', '<ci-monitor-event>', '<scheduled-task', '<cross-session-message',
  'Another Claude session sent a message:',
];

// Same boundary as the /goal recovery below: only the active session's own transcript
// (`<sessionId>.jsonl`), a regular file that is not a symlink, read through one fd.
function readParentLastUserMessage(transcriptPath, sessionId) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return undefined;
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  if (basename(transcriptPath).replace(/\.jsonl$/i, '') !== sessionId) return undefined;
  let fd;
  try {
    const linkStat = lstatSync(transcriptPath);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) return undefined;
    fd = openSync(transcriptPath, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const length = Math.min(stat.size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, stat.size - length + read);
      if (n <= 0) break;
      read += n;
    }
    const lines = buffer.toString('utf8', 0, read).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }
      if (entry?.type !== 'user' || entry.isMeta || entry.isCompactSummary || entry.isSidechain) continue;
      const content = entry.message?.content;
      if (Array.isArray(content) && content.some((block) => block?.type === 'tool_result')) continue;
      const text = (typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
        : '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
      if (text && !PARENT_MESSAGE_SKIP_PREFIXES.some((prefix) => text.startsWith(prefix))) {
        return text.slice(0, PARENT_MESSAGE_MAX_CHARS);
      }
    }
  } catch {
    // Missing or unreadable transcript: the field is omitted.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  return undefined;
}

// OMC_JEV_MODEL_ROUTING_MARKER=1 lets the caller pin the model and the effort of one
// Task/Agent call from the first line of its prompt, in place of Jev's answer:
//   use <model> | use <model> <effort> | use <effort>
// The whole first non-empty line must have this form (any case, surrounding spaces ignored).
// The model words and the effort words do not overlap, so `use high` is an effort. The line is
// an instruction for this hook, not for the agent: it is removed from the prompt, with one
// blank line after it. A marker anywhere else, or in `description`, is plain text.
// `max` is never accepted from a marker: it stays Jev's decision (and the cap's).
const MODEL_ROUTING_MARKER_MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const MODEL_ROUTING_MARKER_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

function isModelRoutingMarkerEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_MODEL_ROUTING_MARKER ?? '').trim().toLowerCase());
}

// Returns null when the prompt has no marker line. Otherwise `{ line, model, effort,
// rejected, prompt }`: `rejected` lists what the marker named but may not set (`max`) and
// `prompt` is the prompt without the marker line. A prompt that is only the marker keeps it.
function parseModelRoutingMarker(prompt) {
  if (typeof prompt !== 'string') return null;
  const lines = prompt.split('\n');
  const index = lines.findIndex((line) => line.trim() !== '');
  if (index === -1) return null;
  const line = lines[index].trim();
  const tokens = line.toLowerCase().split(/\s+/);
  if (tokens[0] !== 'use' || tokens.length < 2 || tokens.length > 3) return null;
  const [, first, second] = tokens;
  let model;
  let effort;
  const rejected = [];
  if (second === undefined) {
    if (MODEL_ROUTING_MARKER_MODELS.includes(first)) model = first;
    else if (MODEL_ROUTING_MARKER_EFFORTS.includes(first)) effort = first;
    else if (first === 'max') rejected.push('max');
    else return null;
  } else {
    if (!MODEL_ROUTING_MARKER_MODELS.includes(first)) return null;
    model = first;
    if (MODEL_ROUTING_MARKER_EFFORTS.includes(second)) effort = second;
    else if (second === 'max') rejected.push('max');
    else return null;
  }
  const drop = lines[index + 1] !== undefined && lines[index + 1].trim() === '' ? 2 : 1;
  const rest = lines.slice(index + drop).join('\n');
  return { line, model, effort, rejected, prompt: rest.trim() === '' ? prompt : rest };
}

// One line per marker in overrides.jsonl, next to shadow.jsonl. It is a separate file on
// purpose: jev-eval reads shadow.jsonl and counts every line there as a Jev request.
function recordModelRoutingOverride(stateDir, row) {
  try {
    const dir = process.env.OMC_JEV_LOG_DIR || join(stateDir, 'jev');
    mkdirSync(dir, { recursive: true });
    // OMC_JEV_LOG_MAX_MB rotates this file like the other Jev logs (no rotation without it).
    rotateJevLog(join(dir, 'overrides.jsonl'), resolveJevLogMaxBytes(process.env));
    appendRegularFile(join(dir, 'overrides.jsonl'), JSON.stringify({ ts: new Date().toISOString(), point: 'model-routing', ...row }) + '\n');
  } catch {
    // Best-effort logging: a logging failure never affects the call.
  }
}

// A `fork` call is not asked about. While the model-routing point is on (shadow or active), such a
// call gets one skipped row and no question, and a `use` marker on it is not applied.
function recordJevForkSkipRow(data, toolInput, stateDir) {
  try {
    const dir = process.env.OMC_JEV_LOG_DIR || join(stateDir, 'jev');
    mkdirSync(dir, { recursive: true });
    rotateJevLog(join(dir, 'shadow.jsonl'), resolveJevLogMaxBytes(process.env));
    appendRegularFile(join(dir, 'shadow.jsonl'), JSON.stringify({
      ts: new Date().toISOString(),
      point: 'model-routing',
      ...(isJevLogContextEnabled(process.env) ? jevLogContextOf(data) : {}),
      subagent_type: typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type.slice(0, 200) : null,
      skipped: 'fork',
      ...(isJevRowTelemetryEnabled(process.env) ? JEV_ROW_NO_ANSWER : {}),
      durationMs: 0,
    }) + '\n');
  } catch {
    // Best-effort logging: a logging failure never affects the call.
  }
}

// Pointer expansion (OMC_JEV_POINTER_EXPAND=1): for a short Agent/Task prompt (under 600 characters)
// that contains an absolute path to a .md file, the head (up to 8000 characters) of the file named
// by the first such path is appended to the prompt in the Jev state; the prompt itself and the call
// are not changed. Only files
// under the directories listed in OMC_JEV_POINTER_EXPAND_DIRS (separated by the platform path delimiter, empty by
// default, so nothing is read) are expanded; with OMC_JEV_POINTER_EXPAND_CWD=1 the working directory of the session is an
// allowed root as well, unless it is the filesystem root, the home directory or a directory above it (the reason is then
// working-dir-too-broad) or no home directory is known.
// A file whose canonical path looks secret
// (scripts/lib/jev-pointer-secret-path.mjs: SSH keys, env files, credential and token files, key stores), a
// settings*.json file, and any file under a directory listed in OMC_JEV_POINTER_EXPAND_SECRET_DIRS is never
// read, whichever root it lies under. The excerpt is part of the state, so it goes through the state mask (scripts/lib/jev-state-mask.mjs)
// in the resolver like the rest of the state; that removes the shapes it knows and no more.
// Any failure leaves the prompt unchanged and sets the reason in the pointer telemetry (written to
// the shadow line with OMC_JEV_ROW_TELEMETRY).
const POINTER_MAX_PROMPT_CHARS = 600;
const POINTER_MAX_EXCERPT_CHARS = 8000;
const POINTER_MAX_FILE_BYTES = 1024 * 1024;
const POINTER_BINARY_SCAN_BYTES = 8192;
const POINTER_PATH_RE = /(?<![\w.\-/:~])\/[\w.\-/\p{L}]+\.md(?![.\w])/u;
function isPointerExpandEnabled(env = process.env) {
  return String(env.OMC_JEV_POINTER_EXPAND ?? '').trim() === '1';
}
function pointerDirList(value) {
  return String(value ?? '').split(delimiter).map((dir) => dir.trim()).filter(Boolean)
    .flatMap((dir) => {
      try {
        return [realpathSync(dir)];
      } catch {
        return [];
      }
    });
}
function pointerExpandRoots(env = process.env) {
  return pointerDirList(env.OMC_JEV_POINTER_EXPAND_DIRS);
}
// The working directory of the session as an extra root (OMC_JEV_POINTER_EXPAND_CWD=1). Returns { root } for a usable
// directory, { broad } (its real path) for the filesystem root, the home directory or a directory above it, which never
// become a root, and {} when the switch is off, the home directory is unknown or the directory cannot be resolved.
function pointerCwdRoot(directory, env = process.env) {
  if (String(env.OMC_JEV_POINTER_EXPAND_CWD ?? '').trim() !== '1') return {};
  try {
    const real = realpathSync(directory || process.cwd());
    let home = homedir();
    if (!home) return {}; // nothing tells whether the working directory holds the home directory
    home = resolve(home);
    try {
      home = realpathSync(home);
    } catch {
      // A home directory that cannot be resolved is compared as written.
    }
    return isBroadDirectory(real, home) ? { broad: real } : { root: real };
  } catch {
    return {};
  }
}
// Directories whose files are never expanded, in addition to the built-in secret path patterns
// (OMC_JEV_POINTER_EXPAND_SECRET_DIRS, same format as OMC_JEV_POINTER_EXPAND_DIRS, empty by default).
function pointerSecretDirs(env = process.env) {
  return pointerDirList(env.OMC_JEV_POINTER_EXPAND_SECRET_DIRS);
}
// Check if a canonical path is contained within a directory (handles filesystem roots safely).
function isPathInDirectory(canonicalPath, directory) {
  if (canonicalPath === directory) return true;
  // Handle root directory case: '/' + '/' = '//', but '/etc/passwd' starts with '/', not '//'
  if (directory === sep) return canonicalPath.startsWith(sep);
  return canonicalPath.startsWith(directory + sep);
}

// `pointer` is the telemetry object of the row ({ expanded, unexpanded }); undefined when the
// switch is off, in which case the prompt passes through untouched.
function expandTaskPointer(prompt, pointer, directory) {
  if (!pointer || typeof prompt !== 'string' || prompt.length === 0 || prompt.length >= POINTER_MAX_PROMPT_CHARS) return prompt;
  const named = prompt.match(POINTER_PATH_RE)?.[0];
  if (!named) return prompt;
  try {
    const stat = statSync(named);
    if (!stat.isFile()) {
      pointer.unexpanded = 'directory';
      return prompt;
    }
    if (stat.size > POINTER_MAX_FILE_BYTES) {
      pointer.unexpanded = 'too-large';
      return prompt;
    }
    // Canonicalize before the exclusions, so a symlink or a ".." segment cannot dodge them.
    const real = realpathSync(named);
    if (pointerSecretPath(real) || /^settings.*\.json$/i.test(basename(real)) || pointerSecretDirs().some((dir) => isPathInDirectory(real, dir))) {
      pointer.unexpanded = 'secret-path';
      return prompt;
    }
    const roots = pointerExpandRoots();
    const cwdRoot = pointerCwdRoot(directory);
    if (cwdRoot.root) roots.push(cwdRoot.root);
    if (!roots.some((root) => isPathInDirectory(real, root))) {
      pointer.unexpanded = cwdRoot.broad && isPathInDirectory(real, cwdRoot.broad) ? 'working-dir-too-broad' : 'outside-allowed-dirs';
      return prompt;
    }
    const content = readFileSync(real);
    if (content.subarray(0, POINTER_BINARY_SCAN_BYTES).includes(0)) {
      pointer.unexpanded = 'binary';
      return prompt;
    }
    pointer.expanded = true;
    return prompt + '\n\n[source file: ' + real + ', head of file]\n' + content.toString('utf8').slice(0, POINTER_MAX_EXCERPT_CHARS);
  } catch (error) {
    pointer.unexpanded = error?.code === 'ENOENT' ? 'missing' : 'read-error';
    return prompt;
  }
}

function boundModelRoutingInput(toolInput) {
  const bounded = {};
  for (const key of ['description', 'prompt', 'subagent_type', 'model', 'effort', 'resume']) {
    if (typeof toolInput[key] === 'string') {
      const max = key === 'description' || key === 'prompt' ? MODEL_ROUTING_TEXT_MAX_CHARS : MODEL_ROUTING_METADATA_MAX_CHARS;
      bounded[key] = toolInput[key].slice(0, max);
    }
  }
  if (typeof toolInput.run_in_background === 'boolean') {
    bounded.run_in_background = toolInput.run_in_background;
  }
  return bounded;
}

function recordModelRoutingShadow(toolName, toolInput, updatedToolInput, permissionMode, transcriptPath, directory, sessionId, stateDir, toolUseId, inheritedModel = null, data = undefined) {
  if (toolInput.subagent_type === 'fork' && isJevShadowOptedIn('model-routing', process.env, permissionMode)) {
    recordJevForkSkipRow(data, toolInput, stateDir);
    return;
  }
  const incomingUpdated = updatedToolInput;
  // OMC_JEV_MODEL_ROUTING_MARKER: a `use` line in the prompt pins the model and/or the effort.
  // The marker is the caller's own instruction, so it works whether or not the point is on;
  // Jev is then asked only the questions the marker leaves open.
  const marker = isModelRoutingMarkerEnabled() ? parseModelRoutingMarker(toolInput.prompt) : null;
  const markerHadModel = Boolean(marker?.model);
  if (marker?.model && isForceInheritEnabled() && !resolveTierAliasToSafeModel(marker.model, true)) {
    // A tier alias the provider cannot resolve is not set (the marker then sets no model).
    marker.rejected.push('force-inherit');
    marker.model = undefined;
  }
  const markerApplies = Boolean(marker && (marker.model || marker.effort));
  const jevOptedIn = isJevShadowOptedIn('model-routing', process.env, permissionMode);
  if (!jevOptedIn && !marker) return;

  // Jev judges the task without the marker line, also when the marker's model was refused and
  // still pins the call (the prompt of the call itself keeps the line then).
  const originalInput = boundModelRoutingInput(markerApplies || markerHadModel ? { ...toolInput, prompt: marker.prompt } : toolInput);
  const modifiedInput = boundModelRoutingInput(updatedToolInput || toolInput);
  // A model from the marker counts as the call's model: Jev is asked the open questions
  // about a call whose model is known, whether the call or the marker named it.
  const selectedModel = marker?.model || modifiedInput.model || readAgentDefinitionModel(originalInput.subagent_type);
  const model = isTierAlias(selectedModel) ? selectedModel.toLowerCase() : normalizeToCcAlias(selectedModel);
  const allowedTiers = ['haiku', 'sonnet', 'opus'];
  if (isModelRoutingFableOptinEnabled()) {
    allowedTiers.push('fable');
  }
  const knownTier = allowedTiers.includes(model);
  // A call with no model of its own and no model in a plugin, project or user agent
  // definition is unpinned; only OMC_JEV_MODEL_ROUTING_ALL_AGENTS asks about those.
  const unpinned = !knownTier && isModelRoutingAllAgentsEnabled()
    && isUnpinnedModel(selectedModel || readNativeAgentDefinitionModel(originalInput.subagent_type, directory));
  // With OMC_JEV_MODEL_ROUTING_NAMED_MODELS a call that names a model other than haiku, sonnet
  // or opus (fable, a non-Claude model) is asked about as well, whether or not
  // OMC_JEV_MODEL_ROUTING_FABLE adds fable to the answers. A model from the marker counts as the
  // call's model, as for a known tier, so Jev is asked only the effort question.
  const namedModel = isModelRoutingNamedModelsEnabled()
    ? selectedModel || readNativeAgentDefinitionModel(originalInput.subagent_type, directory)
    : null;
  const named = !knownTier && Boolean(namedModel) && String(namedModel).trim() !== '' && !isUnpinnedModel(namedModel)
    && !['haiku', 'sonnet', 'opus'].includes(isTierAlias(namedModel) ? namedModel.toLowerCase() : normalizeToCcAlias(namedModel));
  if (!knownTier && !unpinned && !named && !marker) return;

  // What the marker settles is not asked: a model leaves the effort question, an effort
  // leaves the model-tier question, both leave no question and no Jev request at all.
  const questions = { ...MODEL_ROUTING_QUESTIONS };
  // A marker model that forceInherit refused still pins a named call: Jev does not replace its model.
  if (marker?.model || (markerHadModel && named)) delete questions['model-tier'];
  if (marker?.effort) delete questions.effort;
  const askJev = jevOptedIn && (knownTier || unpinned || named) && Object.keys(questions).length > 0;

  // No twin tier for a call without a known model: nothing comparable to log.
  const heuristic = knownTier ? model : null;

  let context = {};
  if (askJev && isModelRoutingContextEnabled()) {
    const parentMessage = readParentLastUserMessage(resolveTranscriptPath(transcriptPath, directory), sessionId);
    context = {
      description: originalInput.description || '',
      ...(parentMessage ? { parent_last_user_message: parentMessage } : {}),
    };
  }

  const pointer = isPointerExpandEnabled() ? { expanded: false, unexpanded: null } : undefined;
  const jevResult = !askJev ? undefined : recordJevShadow({
    point: 'model-routing',
    state: {
      tool_name: toolName,
      subagent_type: originalInput.subagent_type || '',
      task: expandTaskPointer(originalInput.prompt || '', pointer, directory),
      ...context,
    },
    questions,
    heuristic,
    permissionMode,
    toolUseId,
    pointer,
  });

  const ensureUpdated = () => {
    if (!updatedToolInput) updatedToolInput = { ...toolInput };
    return updatedToolInput;
  };
  // The model and effort the call had before Jev and the marker touched it (for the log).
  const baseModel = (updatedToolInput || toolInput).model;
  const baseEffort = (updatedToolInput || toolInput).effort;
  // Read lazily and once: the cap is only looked at when an effort is set, and a bad value is reported once.
  let maxEffortValue;
  const maxEffort = () => (maxEffortValue ??= resolveMaxEffort());

  // In active mode, Jev's answers replace the model and effort in the call,
  // explicit values included. Answers are read by question name: the API
  // does not guarantee their order. A missing or malformed answer leaves that
  // field as it was.
  const answers = jevResult && jevResult.mode === 'active' ? jevResult.answers : undefined;
  if (answers && typeof answers === 'object') {
    const jevChoice = choiceOf(answers['model-tier']);
    // With forceInherit a call without a model deliberately inherits the session model,
    // and a tier alias the provider cannot resolve is denied: set the alias on such a call
    // only when it resolves to a provider model.
    // A call that names a model keeps it, and only gets the effort, where the provider is not
    // Claude or forceInherit is on and does not resolve the alias, and where a marker model that
    // forceInherit refused still pins the call.
    const inheritsSessionModel = unpinned && isForceInheritEnabled() && !resolveTierAliasToSafeModel(jevChoice, true);
    const keepsNamedModel = named && (markerHadModel || ((isNonClaudeProviderEnv(true) || isForceInheritEnabled()) && !resolveTierAliasToSafeModel(jevChoice, true, true)));
    const allowedJevChoices = ['haiku', 'sonnet', 'opus'];
    if (isModelRoutingFableOptinEnabled()) {
      allowedJevChoices.push('fable');
    }
    if (jevChoice && allowedJevChoices.includes(jevChoice) && !inheritsSessionModel && !keepsNamedModel) {
      ensureUpdated().model = jevChoice;
    }

    // Only a score answer inside the declared 0-4 range counts; anything else
    // is treated as a missing effort answer.
    const effortAnswer = answers.effort;
    const effortScore = effortAnswer?.type === 'score' ? scoreOf(effortAnswer, 0, 4) : undefined;
    const currentEffort = (updatedToolInput || toolInput).effort;
    if (effortScore !== undefined) {
      ensureUpdated().effort = effortFromScore(effortScore, maxEffort());
    } else if (typeof currentEffort === 'string' && capEffort(currentEffort, maxEffort()) !== currentEffort) {
      ensureUpdated().effort = capEffort(currentEffort, maxEffort());
    }
    // What the agent would have run on without Jev: the call's model, else its definition's.
    // A call that is unpinned (no model on the call or in any definition) runs on the
    // inherited session model, with or without routing.forceInherit: that is the baseline.
    const inheritsSession = Boolean(unpinned && inheritedModel);
    // A concrete model the call or its definition pins stays concrete: its tier alias may
    // resolve to a different version.
    const baselineModel = inheritsSession
      ? inheritedModel
      : knownTier && !isTierAlias(selectedModel) ? selectedModel : knownTier ? model : named ? namedModel : modifiedInput.model;
    // Resolve the baseline effort: the effort the call would run on without Jev, checking
    // explicit call effort, agent definition effort, and inherited session effort in order.
    // Use the original baseEffort saved before any modifications, but resolve inherited values.
    // The always-on cap bounds only an explicit call effort (capExplicitEffort adds none to a
    // call without one), so it is applied to that value before the inherited ones are resolved:
    // an inherited effort stays as it is and a Jev change from it is recorded.
    const explicitEffort = typeof baseEffort === 'string' && isMaxEffortAlwaysEnabled() ? capEffort(baseEffort, maxEffort()) : baseEffort;
    const baselineEffort = explicitEffort || resolveBaselineEffort(undefined, originalInput.subagent_type, directory);
    noteJevRouting({ model: baselineModel, effort: baselineEffort }, updatedToolInput, answers, originalInput.subagent_type, typeof toolInput.name === 'string' && toolInput.name.trim() !== '');
  }

  // The marker wins over the call's own values and over Jev's answers. The effort is still
  // capped by OMC_JEV_MAX_EFFORT; the marker line leaves the prompt the agent receives.
  if (marker) {
    const row = {
      ...(typeof sessionId === 'string' && sessionId ? { session_id: sessionId } : {}),
      subagent_type: originalInput.subagent_type || null,
      marker: marker.line,
    };
    if (marker.rejected.length > 0) row.rejected = marker.rejected;
    if (markerApplies) {
      const target = ensureUpdated();
      row.override = marker.model && marker.effort ? 'both' : marker.model ? 'model' : 'effort';
      if (marker.model) {
        target.model = marker.model;
        row.model = { from: baseModel ?? null, to: marker.model };
      }
      if (marker.effort) {
        const to = capEffort(marker.effort, maxEffort());
        target.effort = to;
        row.effort = { from: baseEffort ?? null, to, ...(to !== marker.effort ? { capped: true, requested: marker.effort } : {}) };
      }
      target.prompt = marker.prompt;
      // OMC_JEV_GUARD_USE_MARKER=1: the delivery guard leaves out the calls a `use` marker decided
      // and finds them in applied.jsonl by a model or effort entry with the source "marker".
      if (String(process.env.OMC_JEV_GUARD_USE_MARKER ?? '').trim() === '1') {
        recordJevApplied('model-routing', {
          subagent_type: row.subagent_type,
          ...(row.model ? { model: { ...row.model, source: 'marker' } } : {}),
          ...(row.effort ? { effort: { ...row.effort, source: 'marker' } } : {}),
        });
      }
    }
    recordModelRoutingOverride(stateDir, row);
    // The applied line of a marker (and its cause) arises only with OMC_JEV_ROW_TELEMETRY: one line per decision,
    // written by flushJevRouting once the output carries the decided values, and it replaces any pending Jev line.
    // A refused marker (`use max`, or a model force-inherit refuses) that sets nothing leaves its own line, unless
    // Jev's answer changed the call: then the marker fields join the Jev line.
    if (isJevRowTelemetryEnabled() && isJevAppliedLogEnabled()) {
      const refusedText = marker.rejected.join(',');
      const jevApplied = pendingJevRouting ?? {};
      if (markerApplies) {
        const cap = maxEffort();
        const teamMember = typeof toolInput.name === 'string' && toolInput.name.trim() !== '';
        const line = {
          override: row.override,
          marker: marker.line,
          ...(refusedText ? { override_rejected: refusedText } : {}),
        };
        let appliedModel;
        let appliedEffort;
        if (marker.model) appliedModel = { from: baseModel ?? null, to: marker.model, source: 'marker' };
        else if (jevApplied.model) appliedModel = { ...jevApplied.model, source: 'jev' };
        else if (baseModel) appliedModel = { from: baseModel, to: baseModel, source: 'explicit' };
        else if (knownTier) appliedModel = { from: null, to: model, source: 'heuristic' };
        if (marker.effort) {
          const to = capEffort(marker.effort, cap);
          appliedEffort = { from: baseEffort ?? null, to, source: 'marker', ...(to !== marker.effort ? { capped: true, requested: marker.effort } : {}) };
        } else if (jevApplied.effort) appliedEffort = { ...jevApplied.effort, source: 'jev' };
        else if (typeof baseEffort === 'string') appliedEffort = { from: baseEffort, to: baseEffort, source: 'explicit' };
        if (appliedEffort && teamMember) appliedEffort.delivered = 'unknown-team-member';
        pendingJevRouting = {
          subagent_type: originalInput.subagent_type || null,
          cause: JEV_APPLIED_CAUSES.marker,
          markerLine: line,
          ...(appliedModel ? { model: appliedModel } : {}),
          ...(appliedEffort ? { effort: appliedEffort } : {}),
          fallbackLogDir: join(stateDir, 'jev'),
        };
      } else if (refusedText) {
        const refusedLine = { marker: marker.line, override_rejected: refusedText };
        if (pendingJevRouting) {
          pendingJevRouting.refusedLine = refusedLine;
        } else {
          recordJevApplied(
            'model-routing',
            { subagent_type: originalInput.subagent_type || null, cause: JEV_APPLIED_CAUSES.marker, ...refusedLine },
            undefined,
            {},
            join(stateDir, 'jev'),
          );
        }
      }
    }
  }

  // A copy of the call's input that no answer and no marker changed is not sent back: an
  // updatedInput identical to the input would only make Claude Code replace the call with itself.
  if (updatedToolInput && updatedToolInput !== incomingUpdated) {
    const keys = new Set([...Object.keys(toolInput), ...Object.keys(updatedToolInput)]);
    const unchanged = [...keys].every((key) => JSON.stringify(toolInput[key]) === JSON.stringify(updatedToolInput[key]));
    if (unchanged) return incomingUpdated;
  }
  return updatedToolInput;
}

// OMC_JEV_APPLIED_LOG: what Jev's active answers set on a Task/Agent call,
// against what the agent would have run on without them (the call's model,
// else the one its definition names). The applied.jsonl line is written only
// once the hook output carries those values in updatedInput
// (emitPreToolUseOutput), so a call that a later check denies, or a value that
// other code replaced, leaves no line. An effort lowered by OMC_JEV_MAX_EFFORT
// alone is the cap's doing, not Jev's, and is not recorded.
let pendingJevRouting;

// OMC_JEV_ROW_TELEMETRY: the closed list of values of the `cause` field of a model-routing applied.jsonl line.
// Today the hook writes `jev` (the answer decided) and `marker` (the `use` marker decided); `breaker` and
// `no-answer` are reserved for later rows.
const JEV_APPLIED_CAUSES = { jev: 'jev', marker: 'marker', breaker: 'breaker', noAnswer: 'no-answer' };

function noteJevRouting(before, updated, answers, subagentType, teamMember = false) {
  pendingJevRouting = undefined;
  if (!updated || !isJevAppliedLogEnabled()) return;
  const applied = {};
  const choice = choiceOf(answers['model-tier']);
  // Compare the models the call actually runs on: a tier alias that resolves to the baseline's
  // concrete model changes nothing, and one that resolves to another version does.
  // The tier default the alias selects, like src/config/models.ts resolveTierModelFromEnv: the first
  // set variable, or the built-in default if no variable is set.
  const routedModel = (id) => {
    if (!isTierAlias(id)) return id;
    const tier = id.toLowerCase();
    // Check environment variables first
    const envValue = (TIER_TO_DEFAULT_ENV_KEYS_FOR_APPLIED_LOG[tier] ?? []).map((key) => (process.env[key] || '').trim()).find(Boolean);
    if (envValue) return envValue;
    // Fall back to built-in default if no env variable is set
    return BUILTIN_TIER_MODEL_DEFAULTS[tier] || id;
  };
  if (choice !== undefined && updated.model === choice && routedModel(updated.model) !== routedModel(before.model)) {
    applied.model = { from: before.model ?? null, to: updated.model };
  }
  const score = answers.effort?.type === 'score' ? scoreOf(answers.effort, 0, 4) : undefined;
  if (score !== undefined && updated.effort !== before.effort) {
    // The confidence of the effort answer (0-1, else null). A call with a name is a team member:
    // Claude Code may not apply a spawn-time effort to it, so the line says the delivery is unknown.
    const confidence = answers.effort.confidence;
    applied.effort = {
      from: before.effort ?? null,
      to: updated.effort,
      score,
      confidence: typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? confidence : null,
      ...(teamMember ? { delivered: 'unknown-team-member' } : {}),
    };
  }
  if (applied.model || applied.effort) pendingJevRouting = { subagent_type: subagentType || null, ...applied };
}

function flushJevRouting(output) {
  const pending = pendingJevRouting;
  if (!pending) return;
  pendingJevRouting = undefined;
  try {
    const sent = output?.hookSpecificOutput?.updatedInput;
    if (!sent || typeof sent !== 'object') return;
    const { subagent_type, model, effort, cause, refusedLine, markerLine, fallbackLogDir } = pending;
    const telemetry = isJevRowTelemetryEnabled();
    if (markerLine) {
      // A marker line is written whole, but only when every value the marker or Jev decided is in the
      // output; values the call already had (explicit) or the agent definition gives (heuristic) are listed, not required.
      const decided = (entry) => entry && entry.source !== 'explicit' && entry.source !== 'heuristic';
      if ((decided(model) && sent.model !== model.to) || (decided(effort) && sent.effort !== effort.to)) return;
      recordJevApplied('model-routing', { subagent_type, cause, ...markerLine, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, undefined, {}, fallbackLogDir);
      return;
    }
    const carried = {
      ...(model && sent.model === model.to ? { model } : {}),
      ...(effort && sent.effort === effort.to ? { effort } : {}),
    };
    if (carried.model || carried.effort) {
      recordJevApplied('model-routing', { subagent_type, ...carried, ...(telemetry ? { cause: cause ?? JEV_APPLIED_CAUSES.jev, ...(refusedLine ?? {}) } : {}) }, undefined, {});
    }
  } catch {
    // The applied log is advisory: it must never cost the hook its output.
  }
}

function generateSlopWarning(data, toolName) {
  const toolInput = data.toolInput || data.tool_input || {};
  const promptLikeFields = {
    prompt: data.prompt,
    userPrompt: data.userPrompt,
    user_prompt: data.user_prompt,
    message: data.message,
  };
  const inspectedText = collectStringValues(toolInput)
    .concat(collectStringValues(promptLikeFields))
    .join('\n');
  if (!shouldWarnForSlopFallbackLanguage(data, toolName, inspectedText)) return '';

  return '[SLOP WARNING] Detected fallback/workaround language in this tool input. ' +
    'Do not make potential slop: avoid ad-hoc fallback layers, workaround shims, or environment-specific patches unless explicitly justified. ' +
    'For architecture concerns, consult the architect for a concrete design first. ' +
    'If this seems environment-specific, ask the user to confirm constraints before proceeding.';
}

function combineHookMessages(...messages) {
  return messages.filter(Boolean).join('\n\n');
}


const ADVISORY_THROTTLE_STATE_FILE = 'pre-tool-advisory-throttle.json';
const ADVISORY_THROTTLE_MAX_ENTRIES = 100;
const ADVISORY_THROTTLE_DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const ADVISORY_THROTTLE_MIN_PRUNE_WINDOW_MS = 60 * 60 * 1000;

function getAdvisoryThrottleCooldownMs() {
  const raw = process.env.OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS;
  if (raw == null || !/^\d+$/.test(raw.trim())) return ADVISORY_THROTTLE_DEFAULT_COOLDOWN_MS;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : ADVISORY_THROTTLE_DEFAULT_COOLDOWN_MS;
}

function getAdvisoryThrottleNowMs() {
  const raw = process.env.OMC_PRE_TOOL_ADVISORY_NOW_MS;
  if (raw != null && raw !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function getAdvisoryThrottlePath(stateDir, sessionId) {
  const safeSessionId = isValidSessionId(sessionId) ? sessionId : '';
  return safeSessionId
    ? join(stateDir, 'sessions', safeSessionId, ADVISORY_THROTTLE_STATE_FILE)
    : join(stateDir, ADVISORY_THROTTLE_STATE_FILE);
}

function advisoryThrottleKey(message) {
  return createHash('sha256').update(message).digest('hex');
}

function normalizeAdvisoryThrottleState(state) {
  if (!state || typeof state !== 'object' || !state.entries || typeof state.entries !== 'object') {
    return { version: 1, entries: {} };
  }
  return { ...state, version: 1, entries: state.entries };
}

function pruneAdvisoryThrottleEntries(entries, nowMs, cooldownMs) {
  const pruneWindowMs = Math.max(cooldownMs * 2, ADVISORY_THROTTLE_MIN_PRUNE_WINDOW_MS);
  const freshEntries = Object.entries(entries)
    .filter(([, entry]) => {
      const last = Number(entry?.last_emitted_at_ms);
      return Number.isFinite(last) && last <= nowMs && nowMs - last <= pruneWindowMs;
    })
    .sort(([, a], [, b]) => Number(b?.last_emitted_at_ms || 0) - Number(a?.last_emitted_at_ms || 0))
    .slice(0, ADVISORY_THROTTLE_MAX_ENTRIES);
  return Object.fromEntries(freshEntries);
}

function shouldEmitAdvisoryMessage(stateDir, sessionId, message) {
  const cooldownMs = getAdvisoryThrottleCooldownMs();
  if (!message || cooldownMs <= 0) return true;

  const nowMs = getAdvisoryThrottleNowMs();
  const throttlePath = getAdvisoryThrottlePath(stateDir, sessionId);
  const key = advisoryThrottleKey(message);

  try {
    const state = normalizeAdvisoryThrottleState(readJsonFile(throttlePath));
    state.entries = pruneAdvisoryThrottleEntries(state.entries, nowMs, cooldownMs);

    const previous = state.entries[key];
    const previousMs = Number(previous?.last_emitted_at_ms);
    const shouldEmit = !Number.isFinite(previousMs) || previousMs > nowMs || nowMs - previousMs >= cooldownMs;

    if (shouldEmit) {
      state.entries[key] = {
        last_emitted_at_ms: nowMs,
        message,
      };
      state.entries = pruneAdvisoryThrottleEntries(state.entries, nowMs, cooldownMs);
      state.updated_at = new Date(nowMs).toISOString();
      mkdirSync(dirname(throttlePath), { recursive: true });
      atomicWriteFileSync(throttlePath, JSON.stringify(state, null, 2));
    }

    return shouldEmit;
  } catch {
    // Fail open: advisory throttling must never silence safety output because
    // state IO failed. The hook may repeat a nudge rather than risk hiding it.
    return true;
  }
}

const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const MODE_STATE_FILES = [
  'autopilot-state.json',
  'ultrapilot-state.json',
  'ralph-state.json',
  'ultragoal-state.json',
  'pipeline-state.json',
  'team-state.json',
  'omc-teams-state.json',
];
const QUIET_LEVEL = getQuietLevel();
const BUILT_IN_TASK_LIST_TOOL_NAMES = new Set([
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'TaskOutput',
  'TaskStop',
]);

function getQuietLevel() {
  const parsed = Number.parseInt(process.env.OMC_QUIET || '0', 10);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, parsed);
}

/**
 * Resolve the .omc root directory for a given starting directory.
 *
 * Resolution order (mirrors src/lib/worktree-paths.ts getOmcRoot):
 *   1) OMC_STATE_DIR env — log a warning and fall through (full project-id
 *      derivation lives in the TS layer; use resolveOmcStateRoot() for async
 *      TS-backed OMC_STATE_DIR support in main()).
 *   2) Walk up from startDir looking for a .omc-workspace marker file.
 *      The first directory containing that file is the workspace anchor.
 *   3) git rev-parse --show-toplevel from startDir.
 *   4) Fallback to startDir itself.
 *
 * @param {string} startDir - Directory to resolve from (usually cwd from hook payload)
 * @returns {string} Absolute path to the .omc root directory
 */
function resolveOmcRoot(startDir) {
  const dir = startDir || process.cwd();

  // 1) OMC_STATE_DIR: full project-id derivation is TS-only; warn and fall through.
  if (process.env.OMC_STATE_DIR) {
    process.stderr.write(
      '[omc] OMC_STATE_DIR is set; resolveOmcRoot() falling through to workspace-marker ' +
      'resolution. Use resolveOmcStateRoot() for full OMC_STATE_DIR support.\n'
    );
  }

  // 2) The .omc-workspace marker, found by the shared walk that stops at $HOME before it tests a marker
  const workspaceRoot = findWorkspaceRoot(dir);
  if (workspaceRoot) return join(workspaceRoot, '.omc');

  // 3) git rev-parse --show-toplevel
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
    if (top) return join(top, '.omc');
  } catch {
    // not in a git repo — fall through
  }

  // 4) Fallback to startDir
  return join(dir, '.omc');
}


/**
 * Resolve transcript path in worktree environments.
 * Mirrors logic used by context safety/guard hooks.
 */
function resolveTranscriptPath(transcriptPath, cwd) {
  if (!transcriptPath) return transcriptPath;
  try {
    if (existsSync(transcriptPath)) return transcriptPath;
  } catch { /* fallthrough */ }

  const worktreePattern = /--claude-worktrees-[^/\\]+/;
  if (worktreePattern.test(transcriptPath)) {
    const resolvedPath = transcriptPath.replace(worktreePattern, '');
    try {
      if (existsSync(resolvedPath)) return resolvedPath;
    } catch { /* fallthrough */ }
  }

  const effectiveCwd = cwd || process.cwd();
  try {
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: effectiveCwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();

    const absoluteCommonDir = resolve(effectiveCwd, gitCommonDir);
    const mainRepoRoot = dirname(absoluteCommonDir);

    const worktreeTop = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: effectiveCwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();

    if (mainRepoRoot !== worktreeTop) {
      const sessionFile = basename(transcriptPath);
      if (sessionFile) {
        const configDir = getClaudeConfigDir();
        const projectsDir = join(configDir, 'projects');
        if (existsSync(projectsDir)) {
          const encodedMain = encodeProjectPath(mainRepoRoot);
          const resolvedPath = join(projectsDir, encodedMain, sessionFile);
          try {
            if (existsSync(resolvedPath)) return resolvedPath;
          } catch { /* fallthrough */ }
        }
      }
    }
  } catch { /* best-effort fallback */ }

  return transcriptPath;
}

// Simple JSON field extraction
function extractJsonField(input, field, defaultValue = '') {
  try {
    const data = JSON.parse(input);
    return data[field] ?? defaultValue;
  } catch {
    // Fallback regex extraction
    const match = input.match(new RegExp(`"${field}"\\s*:\\s*"([^"]*)"`, 'i'));
    return match ? match[1] : defaultValue;
  }
}

// Get agent tracking info from state file.
// Path resolution is owned by the canonical resolveSessionStatePathsForHook()
// helper (validation/migration-aware, session-scoped-first read with legacy
// fallback), so this reader cannot drift from the other OmC consumers again.
// Issue #3732: the pre-fix manual path construction read legacy-only while
// post-tool-verifier::getAgentCompletionSummary read session-scoped first,
// producing contradicting agent counts for the same session.
//
// Name note: the canonical resolver normalizes `subagent-tracking` to
// `<stateDir>/sessions/<sid>/subagent-tracking-state.json` (Wave-A layout) with
// read fallback to `<stateDir>/subagent-tracking-state.json`. When the
// session-scoped file exists but is malformed, the canonical legacy file for
// the same name is probed explicitly (never skipped). The pre-Wave-A legacy
// file was plain `subagent-tracking.json` (still read by
// session-end/post-tool-verifier and written by pre-Wave-A installs), so after
// the canonical probe finds nothing the plain legacy filename is read
// directly. When no sessionId is observable only the two legacy filenames are
// probed.
async function getAgentTrackingInfo(stateDir, directory, sessionId = '') {
  // The session id arrives from the hook payload and is influenceable, so it
  // is validated against the canonical allowlist BEFORE any scoped resolution.
  // An invalid id must skip every session-scoped candidate and only probe the
  // safe legacy roots: the canonical resolver would throw on it, and the
  // unvalidated path would let a payload like `../evil` escape the sessions
  // directory and read unrelated state (issue #3732 review).
  const safeSessionId = isValidSessionId(sessionId) ? sessionId : '';
  const candidates = [];
  try {
    // Session-scoped effective read for the canonical state name (scoped-first
    // with canonical-legacy read fallback).
    const { readPath } = await resolveSessionStatePathsForHook(directory, 'subagent-tracking', safeSessionId || undefined);
    candidates.push(readPath);
    // Explicit canonical legacy read: when the session-scoped file exists but
    // is malformed the effective read above points at it, and without this
    // probe the valid <stateDir>/subagent-tracking-state.json would be
    // silently skipped. The canonical legacy file is probed even when no
    // session id is observable (issue #3732 review). Both reads stay owned by
    // the canonical resolver — never the suffixed `subagent-tracking.json`
    // state name, which the resolver would corrupt into `-state.json`.
    const legacy = await resolveSessionStatePathsForHook(directory, 'subagent-tracking', undefined);
    if (legacy.readPath !== readPath) candidates.push(legacy.readPath);
  } catch {}
  // Pre-Wave-A legacy filename, read directly (outside the canonical naming
  // scheme) so old installs keep working. resolveSessionStatePathsForHook
  // appends `-state.json`, which would corrupt a name that already ends in
  // `.json`, hence the direct join here under the resolved state root.
  candidates.push(join(stateDir, 'subagent-tracking.json'));

  for (const trackingFile of candidates) {
    const data = readJsonFile(trackingFile);
    // Shape-validate per candidate: a parseable file with a non-array `agents`
    // field is a malformed candidate, never a reason to abort the whole hook
    // (which would drop the spawn advisory and any configured model injection).
    // Skip it and continue with the next canonical/legacy candidate.
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.agents)) {
      continue;
    }
    const running = data.agents.filter(a => a && typeof a === 'object' && a.status === 'running').length;
    return { running, total: data.total_spawned || 0 };
  }
  return { running: 0, total: 0 };
}

// Get todo status. With OMC_TASK_LIST=1 and a list for the calling agent (agent_id, else the main thread) the counts come from
// that list only; otherwise from project-local todos only.
async function getTodoStatus(directory, data) {
  if (process.env.OMC_TASK_LIST === '1' && isValidSessionId(data?.session_id)) {
    const lib = await import('./lib/jev-task-list.mjs');
    const record = lib.readList(data.session_id, lib.agentKey(data), await lib.hookEnv(data));
    if (record) {
      const pending = record.items.filter(item => item.status === 'pending').length;
      const inProgress = record.items.filter(item => item.status === 'in_progress').length;
      return pending + inProgress > 0 ? `[${inProgress} active, ${pending} pending] ` : '';
    }
  }

  let pending = 0;
  let inProgress = 0;

  // Check project-local todos
  const omcRoot = await resolveOmcStateRoot(directory);
  const localPaths = [
    join(omcRoot, 'todos.json'),
    join(directory, '.claude', 'todos.json')
  ];

  for (const todoFile of localPaths) {
    if (existsSync(todoFile)) {
      try {
        const content = readFileSync(todoFile, 'utf-8');
        const data = JSON.parse(content);
        const todos = data.todos || data;
        if (Array.isArray(todos)) {
          pending += todos.filter(t => t.status === 'pending').length;
          inProgress += todos.filter(t => t.status === 'in_progress').length;
        }
      } catch {
        // Ignore errors
      }
    }
  }

  // NOTE: We intentionally do NOT scan the global
  // [$CLAUDE_CONFIG_DIR|~/.claude]/todos/ directory.
  // That directory accumulates todo files from ALL past sessions across all
  // projects, causing phantom task counts in fresh sessions (see issue #354).

  if (pending + inProgress > 0) {
    return `[${inProgress} active, ${pending} pending] `;
  }

  return '';
}

// omc_info (opt-in group info) reads the permission mode of the session from this file. The switch is read from the hook's
// own environment; a group named in OMC_DISABLE_TOOLS stays off, as in the server.
const PERMISSION_MODE_FILE = 'permission-mode.json';

function isInfoGroupOn() {
  const names = (value) => (value || '').split(',').map((name) => name.trim().toLowerCase());
  return names(process.env.OMC_ENABLE_TOOLS).includes('info') && !names(process.env.OMC_DISABLE_TOOLS).includes('info');
}

// The record is advisory: a failed write keeps the previous value and never blocks the tool call.
async function recordPermissionMode(directory, sessionId, permissionMode) {
  try {
    const { writePath } = await resolveSessionStatePathsForHook(directory, 'permission', sessionId, { fileName: PERMISSION_MODE_FILE });
    let recorded = null;
    try { recorded = JSON.parse(readFileSync(writePath, 'utf8')).permission_mode; } catch { /* no record yet */ }
    if (recorded === permissionMode) return;
    const { atomicWriteFileSync } = await import('./lib/atomic-write.mjs');
    atomicWriteFileSync(writePath, `${JSON.stringify({ permission_mode: permissionMode })}\n`);
  } catch { /* advisory only */ }
}

function isValidSessionId(sessionId) {
  return typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId);
}

function readJsonFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

const STATE_STALE_MS = 2 * 60 * 60 * 1000;
const ULTRAGOAL_TERMINAL_PHASES = new Set([
  'complete',
  'completed',
  'done',
  'all-done',
  'all_done',
  'failed',
  'cancelled',
  'canceled',
  'aborted',
]);

const AWAITING_CONFIRMATION_TTL_MS = 2 * 60 * 1000;

function isAwaitingConfirmation(state) {
  if (!state || state.awaiting_confirmation !== true) return false;

  const preferred = state.awaiting_confirmation_set_at;
  const timestamp = typeof preferred === 'string' && preferred.trim()
    ? preferred
    : typeof state.started_at === 'string' && state.started_at.trim()
      ? state.started_at
      : null;
  if (!timestamp) return false;

  const timestampMs = new Date(timestamp).getTime();
  const ageMs = Date.now() - timestampMs;
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < AWAITING_CONFIRMATION_TTL_MS;
}


function isStaleModeState(state) {
  if (!state || typeof state !== 'object') return true;
  const timestamps = [state.last_checked_at, state.updated_at, state.started_at]
    .filter(value => typeof value === 'string' && value.length > 0)
    .map(value => new Date(value).getTime())
    .filter(value => Number.isFinite(value));
  if (timestamps.length === 0) return true;
  return Date.now() - Math.max(...timestamps) > STATE_STALE_MS;
}

function normalizeText(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

function normalizePhase(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().toLowerCase() : '';
}

// omcRoot is the state root the hook resolved (resolveOmcStateRoot), the same root the Stop hook reads the plan from.
function isUltragoalTerminalState(state, omcRoot) {
  if (!state || typeof state !== 'object') return true;
  if (state.active === false) return true;
  if (typeof state.completed_at === 'string' && state.completed_at.length > 0) return true;
  if (state.all_done === true || state.done === true) return true;

  const phase = normalizePhase(state.current_phase ?? state.phase ?? state.status);
  if (phase && ULTRAGOAL_TERMINAL_PHASES.has(phase)) return true;

  // Plan-aware judgement with OMC_JEV_STOP_PROGRESS=1 or when the state names a plan (the same rule as the Stop hook);
  // otherwise the legacy goals.json decides, as before.
  const planAware = isDenialSwitchOn('OMC_JEV_STOP_PROGRESS') || hasPlanId(state.plan_id);
  const planDir = planAware ? ultragoalPlanDir(omcRoot, state.plan_id) : join(omcRoot, 'ultragoal');
  return ultragoalPlanTerminal(readJsonFile(join(planDir, 'goals.json')), planAware);
}

function readSessionModeState(stateDir, mode, sessionId) {
  const filename = `${mode}-state.json`;
  const safeSessionId = isValidSessionId(sessionId) ? sessionId : '';
  const candidates = safeSessionId
    ? [join(stateDir, 'sessions', safeSessionId, filename), join(stateDir, filename)]
    : [join(stateDir, filename)];
  for (const statePath of candidates) {
    const state = readJsonFile(statePath);
    if (!state) continue;
    if (safeSessionId && state.session_id && state.session_id !== safeSessionId) continue;
    return { state, path: statePath };
  }
  return { state: null, path: '' };
}

function getExpectedUltragoalObjective(state, omcRoot) {
  const candidates = [
    state?.claude_goal_objective,
    state?.claudeGoalObjective,
    state?.codex_objective,
    state?.codexObjective,
    state?.goal_objective,
    state?.goalObjective,
    state?.objective,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }

  const plan = readJsonFile(join(omcRoot, 'ultragoal', 'goals.json'));
  if (typeof plan?.claudeObjective === 'string' && plan.claudeObjective.trim()) return plan.claudeObjective.trim();
  if (typeof plan?.aggregateCompletion?.objective === 'string' && plan.aggregateCompletion.objective.trim()) {
    return plan.aggregateCompletion.objective.trim();
  }
  const activeGoal = Array.isArray(plan?.goals) ? plan.goals.find(goal => goal?.status === 'in_progress') : null;
  if (typeof activeGoal?.objective === 'string' && activeGoal.objective.trim()) return activeGoal.objective.trim();
  return '';
}

// Upper bound on the transcript we are willing to read on every tool call.
const MAX_TRANSCRIPT_BYTES = 25 * 1024 * 1024;
// Set by readBoundedTranscript when a transcript is over the bound (only with OMC_JEV_HANDOFF=1), so that a size overflow
// can be told apart from a missing or empty file (both return null).
let transcriptOverLimit = false;
// The authoritative `/goal` signal is the slash-command *invocation* record, not the
// `<local-command-stdout>` display echo (which Claude Code also emits for ordinary
// user-typed/pasted prompts, so display text is spoofable). A real record looks like
// `<command-name>/goal</command-name> ... <command-args>OBJECTIVE</command-args>`.
const GOAL_COMMAND_MARKER = /<command-name>\s*\/goal\s*<\/command-name>/;
const GOAL_COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
// Any line that plausibly carries `/goal` state — intentionally broad (matches even
// truncated markers) so a malformed goal-bearing record fails closed instead of
// silently keeping a stale goal active.
const GOAL_BEARING_HINT = /\/goal|Goal set|Goal cleared|local-command-stdout/;

// Read a bounded regular file without following symlinks and without a stat->open race:
// reject symlinks via lstat, then stat the open fd (fstat) and read through that same fd.
function readBoundedTranscript(path) {
  let linkStat;
  try {
    linkStat = lstatSync(path);
  } catch {
    return null;
  }
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) return null;

  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;
    if (stat.size > MAX_TRANSCRIPT_BYTES) {
      if (isDenialSwitchOn('OMC_JEV_HANDOFF')) transcriptOverLimit = true;
      return null;
    }
    const buffer = Buffer.allocUnsafe(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = readSync(fd, buffer, read, stat.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return buffer.toString('utf-8', 0, read);
  } catch {
    return null;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

// Transcript size by statSync only, no reading; only the session's own transcript (`<sessionId>.jsonl`) of a main
// session (no agent_id), the same binding as in extractGoalFromTranscript.
function handoffTranscriptSize(data, directory, sessionId) {
  try {
    if (data.agent_id || data.agentId || !sessionId) return null;
    const path = resolveTranscriptPath(data.transcript_path ?? data.transcriptPath, directory);
    if (!path || typeof path !== 'string') return null;
    if (basename(path).replace(/\.jsonl$/i, '') !== sessionId) return null;
    return statSync(path).size;
  } catch { return null; }
}

// Recover the active Claude `/goal` from the session transcript.
//
// Claude Code does not expose live `/goal` state to hooks (the PreToolUse payload
// carries none of the goal fields read below), but every hook receives
// `transcript_path`, where a `/goal` invocation is recorded as a command record.
// Reading it lets the guard observe a goal the user actually set instead of denying
// forever (issue #3341) — without trusting arbitrary transcript text.
//
// Authorization boundary (PR review on #3465/#3466):
// - resolve worktree-encoded paths via the shared resolver, then require the file to be
//   the active session's own transcript (`<sessionId>.jsonl`);
// - read a bounded, non-symlink regular file through a stable fd;
// - trust only command-originated `/goal` records (`<command-name>/goal</command-name>`),
//   never `<local-command-stdout>` display text;
// - apply set/clear strictly in order (last-event-wins) and fail closed if any
//   goal-bearing record is malformed.
function extractGoalFromTranscript(rawTranscriptPath, sessionId, cwd) {
  if (typeof rawTranscriptPath !== 'string' || !rawTranscriptPath) return null;
  if (typeof sessionId !== 'string' || !sessionId) return null;

  const resolved = resolveTranscriptPath(rawTranscriptPath, cwd);
  if (typeof resolved !== 'string' || !resolved) return null;
  // Bind to the active session; Claude Code names the transcript `<sessionId>.jsonl`.
  if (basename(resolved).replace(/\.jsonl$/i, '') !== sessionId) return null;

  const content = readBoundedTranscript(resolved);
  if (content === null) return null;

  let objective = '';
  for (const line of content.split('\n')) {
    if (!line || !GOAL_BEARING_HINT.test(line)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return null; // fail closed: a malformed goal-bearing record invalidates recovery
    }
    if (entry?.type !== 'user') continue;
    const message = entry.message;
    if (!message || message.role !== 'user' || typeof message.content !== 'string') continue;
    // Trust only command-originated `/goal` records, not display stdout text.
    if (!GOAL_COMMAND_MARKER.test(message.content)) continue;
    const argsMatch = message.content.match(GOAL_COMMAND_ARGS);
    const args = argsMatch ? argsMatch[1].trim() : '';
    // `/goal clear` (or empty args) clears; any other args are the objective.
    objective = args === '' || args.toLowerCase() === 'clear' ? '' : args;
  }

  if (!objective) return null;
  return { objective, status: 'active' };
}

function extractClaudeGoalSnapshot(data, sessionId, cwd) {
  const candidates = [
    data.goal,
    data.claude_goal,
    data.claudeGoal,
    data.goal_state,
    data.goalState,
    data.codex_goal,
    data.codexGoal,
    data.context?.goal,
    data.context?.claude_goal,
  ];
  for (const candidate of candidates) {
    const goal = candidate?.goal && typeof candidate.goal === 'object' ? candidate.goal : candidate;
    if (goal && typeof goal === 'object') {
      const objective = goal.objective ?? goal.condition ?? goal.prompt ?? goal.description;
      const status = goal.status ?? goal.state;
      if (typeof objective === 'string' || typeof status === 'string') {
        return { objective: typeof objective === 'string' ? objective : '', status: typeof status === 'string' ? status : '' };
      }
    }
  }
  // Runtime injected no goal field (the standard Claude Code case): fall back to the
  // transcript, the only place a hook can observe an active `/goal`.
  return extractGoalFromTranscript(data.transcript_path ?? data.transcriptPath, sessionId, cwd);
}

const CANCEL_CLI_SUBCOMMAND_PATTERN = /^(?:state\s+(?:clear|read|write|list-active|get-status)|cancel)(?:\s|$)/;
const ULTRAGOAL_CLI_SUBCOMMAND_PATTERN = /^ultragoal\s+(?:create(?:-goals)?|complete(?:-goals)?|next|start-next|status|checkpoint|record-review-blockers|record-user-blocker|add-goal|list-plans|steer|classify-blocker)(?:\s|$)/;

function isCancelSkillBootstrapTool(toolName, toolInput) {
  const skillName = extractSkillName(toolInput);
  if (toolName === 'Skill' && skillName === 'cancel') return true;
  if (toolName === 'ToolSearch') return true;

  if (toolName === 'Read') {
    const filePath = typeof toolInput.file_path === 'string'
      ? toolInput.file_path
      : typeof toolInput.path === 'string'
        ? toolInput.path
        : '';
    const normalized = filePath.replace(/\\/g, '/');
    if (/(?:^|\/)(?:skills|skill-bodies)\/cancel\/SKILL\.md$/i.test(normalized)) return true;
  }

  if (/state_(?:clear|read|write|list_active|get_status)$/i.test(toolName)) return true;
  if (/^mcp__.*__state_(?:clear|read|write|list_active|get_status)$/i.test(toolName)) return true;

  if (toolName !== 'Bash') return false;
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  // PATH commands may use the plugin's .js filename; node/nodejs is restricted
  // to that exact entrypoint basename so arbitrary scripts remain denied.
  return matchesOmcCliSubcommand(command, CANCEL_CLI_SUBCOMMAND_PATTERN);
}

function isUltragoalBootstrapTool(toolName, toolInput) {
  if (toolName === 'Skill' && extractSkillName(toolInput) === 'ultragoal') return true;
  if (toolName !== 'Bash') return false;
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  return matchesOmcCliSubcommand(command, ULTRAGOAL_CLI_SUBCOMMAND_PATTERN);
}

// The ultragoal state of the session while a run is active in this project, otherwise null. A state awaiting the user's
// confirmation is not an active run.
function activeUltragoalState(stateDir, directory, sessionId) {
  const { state, path } = readSessionModeState(stateDir, 'ultragoal', sessionId);
  if (!state?.active) return null;
  // The shared ultragoal state without session_id names no session, so it is not this session's run.
  if (!state.session_id && isValidSessionId(sessionId) && path === join(stateDir, 'ultragoal-state.json')) return null;
  if (isStaleModeState(state)) return null;
  if (state.project_path && !sameWorktreeRoot(String(state.project_path), directory)) return null;
  if (isUltragoalTerminalState(state, dirname(stateDir))) return null;
  if (isAwaitingConfirmation(state)) return null;
  return state;
}

function evaluateUltragoalPreToolEnforcement(stateDir, directory, sessionId, data) {
  transcriptOverLimit = false; // set again by readBoundedTranscript when the transcript is over the bound
  if (process.env.ALLOW_ULTRAGOAL_WITHOUT_GOAL === '1') return null;
  const toolName = data.tool_name || data.toolName || '';
  const toolInput = data.toolInput || data.tool_input || {};
  if (isUltragoalBootstrapTool(toolName, toolInput)) return null;
  if (isCancelSkillBootstrapTool(toolName, toolInput)) return null;
  const state = activeUltragoalState(stateDir, directory, sessionId);
  if (!state) return null;

  const expected = getExpectedUltragoalObjective(state, dirname(stateDir));
  const actual = extractClaudeGoalSnapshot(data, sessionId, directory);
  // With the text cleaning switch on the deny reason shows the expected objective cleaned and not cut, so the objectives are
  // compared in their cleaned form: a goal typed from that text matches an expected objective that contains a removed character.
  const comparable = (value) => normalizeText(contextText && typeof value === 'string' ? contextText.cleanHostText(value, Infinity) : value);
  const actualObjective = comparable(actual?.objective);
  const expectedObjective = comparable(expected);
  const status = normalizePhase(actual?.status);
  const objectiveMatches = Boolean(actualObjective && expectedObjective && actualObjective === expectedObjective);
  const activeStatus = status === '' || status === 'active' || status === 'in_progress' || status === 'running';

  // #3341: Claude Code does not expose live `/goal` state to a PreToolUse hook, so
  // `actual` may be recovered from the session transcript (see extractGoalFromTranscript)
  // in addition to the payload. Objective/status matching semantics are otherwise
  // unchanged: an explicit or recovered goal must match the expected ultragoal objective
  // (or the expected objective must be unseeded). Denying when no active goal is
  // observable at all is preserved below, so the guard stays meaningful.
  if (!expectedObjective && actualObjective && activeStatus) return null;
  if (objectiveMatches && activeStatus) return null;

  const mismatch = actualObjective
    ? `current Claude /goal appears unrelated: "${contextText ? contextText.cleanHostText(actual.objective) : actual.objective}".`
    : 'no active Claude /goal snapshot was visible to the hook.';
  // The expected objective is a value that the model has to give back in full, so the bound on the output does not cut it.
  const expectedText = contextText ? contextText.cleanHostText(expected, Infinity) : expected;
  if (contextText && expectedText) wholeTexts.push(expectedText);
  if (!isDenialSwitchOn('OMC_JEV_DENIAL_TEXTS')) {
    return `[ULTRAGOAL /GOAL REQUIRED] Active ultragoal state requires the matching Claude /goal before tools run; ${mismatch} Activate /goal with the ultragoal objective, or set ALLOW_ULTRAGOAL_WITHOUT_GOAL=1 to bypass this guard intentionally. Expected objective: ${expectedText || '<record one in ultragoal-state.json or .omc/ultragoal/goals.json>'}`;
  }
  return `[ULTRAGOAL /GOAL REQUIRED] Active ultragoal state requires the matching Claude /goal before tools run; ${mismatch} Expected objective: ${expectedText || '<record one in ultragoal-state.json or .omc/ultragoal/goals.json>'}. End this step without the call: end your turn with a line \`BLOCKED: <reason, at least 20 characters>\`.`;
}

const ULTRAGOAL_ASK_GUARD_MARK = 'ultragoal-ask-guard.json';

// Opt-in (OMC_ULTRAGOAL_ASK_GUARD=1): during an active ultragoal run the main session does not ask the user. A question passes when
// the state awaits confirmation (activeUltragoalState gives no state then), or when a recorded blocker admits it: the
// `omc ultragoal record-user-blocker` call leaves the mark (post-tool-verifier.mjs), which admits one question and is then removed.
// A refusal happens only with OMC_JEV_STOP_PROGRESS=1 (the Stop release it is paired with). Without it the question passes and
// the refusal is logged as `would-deny` in the journal.
function evaluateUltragoalAskGuard(stateDir, directory, sessionId, data) {
  if (!isDenialSwitchOn('OMC_ULTRAGOAL_ASK_GUARD')) return null;
  const toolName = data.tool_name || data.toolName || '';
  if (toolName !== 'AskUserQuestion') return null;
  if (!isValidSessionId(sessionId)) return null;
  if (data.agent_id || data.agentId) return null; // a subagent passes
  if (!activeUltragoalState(stateDir, directory, sessionId)) return null;

  const toolInput = data.toolInput || data.tool_input || {};
  const questionCount = Array.isArray(toolInput.questions) ? toolInput.questions.length : 0;
  const markPath = join(stateDir, 'sessions', sessionId, ULTRAGOAL_ASK_GUARD_MARK);
  if (readJsonFile(markPath)?.pending) {
    if (questionCount === 1) {
      // The mark is spent by the one question it admits. If it cannot be removed the mark stays, and one more question passes.
      try { unlinkSync(markPath); } catch { /* see above */ }
      return null;
    }
    return ultragoalAskGuardRefusal(stateDir, data, 'not-one-question', '[ULTRAGOAL ASK GUARD] A recorded blocker admits exactly one question.');
  }
  return ultragoalAskGuardRefusal(stateDir, data, 'no-blocker', '[ULTRAGOAL ASK GUARD] An ultragoal run is active for this session. Do not ask the user. Decide and continue. If only the user can unblock you: run `omc ultragoal record-user-blocker --goal-id <id> --evidence "<what you need>"` and then ask exactly one question, or end your turn with a line `BLOCKED: <reason, at least 20 characters>`. For a final review that is not clean use `omc ultragoal record-review-blockers`.');
}

function ultragoalAskGuardRefusal(stateDir, data, code, text) {
  if (isDenialSwitchOn('OMC_JEV_STOP_PROGRESS')) return text;
  appendGuardLogRow(data, 'AskUserQuestion', stateDir, 'ultragoal-ask-guard', { decision: 'would-deny', reason: code });
  return null;
}

function hasActiveJsonMode(stateDir, { allowSessionTagged = false } = {}) {
  for (const file of MODE_STATE_FILES) {
    const state = readJsonFile(join(stateDir, file));
    if (!state || state.active !== true) continue;
    if (!allowSessionTagged && state.session_id) continue;
    return true;
  }
  return false;
}

function hasActiveSwarmMode(stateDir, { allowSessionTagged = false } = {}) {
  const markerFile = join(stateDir, 'swarm-active.marker');
  if (!existsSync(markerFile)) return false;

  const summary = readJsonFile(join(stateDir, 'swarm-summary.json'));
  if (!summary || summary.active !== true) return false;
  if (!allowSessionTagged && summary.session_id) return false;

  return true;
}

function hasActiveMode(stateDir, sessionId) {
  if (isValidSessionId(sessionId)) {
    const sessionStateDir = join(stateDir, 'sessions', sessionId);
    return (
      hasActiveJsonMode(sessionStateDir, { allowSessionTagged: true }) ||
      hasActiveSwarmMode(sessionStateDir, { allowSessionTagged: true })
    );
  }

  return (
    hasActiveJsonMode(stateDir, { allowSessionTagged: false }) ||
    hasActiveSwarmMode(stateDir, { allowSessionTagged: false })
  );
}

function mapCanonicalTeamPhaseToStage(rawPhase) {
  const phase = typeof rawPhase === 'string' ? rawPhase.trim().toLowerCase() : '';
  switch (phase) {
    case 'initializing':
    case 'planning':
      return 'team-plan';
    case 'executing':
      return 'team-exec';
    case 'fixing':
      return 'team-fix';
    case 'completed':
      return 'complete';
    case 'failed':
      return 'failed';
    default:
      return '';
  }
}

function readCanonicalActiveTeamState(stateDir, sessionId) {
  if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) {
    return null;
  }

  const teamRoot = join(stateDir, 'team');
  if (!existsSync(teamRoot)) {
    return null;
  }

  const entries = readdirSync(teamRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  for (const teamName of entries) {
    const teamDir = join(teamRoot, teamName);
    const manifest = readJsonFile(join(teamDir, 'manifest.json'));
    const phaseState = readJsonFile(join(teamDir, 'phase-state.json'));
    const ownerSessionId = typeof manifest?.leader?.session_id === 'string'
      ? manifest.leader.session_id.trim()
      : '';
    if (!ownerSessionId || ownerSessionId !== sessionId) {
      continue;
    }

    const stage = mapCanonicalTeamPhaseToStage(phaseState?.current_phase);
    if (!stage) {
      continue;
    }

    return {
      active: stage !== 'complete' && stage !== 'failed',
      session_id: sessionId,
      team_name: teamName,
      teamName,
      phase: stage,
      current_phase: stage,
      task: typeof manifest?.task === 'string' ? manifest.task : teamName,
      started_at: typeof manifest?.created_at === 'string' ? manifest.created_at : undefined,
      last_checked_at: typeof phaseState?.updated_at === 'string' ? phaseState.updated_at : undefined,
    };
  }

  return null;
}

/**
 * Check if team mode is active for the given directory/session.
 * Reads team-state.json from session-scoped or legacy paths and falls back
 * to canonical team state when the coarse file drifts or disappears.
 */
function getActiveTeamState(stateDir, sessionId) {
  const paths = [];
  let coarseState = null;

  // Session-scoped path (preferred)
  if (sessionId && SESSION_ID_PATTERN.test(sessionId)) {
    paths.push(join(stateDir, 'sessions', sessionId, 'team-state.json'));
  }

  // Legacy path
  paths.push(join(stateDir, 'team-state.json'));

  for (const statePath of paths) {
    const state = readJsonFile(statePath);
    if (!state) {
      continue;
    }
    if (sessionId && state.session_id && state.session_id !== sessionId) {
      continue;
    }
    coarseState = state;
    if (state.active === true) {
      return state;
    }
  }

  const canonical = readCanonicalActiveTeamState(stateDir, sessionId);
  if (canonical && canonical.active === true) {
    return canonical;
  }

  return coarseState && coarseState.active === true ? coarseState : null;
}

// Generate agent spawn message with metadata
async function generateAgentSpawnMessage(toolInput, stateDir, directory, todoStatus, sessionId) {
  if (!toolInput || typeof toolInput !== 'object') {
    if (QUIET_LEVEL >= 2) return '';
    return `${todoStatus}Launch multiple agents in parallel when tasks are independent. Use run_in_background for long operations.`;
  }

  const agentType = toolInput.subagent_type || 'unknown';
  const model = toolInput.model || 'inherit';
  const desc = toolInput.description || '';
  const bg = toolInput.run_in_background ? ' [BACKGROUND]' : '';
  const tracking = await getAgentTrackingInfo(stateDir, directory, sessionId);

  // Team-routing guidance:
  // Claude Code 2.1.178+ removed TeamCreate/TeamDelete. When OMC team state is
  // active, teammates should be spawned into the session's implicit agent team by
  // giving each Agent/Task call a distinct name. team_name is ignored by native
  // Claude Code and should only be treated as legacy metadata.
  const teamState = getActiveTeamState(stateDir, sessionId);
  if (teamState && !toolInput.name) {
    const teamName = teamState.team_name || teamState.teamName || 'team';
    return `[TEAM ROUTING REQUIRED] Team "${teamName}" is active but you are spawning an unnamed subagent. ` +
      `Claude Code 2.1.178+ uses the session's implicit native agent team; TeamCreate and TeamDelete are removed. ` +
      `Spawn teammates directly with Agent/Task name="worker-N" and subagent_type="${agentType}". ` +
      `Do NOT rely on team_name for routing; native Claude Code accepts it only as ignored legacy metadata.`;
  }

  if (QUIET_LEVEL >= 2) return '';

  const parts = [`${todoStatus}Spawning agent: ${agentType} (${model})${bg}`];
  if (desc) parts.push(`Task: ${desc}`);
  if (tracking.running > 0) parts.push(`Active agents: ${tracking.running}`);

  return parts.join(' | ');
}

// Generate contextual message based on tool type
function generateMessage(toolName, todoStatus, modeActive = false) {
  if (QUIET_LEVEL >= 1 && ['Bash', 'Edit', 'Write', 'Read', 'Grep', 'Glob'].includes(toolName)) {
    return '';
  }
  if (QUIET_LEVEL >= 2 && toolName === 'TodoWrite') {
    return '';
  }

  const messages = {
    TodoWrite: `${todoStatus}Mark todos in_progress BEFORE starting, completed IMMEDIATELY after finishing.`,
    Bash: `${todoStatus}Use parallel execution for independent tasks. Use run_in_background for long operations (npm install, builds, tests).`,
    Edit: `${todoStatus}Verify changes work after editing. Test functionality before marking complete.`,
    Write: `${todoStatus}Verify changes work after editing. Test functionality before marking complete.`,
    Read: `${todoStatus}Read multiple files in parallel when possible for faster analysis.`,
    Grep: `${todoStatus}Combine searches in parallel when investigating multiple patterns.`,
    Glob: `${todoStatus}Combine searches in parallel when investigating multiple patterns.`,
  };

  if (messages[toolName]) return messages[toolName];
  if (modeActive) return `${todoStatus}The boulder never stops. Continue until all tasks complete.`;
  return '';
}

// ---------------------------------------------------------------------------
// Skill Active State (issue #1033)
// Writes skill-active-state.json so the persistent-mode Stop hook can prevent
// premature session termination while a skill is executing.
// ---------------------------------------------------------------------------

const SKILL_PROTECTION_CONFIGS = {
  none:   { maxReinforcements: 0,  staleTtlMs: 0 },
  light:  { maxReinforcements: 3,  staleTtlMs: 5 * 60 * 1000 },
  medium: { maxReinforcements: 5,  staleTtlMs: 15 * 60 * 1000 },
  heavy:  { maxReinforcements: 10, staleTtlMs: 30 * 60 * 1000 },
};

const SKILL_PROTECTION_MAP = {
  // === Already have mode state → no additional protection ===
  'omc-teams': 'none', cancel: 'none',

  // === Instant / read-only → no protection needed ===
  trace: 'none', hud: 'none', 'omc-doctor': 'none', 'omc-help': 'none',
  'learn-about-omc': 'none', note: 'none',

  // === Light protection (simple shortcuts, 3 reinforcements) ===
  skill: 'light', ask: 'light', 'configure-notifications': 'light',

  // === Medium protection (review/planning, 5 reinforcements) ===
  'omc-plan': 'medium', plan: 'medium',
  ralplan: 'none',  // Has first-class checkRalplan() enforcement; no skill-active needed
  'deep-interview': 'heavy',
  review: 'medium', 'external-context': 'medium',
  'ai-slop-cleaner': 'medium',
  // Retired names (sciomc, learner, mcp-setup, writer-memory, ...) are absent on purpose: they have no skill and keep no state.
  'omc-setup': 'medium',
  setup: 'medium',        // alias for omc-setup
  'project-session-manager': 'medium',
  psm: 'medium',          // alias for project-session-manager
  'ralph-init': 'medium',
  release: 'medium',

  // === Heavy protection (long-running, 10 reinforcements) ===
  deepinit: 'heavy',
};

function getSkillProtectionLevel(skillName, rawSkillName) {
  // When rawSkillName is provided, only apply protection to OMC-prefixed skills.
  // Non-prefixed skills are project custom skills or other plugins — no protection.
  // See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/1581
  if (rawSkillName != null && typeof rawSkillName === 'string' &&
      !rawSkillName.toLowerCase().startsWith('oh-my-claudecode:')) {
    return 'none';
  }
  const normalized = (skillName || '').toLowerCase().replace(/^oh-my-claudecode:/, '');
  return SKILL_PROTECTION_MAP[normalized] || 'none';
}

// Load OMC config: the two config.json files merged key by key, the user file first. A key that a file does not set is read from the
// other file, so a file without routing or context does not hide the other one's values.
function loadOmcConfig() {
  const merged = {};
  for (const configPath of [join(getClaudeConfigDir(), '.omc-config.json'), join(process.cwd(), '.omc', 'config.json')]) {
    const config = readJsonFile(configPath);
    if (isPlainObjectValue(config)) fillMissingKeys(merged, config);
  }
  return merged;
}

function isPlainObjectValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Copies into target the keys it does not have yet; a key both hold as objects is filled in the same way, one level down.
function fillMissingKeys(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (key === '__proto__') continue;
    if (!Object.hasOwn(target, key)) target[key] = value;
    else if (isPlainObjectValue(target[key]) && isPlainObjectValue(value)) fillMissingKeys(target[key], value);
  }
}

// routing.forceInherit true in either config.json: the user file in the Claude config directory and the project file in the
// working directory. Each file is read on its own, so a file without routing does not hide the other one. The same files as
// readRoutingForceInheritFromConfig in session-start.mjs.
function routingForceInheritInConfigFiles() {
  return [join(getClaudeConfigDir(), '.omc-config.json'), join(process.cwd(), '.omc', 'config.json')]
    .some((path) => readJsonFile(path)?.routing?.forceInherit === true);
}

// Check if forceInherit is enabled via env var or config; the env var wins, as in session-start.mjs
function isForceInheritEnabled() {
  if (process.env.OMC_ROUTING_FORCE_INHERIT === 'true') return true;
  if (process.env.OMC_ROUTING_FORCE_INHERIT === 'false') return false;
  return routingForceInheritInConfigFiles();
}

// Opt-in skill states (OMC_SKILL_STATES=1, scripts/lib/skill-states.mjs). A skill that is off for this user is left out of
// the registry and denied at the Skill tool. A config file that cannot be read enforces nothing; the other file still applies.
let cachedSkillStateLists = null;
let cachedSkillStateCwd;
function skillStateListsForHook(cwd) {
  if (!cachedSkillStateLists || cachedSkillStateCwd !== cwd) {
    cachedSkillStateLists = resolveSkillStatesFailOpen({ cwd });
    cachedSkillStateCwd = cwd;
  }
  return cachedSkillStateLists;
}

function isSkillOffByState(name, directory) {
  return skillStatesEnabled() && skillStateOf(name, skillStateListsForHook(directory)).state === 'off';
}

// The skill name a Skill tool call gives, as the call gives it; undefined when it gives none.
function rawSkillNameOf(data) {
  const toolInput = data.toolInput || data.tool_input || {};
  const rawSkill = toolInput.skill || toolInput.skill_name || toolInput.skillName || toolInput.command || '';
  return typeof rawSkill === 'string' && rawSkill.trim() ? rawSkill.trim() : undefined;
}

function evaluateSkillStateDeny(rawSkillName, directory) {
  if (!skillStatesEnabled()) return null;
  const key = bundledSkillKey(rawSkillName, { skillsDirs: getPluginSkillsDirs(), cwd: directory });
  if (!key) return null;
  const state = skillStateOf(key, skillStateListsForHook(directory));
  if (state.state !== 'off') return null;
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: skillStateDenialReason(key, state.by, { cwd: directory }),
    },
  };
}

function extractSkillName(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  const rawSkill = toolInput.skill || toolInput.skill_name || toolInput.skillName || toolInput.command || null;
  if (typeof rawSkill !== 'string' || !rawSkill.trim()) return null;
  const normalized = rawSkill.trim();
  return normalized.includes(':') ? normalized.split(':').at(-1).toLowerCase() : normalized.toLowerCase();
}

// A symbolic link below the state directory is never written through: the write is refused instead.
function isSymbolicLinkPath(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// True when any component below the state directory, down to the path, is a symbolic link.
// The state directory itself is not checked: it may be a link (e.g. .omc/state), as in development setups.
function pathHasSymbolicLink(stateDir, path) {
  let current = stateDir;
  for (const part of path.slice(stateDir.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    if (isSymbolicLinkPath(current)) return true;
  }
  return false;
}

function writeSkillActiveState(stateDir, skillName, sessionId, rawSkillName) {
  const protection = getSkillProtectionLevel(skillName, rawSkillName);
  if (protection === 'none') return;

  const config = SKILL_PROTECTION_CONFIGS[protection];
  const now = new Date().toISOString();
  const normalized = (skillName || '').toLowerCase().replace(/^oh-my-claudecode:/, '');

  const safeSessionId = sessionId && SESSION_ID_PATTERN.test(sessionId) ? sessionId : '';
  const targetDir = safeSessionId
    ? join(stateDir, 'sessions', safeSessionId)
    : stateDir;
  const targetPath = join(targetDir, 'skill-active-state.json');
  if (pathHasSymbolicLink(stateDir, targetPath)) return;

  // Nesting guard: when a skill (e.g. omc-setup) invokes a child skill
  // (e.g. mcp-setup), the child must not overwrite the parent's active state.
  // If a DIFFERENT skill is already active in this session, skip writing —
  // the parent's stop-hook protection already covers the session.
  // If the SAME skill is re-invoked, allow the overwrite (idempotent refresh).
  //
  // NOTE: This read-check-write sequence has a TOCTOU race condition
  // (non-atomic), but this is acceptable because Claude Code sessions are
  // single-threaded — only one tool call executes at a time within a session.
  try {
    if (existsSync(targetPath)) {
      const existing = JSON.parse(readFileSync(targetPath, 'utf-8'));
      if (existing.active && existing.skill_name && existing.skill_name !== normalized) {
        return; // A different skill already owns the active state — do not overwrite.
      }
    }
  } catch {
    // If read/parse fails, treat as no existing state — proceed with write
  }

  const state = {
    active: true,
    skill_name: normalized,
    session_id: safeSessionId || undefined,
    started_at: now,
    last_checked_at: now,
    reinforcement_count: 0,
    max_reinforcements: config.maxReinforcements,
    stale_ttl_ms: config.staleTtlMs,
  };

  try {
    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true });
    }
    const envelope = {
      ...state,
      _meta: { written_at: now, mode: 'skill-active', ...(safeSessionId ? { sessionId: safeSessionId } : {}) },
    };
    atomicWriteFileSync(targetPath, JSON.stringify(envelope, null, 2));
  } catch {
    // Best-effort; don't fail the hook
  }
}


function clearAwaitingConfirmationFlag(stateDir, stateName, sessionId) {
  const safeSessionId = sessionId && SESSION_ID_PATTERN.test(sessionId) ? sessionId : '';
  const paths = [
    safeSessionId ? join(stateDir, 'sessions', safeSessionId, `${stateName}-state.json`) : null,
    join(stateDir, `${stateName}-state.json`),
  ].filter(Boolean);

  for (const statePath of paths) {
    try {
      if (pathHasSymbolicLink(stateDir, statePath) || !existsSync(statePath)) continue;
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (!state || typeof state !== 'object' || !state.awaiting_confirmation) continue;
      delete state.awaiting_confirmation;
      atomicWriteFileSync(statePath, JSON.stringify(state, null, 2));
    } catch {
      // Best-effort; don't fail the hook
    }
  }
}

function confirmSkillModeStates(stateDir, skillName, sessionId) {
  switch (skillName) {
    case 'ralph':
      clearAwaitingConfirmationFlag(stateDir, 'ralph', sessionId);
      break;
    case 'ultragoal':
      clearAwaitingConfirmationFlag(stateDir, 'ultragoal', sessionId);
      break;
    case 'autopilot':
      clearAwaitingConfirmationFlag(stateDir, 'autopilot', sessionId);
      break;
    case 'ralplan':
      clearAwaitingConfirmationFlag(stateDir, 'ralplan', sessionId);
      break;
    default:
      break;
  }
}

// Record Skill/Task invocations to flow trace (best-effort)
async function recordToolInvocation(data, directory) {
  try {
    const toolName = data.toolName || data.tool_name || '';
    const sessionId = data.session_id || data.sessionId || '';
    if (!sessionId || !directory) return;

    if (toolName === 'Skill') {
      const skillName = data.toolInput?.skill || data.tool_input?.skill || '';
      if (skillName) {
        const { recordSkillInvoked } = await import('../dist/hooks/subagent-tracker/flow-tracer.js');
        recordSkillInvoked(directory, sessionId, skillName);
      }
    }
  } catch { /* best-effort, never block tool execution */ }
}

// The file writers reach the opt-in shell checks whatever their path field says: a relative path (read from the cwd of the input) or a symbolic link can name /dev.
function isDevFileCall(toolName) {
  return ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName) || isEditFileTool(toolName);
}

// The calls whose command text the shell guards read: Bash, and Monitor when it carries a command string (a Monitor without one has no text to read).
function isShellCommandCall(toolName, toolInput) {
  return toolName === 'Bash' || (toolName === 'Monitor' && typeof toolInput?.command === 'string');
}

// Notes of the Bash checks (the opt-in shell checks, OMC_SHELL_CHECKS=1, the snapshot note of the git guardrails and the loop guard, OMC_LOOP_GUARD) ride on whatever output the hook emits, unless it denies.
let shellCheckContext = '';
function withShellCheckContext(output) {
  if (!shellCheckContext || !output || typeof output !== 'object') return output;
  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : {};
  if (hookOutput.permissionDecision === 'deny') return output;
  const context = typeof hookOutput.additionalContext === 'string' && hookOutput.additionalContext
    ? `${shellCheckContext}

${hookOutput.additionalContext}`
    : shellCheckContext;
  const merged = { ...output, hookSpecificOutput: { ...hookOutput, hookEventName: 'PreToolUse', additionalContext: context } };
  delete merged.suppressOutput; // the warning is meant to be seen
  shellCheckContext = '';
  return merged;
}

// The instruction of a tool policy in the instruct decision (lib/tool-policy.mjs) rides on the output of the call, unless it denies.
let toolPolicyContext = '';
function withToolPolicyContext(output) {
  if (!toolPolicyContext || !output || typeof output !== 'object') return output;
  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : {};
  if (hookOutput.permissionDecision === 'deny') return output;
  const context = typeof hookOutput.additionalContext === 'string' && hookOutput.additionalContext
    ? `${toolPolicyContext}

${hookOutput.additionalContext}`
    : toolPolicyContext;
  const merged = { ...output, hookSpecificOutput: { ...hookOutput, hookEventName: 'PreToolUse', additionalContext: context } };
  delete merged.suppressOutput; // the instruction is meant to be seen
  toolPolicyContext = '';
  return merged;
}

// The note of a change to the tool input (a Bash rewrite, bash-intercept.mjs, or an image copy, OMC_IMAGE_DOWNSCALE) rides on the output that carries the new input (updatedInput), unless
// it denies. The note is set only when the rewrite is decided, after every refusal, so an output without updatedInput never takes it.
let updatedInputNote = '';
function withUpdatedInputNote(output) {
  if (!updatedInputNote || !output || typeof output !== 'object') return output;
  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : {};
  if (hookOutput.permissionDecision === 'deny' || hookOutput.updatedInput === undefined) return output;
  const context = typeof hookOutput.additionalContext === 'string' && hookOutput.additionalContext
    ? `${updatedInputNote}

${hookOutput.additionalContext}`
    : updatedInputNote;
  const merged = { ...output, hookSpecificOutput: { ...hookOutput, hookEventName: 'PreToolUse', additionalContext: context } };
  delete merged.suppressOutput; // the note is meant to be seen
  updatedInputNote = '';
  return merged;
}

// The real path of `path` as realpathSync.native spells it: the plain realpathSync keeps an 8.3 short name on Windows (RUNNER~1), where git and os.tmpdir() may give the long one, so the paths compared must come from the native call. For a path that does not exist yet (ENOENT, or ENOTDIR when a parent is a file), the real path of its nearest existing ancestor with the rest appended. Any other error gives null, and the caller makes no copy.
function realpathOfNearest(path) {
  const rest = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(current), ...rest);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

// True when the real path `path` is `root` or lies below it.
function isWithin(path, root) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Image downscale (OMC_IMAGE_DOWNSCALE=1, lib/png-resize.mjs): a full Read of a PNG above OMC_IMAGE_MAX_PX reads a copy of it. No copy is made when the
// file, its real path or the copies directory lies outside the project (CLAUDE_PROJECT_DIR, else the working directory), in auto mode (an input changed
// without a decision may be rejected there, as the Bash rewrite is also skipped), when a Read rule (deny or ask) sits in a settings file of this project or of the user (any such rule switches the function off for every read), when an organization policy source of the host exists (its policy is not read, so the presence alone counts: the managed settings files, the server-managed cache and the hybrid settings state of the config directory, the macOS managed preferences plists; on Windows the `Settings` value under `HKLM` or `HKCU` `SOFTWARE\Policies\ClaudeCode` counts as well, and a Windows managed settings file counts like the file of the system; in WSL the function is always off), when the file or its real path is a private
// path of OMC_JEV_COMPACT_PRIVATE_PATHS, when a settings file cannot be read, or when a path cannot be resolved (other than a missing one). The note names the original and both sizes.
function imageDownscaleOf(toolName, toolInput, directory, stateDir, permissionMode) {
  if (process.env.OMC_IMAGE_DOWNSCALE !== '1' || toolName !== 'Read' || typeof toolInput.file_path !== 'string' || !stateDir) return null;
  if (permissionMode === 'auto') return null;
  const cwd = directory || process.cwd();
  const projectDir = process.env.CLAUDE_PROJECT_DIR || cwd;
  const original = resolve(cwd, toolInput.file_path);
  const realOriginal = realpathOfNearest(original);
  const realProject = realpathOfNearest(projectDir);
  const realImages = realpathOfNearest(join(stateDir, 'images'));
  if (!realOriginal || !realProject || !realImages || !isWithin(realOriginal, realProject) || !isWithin(realImages, realProject)) return null;
  // A private path is matched as the user wrote it (a short 8.3 name stays short); its real path is matched after the candidate check, below.
  const hidePaths = privatePathMask(process.env);
  if (hidePaths && (hidePaths(original) !== original || hidePaths(realOriginal) !== realOriginal)) return null;
  // The policy check (a registry read on Windows) runs only for a PNG whose header is above the bound (isDownscaleCandidate): every other Read stops here.
  // That test reads no pixels, so an interlaced, 16-bit or tRNS PNG above the bound still gets the check, and then no copy.
  if (!isDownscaleCandidate({ toolName, toolInput: { ...toolInput, file_path: original }, cwd })) return null;
  // An absolute private entry also counts as its real path, the spelling realpathOfNearest gives (a link, or a short 8.3 name on Windows). Only a candidate
  // pays for these realpaths, and only the entries privatePathMask reads (the first 200) are resolved.
  const realEntries = privatePathEntries(process.env).filter((entry) => isAbsolute(entry)).map((entry) => realpathOfNearest(entry));
  if (realEntries.includes(null)) return null;
  const hideRealPaths = privatePathMask({ OMC_JEV_COMPACT_PRIVATE_PATHS: realEntries.join(',') });
  if (hideRealPaths && (hideRealPaths(original) !== original || hideRealPaths(realOriginal) !== realOriginal)) return null;
  try {
    const settings = createRequire(import.meta.url)('./provider/lib/settings.cjs');
    if (settings.orgPolicyPresent(getClaudeConfigDir())) return null;
    const files = [join(getClaudeConfigDir(), 'settings.json')];
    for (const source of new Set([projectDir, cwd])) {
      for (const entry of settings.projectSettingSources(source)) files.push(entry.file);
    }
    if (files.some((file) => settings.settingsReadRules(file, 'settings').length > 0)) return null;
  } catch {
    return null;
  }
  // The checked path is the one that is read: a `link/..` segment resolves differently in the kernel than in path.resolve.
  const downscaled = downscaledReadInput({ toolName, toolInput: { ...toolInput, file_path: original }, cwd, stateDir });
  if (!downscaled) return null;
  const { original: source, from, to } = downscaled;
  return {
    source,
    updatedInput: downscaled.toolInput,
    note: `[OMC IMAGE DOWNSCALE] ${source} is ${from.width}x${from.height} px; this Read returns a ${to.width}x${to.height} px copy (OMC_IMAGE_DOWNSCALE=1).`,
  };
}
// The text of the content rules that matched with action remind (OMC_CONTENT_RULES=1, content-rules.mjs) rides on whatever output the
// hook emits, unless it denies. Their once-rules count as fired only when the text is attached here, so a call that a later guard
// refuses keeps them for the next call that passes.
let contentRuleContext = null;
function withContentRuleContext(output) {
  if (!contentRuleContext || !output || typeof output !== 'object') return output;
  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : {};
  // A refusal in any form (a deny, a stop) keeps the rules for the next call.
  if (hookOutput.permissionDecision === 'deny' || output.decision === 'block' || output.continue === false) return output;
  const { text, commit } = contentRuleContext;
  contentRuleContext = null;
  const context = typeof hookOutput.additionalContext === 'string' && hookOutput.additionalContext ? `${text}\n\n${hookOutput.additionalContext}` : text;
  const merged = { ...output, hookSpecificOutput: { ...hookOutput, hookEventName: 'PreToolUse', additionalContext: context } };
  delete merged.suppressOutput; // the reminder is meant to be seen
  commit();
  return merged;
}

// The large-output hint (sandboxHint, tool-hints.mjs) rides on the output of an allowed Bash call: a deny, an ask or a stop keeps it for a
// later call. Its marker is written only when the hint is attached here, so a call that a later guard refuses does not use up the session's hint.
let toolHintContext = null;
function withToolHintContext(output) {
  if (!toolHintContext || !output || typeof output !== 'object') return output;
  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : {};
  if ((hookOutput.permissionDecision !== undefined && hookOutput.permissionDecision !== 'allow') || output.decision === 'block' || output.continue === false) return output;
  const { text, commit } = toolHintContext;
  toolHintContext = null;
  const context = typeof hookOutput.additionalContext === 'string' && hookOutput.additionalContext ? `${text}\n\n${hookOutput.additionalContext}` : text;
  const merged = { ...output, hookSpecificOutput: { ...hookOutput, hookEventName: 'PreToolUse', additionalContext: context } };
  delete merged.suppressOutput; // the hint is meant to be seen
  commit();
  return merged;
}

// The prompt prerequisites advice (promptPrerequisites.enabled: true) rides on the allowed output of the blocking call it concerns, once.
let promptPrerequisiteAdvice = '';
function withPromptPrerequisiteAdvice(output) {
  if (!promptPrerequisiteAdvice || !output || typeof output !== 'object') return output;
  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : {};
  if (hookOutput.permissionDecision === 'deny' || output.decision === 'block' || output.continue === false) return output;
  const text = promptPrerequisiteAdvice;
  promptPrerequisiteAdvice = '';
  const context = typeof hookOutput.additionalContext === 'string' && hookOutput.additionalContext ? `${text}\n\n${hookOutput.additionalContext}` : text;
  return { ...output, hookSpecificOutput: { ...hookOutput, hookEventName: 'PreToolUse', additionalContext: context } };
}

// The handoff warning (OMC_JEV_HANDOFF=1) rides on whatever output the hook emits, unless it denies. The warning counts as given
// (its frequency in the handoff state, its journal row) only when it is attached here: a call that a later guard refuses keeps it
// for the next call that passes.
let handoffContext = '';
let handoffDeliver = null;
function withHandoffContext(output) {
  if (!handoffContext || !output || typeof output !== 'object') return output;
  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : {};
  if (hookOutput.permissionDecision === 'deny') return output;
  const context = typeof hookOutput.additionalContext === 'string' && hookOutput.additionalContext ? `${handoffContext}\n\n${hookOutput.additionalContext}` : handoffContext;
  const merged = { ...output, hookSpecificOutput: { ...hookOutput, hookEventName: 'PreToolUse', additionalContext: context } };
  delete merged.suppressOutput;
  handoffContext = '';
  const deliver = handoffDeliver;
  handoffDeliver = null;
  try { deliver?.(); } catch { /* the state and the row never stop the hook */ }
  return merged;
}

// Opt-in agent pool (OMC_JEV_POOL=1, scripts/lib/jev-pool.mjs): a machine-wide ceiling on Agent/Task
// calls (OMC_JEV_POOL_MAX_AGENTS, 0 = no limit), checked before any Jev query. The check only reads the pool. The
// reservation of an allowed call is taken when the hook emits its allow (settlePoolReservation, called by
// emitPreToolUseOutput, the one exit of this hook): a call that any later guard denies never holds a slot, and
// no denial path needs to give one back. The SubagentStart, SubagentStop and PostToolUseFailure hooks commit or
// release the reservation. A read error of the pool state never refuses (fail-open).
let poolPending = null; // set by evaluateAgentPool when the occupancy check passed: what settlePoolReservation reserves
// The spend ceiling (scripts/lib/spend-admission.mjs, OMC_SPEND_CEILING_TOKENS or OMC_SPEND_CEILING_USD) is measured here, once the
// call passed the occupancy check, and admitted under the pool lock in settlePoolReservation. With the ceiling on, the reservations
// are kept even with the pool off, and the occupancy limit counts only with the pool on.
// A ceiling variable set to a value that is not a positive number: a refusal in hard mode, a warning in soft mode.
function invalidCeilingNote(invalid, stateDir) {
  if (invalid.length === 0) return {};
  const reason = spendReason('spend_ceiling_invalid', { name: invalid[0] });
  return spendMode(process.env) === 'hard' ? { refuse: reason, stateDir } : { warn: reason, stateDir };
}

function evaluateAgentPool(toolName, data, stateDir, omcRoot) {
  poolPending = null;
  const invalid = invalidCeilingsOf(process.env);
  if (!agentPoolActive()) {
    if (invalid.length > 0) poolPending = { ...invalidCeilingNote(invalid, stateDir), reserve: false };
    return null;
  }
  const policy = spendPolicy(process.env);
  const dir = poolDir(process.env, stateDir);
  const limit = poolEnabled() ? agentLimit() : 0;
  const toolInput = data && typeof data === 'object' ? (data.tool_input ?? data.toolInput) : undefined;
  const sessionId = typeof data?.session_id === 'string' ? data.session_id : '';
  const toolUseId = typeof data?.tool_use_id === 'string' ? data.tool_use_id : '';
  const subagentType = toolInput && typeof toolInput === 'object' && typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type.slice(0, 200) : null;
  const label = toolInput && typeof toolInput === 'object' ? String(toolInput.name || toolInput.description || '').slice(0, 200) : ''; // what SubagentStart carries back as name or description
  let alive;
  let pending = 0;
  let readOk = true;
  try {
    const state = readPoolState(dir);
    alive = state.alive.length;
    pending = state.pending.length;
  } catch {
    readOk = false;
  }
  const occupied = readOk ? alive + pending : null; // pending and alive together: a reservation takes its slot
  const decision = !readOk ? 'unreadable' : limit > 0 && occupied >= limit ? 'deny' : 'allow';
  writePoolRow(dir, { tool_name: toolName, session_id: sessionId || null, tool_use_id: toolUseId || null, subagent_type: subagentType, alive: readOk ? alive : null, pending, occupied, limit, decision });
  if (decision === 'deny') {
    return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `[AGENT POOL] ${refusalText(occupied, limit)}` } };
  }
  // An unreadable pool still goes to settlePoolReservation under a ceiling: there the spend admission fails closed.
  if (decision === 'allow' || (decision === 'unreadable' && policy !== null)) {
    const spend = policy === null ? null : measureLaunchSpend(policy, omcRoot, data);
    poolPending = { dir, sessionId, toolUseId, subagentType, label, toolName, stateDir, spend, reserve: true, ...invalidCeilingNote(invalid, stateDir) };
  }
  return null;
}

// The spend of the window for one launch: the session transcript is read into the ledger first. A transcript that is missing or unreadable is not zero spend.
function measureLaunchSpend(policy, omcRoot, data) {
  const transcriptPath = typeof data?.transcript_path === 'string' && data.transcript_path ? data.transcript_path : null;
  let measured;
  try {
    measured = transcriptPath === null
      ? { error: 'spend_measurement_unreadable' }
      : measureSpend({ stateRoot: omcRoot, policy, sessionId: typeof data?.session_id === 'string' ? data.session_id : null, transcriptPath, env: process.env });
  } catch {
    measured = { error: 'spend_measurement_unreadable' };
  }
  return { ...policy, observed: measured.error ? { error: measured.error, model: measured.model ?? null, name: measured.name ?? null } : measured.observed };
}

// Adds a text to the additionalContext of an allow output (a soft launch without a bound is admitted with a warning).
function withAdditionalContext(output, text) {
  const hookSpecificOutput = output?.hookSpecificOutput ?? { hookEventName: 'PreToolUse' };
  const prior = typeof hookSpecificOutput.additionalContext === 'string' && hookSpecificOutput.additionalContext ? `${hookSpecificOutput.additionalContext}\n` : '';
  return { ...output, hookSpecificOutput: { ...hookSpecificOutput, additionalContext: `${prior}${text}` } };
}

// True when the hook output refuses the call: a deny decision, or the shapes that end in one (continue false, a block decision).
function outputDeniesCall(output) {
  return output?.hookSpecificOutput?.permissionDecision === 'deny' || output?.continue === false || output?.decision === 'block';
}

// The reservation of an Agent/Task call that passed the pool check, taken once the hook allows the call. At the limit
// by now (a parallel call took the last slot) the allow becomes the pool refusal; an I/O error allows the call without a
// reservation. A denied call reserves nothing.
function settlePoolReservation(output, input) {
  const pending = poolPending;
  poolPending = null;
  if (!pending || outputDeniesCall(output)) return output;
  if (pending.refuse) return spendDenial(pending.refuse, input, pending.stateDir);
  if (pending.warn) output = withAdditionalContext(output, pending.warn);
  if (!pending.reserve) return output;
  try {
    const result = reserveAgent({ dir: pending.dir, sessionId: pending.sessionId, toolUseId: pending.toolUseId, subagentType: pending.subagentType, label: pending.label, spend: pending.spend });
    if (result.ok === false && result.spend) {
      writePoolRow(pending.dir, { tool_name: pending.toolName, session_id: pending.sessionId || null, tool_use_id: pending.toolUseId || null, subagent_type: pending.subagentType, alive: result.alive, pending: result.occupied - result.alive, occupied: result.occupied, limit: result.limit, decision: 'deny', spend_code: result.spend.code });
      return spendDenial(formatSpendReason(result.spend, pending.spend.unit), input, pending.stateDir);
    }
    if (result.ok === false) {
      writePoolRow(pending.dir, { tool_name: pending.toolName, session_id: pending.sessionId || null, tool_use_id: pending.toolUseId || null, subagent_type: pending.subagentType, alive: result.alive, pending: result.occupied - result.alive, occupied: result.occupied, limit: result.limit, decision: 'deny' });
      const reason = denialReasonWithCounter('agent-pool', `[AGENT POOL] ${refusalText(result.occupied, result.limit)}`, input, pending.stateDir);
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
    }
    if (result.warning) return withAdditionalContext(output, spendReason(result.warning, {}, pending.spend.unit));
  } catch {
    // An I/O failure allows the call without a reservation (fail-open), but a launch under a spend ceiling is refused: its spend is unknown.
    if (pending.spend !== null) return spendDenial(spendReason('spend_measurement_unreadable'), input, pending.stateDir);
  }
  return output;
}

function spendDenial(reason, input, stateDir) {
  return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denialReasonWithCounter('agent-pool', reason, input, stateDir) } };
}

// The named-only Jev point `delegation` (OMC_JEV=delegation, delegation:shadow or delegation:active; `all` never enables it,
// lib/jev-delegation.mjs). Only the session's own Agent/Task call (no agent_id) in a session whose role is coordinator
// (OMC_SESSION_ROLE, set by scripts/jev-session.mjs): `delegation` and `delegation:shadow` ask Jev and log the answer in
// shadow.jsonl, `delegation:active` also gives the hint when Jev says "session". Context only: this never denies and never
// changes the call; a failure of any kind returns no hint. One applied.jsonl row per decision (with OMC_JEV_APPLIED_LOG).
async function delegationHintFor(toolName, toolInput, data, directory, sessionId) {
  try {
    if (data.agent_id || data.agentId) return ''; // a subagent's own call is never a coordinator's choice
    const mode = jevModeFor('delegation', process.env, data.permission_mode);
    if (mode === 'off') return '';
    const { DELEGATION_QUESTIONS, decideDelegation, delegationHintText, delegationState, readRunningAgents, sessionRoleFacts } = await import('./lib/jev-delegation.mjs');
    const facts = sessionRoleFacts();
    if (!facts || facts.role !== 'coordinator') return '';
    // The tracker's session file is found by the canonical session path helper; an id it does not accept gives no number.
    const trackerFile = isValidSessionId(sessionId) ? (await resolveSessionStatePathsForHook(directory, 'subagent-tracking', sessionId)).sessionScopedPath : '';
    const running = readRunningAgents(trackerFile);
    const marker = parseModelRoutingMarker(toolInput.prompt);
    const markerApplies = Boolean(marker && (marker.model || marker.effort)); // a refused word alone leaves the prompt as it was
    const result = recordJevShadow({ point: 'delegation', state: delegationState({ toolName, toolInput: markerApplies ? { ...toolInput, prompt: marker.prompt } : toolInput, facts, running }), questions: DELEGATION_QUESTIONS, heuristic: null, permissionMode: data.permission_mode });
    if (mode !== 'active' || !result || result.mode !== 'active') return ''; // shadow logs inside the resolver and returns nothing
    const decision = decideDelegation(result.answers);
    if (!decision.choice) return '';
    recordJevApplied('delegation', { subagent_type: toolInput.subagent_type || null, role: facts.role, choice: decision.choice, confidence: decision.confidence, ...(running !== undefined ? { running } : {}) });
    return decision.choice === 'session' ? delegationHintText({ running, sessionId }) : '';
  } catch { return ''; }
}

// The session-scoped files of the opt-in guards: the denial counter state (denials-<agent id or main>.json) and the handoff state
// (handoff.json). Their paths come from the canonical resolveSessionStatePathsForHook(), once per call, before the guards run
// (the guards are synchronous). A missing or invalid session id, or a path the helper rejects, leaves the path empty: the guard then
// runs without its state (fail-open; the denial counter writes a `state` row).
let jevSessionFiles = { denials: '', handoff: '' };
async function resolveJevSessionFiles(data, directory) {
  jevSessionFiles = { denials: '', handoff: '' };
  const sessionId = typeof data?.session_id === 'string' ? data.session_id : typeof data?.sessionId === 'string' ? data.sessionId : '';
  if (!isValidSessionId(sessionId)) return;
  const agentId = typeof data?.agent_id === 'string' ? data.agent_id : typeof data?.agentId === 'string' ? data.agentId : '';
  const fileOf = async (stateName, fileName) => {
    try { return (await resolveSessionStatePathsForHook(directory, stateName, sessionId, { fileName })).writePath || ''; } catch { return ''; }
  };
  if (isDenialSwitchOn('OMC_JEV_DENIAL_COUNTER')) jevSessionFiles.denials = await fileOf('denials', denialStateFileName(agentId));
  if (isDenialSwitchOn('OMC_JEV_HANDOFF') && !agentId) jevSessionFiles.handoff = await fileOf('handoff', 'handoff.json');
}

// Opt-in denial counter (OMC_JEV_DENIAL_COUNTER=1): every guard denial of this hook passes through here. Returns the
// reason with the counter marker, the three common sentences (not done, do not repeat, the executable way out for the
// guards that have one) and the escalation text appended, or null when the counter releases the guard (only the /goal
// guard, see lib/jev-denial-counter.mjs). With the switch off it returns the reason unchanged. OMC_JEV_DENIAL_TEXTS=1
// only selects the /goal and agent-type refusal text variants (see the ultragoal and agent-type guards).
const DENIAL_POLL_TOOLS = new Set(['BashOutput', 'TaskOutput']);
const DENIAL_TEXT_NOT_DONE = 'Action NOT performed: do not write that it succeeded.';
const DENIAL_TEXT_NO_REPEAT = 'Do not repeat the same call: do independent work or change the plan.';
const DENIAL_WAY_OUT_GUARDS = new Set(['agent-pool', 'agent-type', 'ultragoal-goal', 'ultragoal-goal-missing']);
const DENIAL_REPEAT_IS_WAY_OUT = new Set(['read-dedup']);
function denialWayOut(toolName) {
  return DENIAL_POLL_TOOLS.has(String(toolName || '').trim())
    ? 'Arm a monitor or wait for the notification.'
    : 'Use the existing result and change the plan.';
}
function denialReasonWithCounter(guard, reason, data, stateDir) {
  if (!isDenialSwitchOn('OMC_JEV_DENIAL_COUNTER')) return reason;
  try {
    const result = registerDenial({
      stateDir,
      statePath: jevSessionFiles.denials,
      sessionId: typeof data?.session_id === 'string' ? data.session_id : typeof data?.sessionId === 'string' ? data.sessionId : '',
      agentId: typeof data?.agent_id === 'string' ? data.agent_id : typeof data?.agentId === 'string' ? data.agentId : '',
      guard,
      reason,
      call: {
        transcriptPath: data?.transcript_path || data?.transcriptPath || '',
        toolUseId: data?.tool_use_id || data?.toolUseId || '',
        toolName: data?.tool_name || data?.toolName || '',
      },
    });
    if (result.release) return null;
    // read-dedup names the identical repeat as its way out, so the do-not-repeat sentence would contradict its reason.
    const texts = [
      DENIAL_TEXT_NOT_DONE,
      ...(DENIAL_REPEAT_IS_WAY_OUT.has(guard) ? [] : [DENIAL_TEXT_NO_REPEAT]),
      ...(DENIAL_WAY_OUT_GUARDS.has(guard) ? [denialWayOut(data?.tool_name ?? data?.toolName)] : []),
    ];
    const appended = [denialMarker(result.key, result.n), ...texts, result.text].filter(Boolean).join('\n\n');
    return appended ? `${reason}\n\n${appended}` : reason;
  } catch {
    return reason; // the counter never changes a denial
  }
}

// Prompt blocks (OMC_CODE_POINTERS_AGENTS=1, OMC_MEMORY=1): an Agent or Task call runs with its blocks at the end of its prompt, through
// updatedInput alone. The permission decision stays as the guards left it: the block never allows a call. A refusal or an ask
// is left as it is.
function withPromptBlocks(output, input) {
  const block = [codePointerBlock, memoryDecisionBlock].filter(Boolean).join('\n\n');
  if (!block) return output;
  const hook = output.hookSpecificOutput;
  if (hook && (hook.permissionDecision === 'deny' || hook.permissionDecision === 'ask')) return output;
  const base = hook?.updatedInput ?? input?.tool_input ?? input?.toolInput ?? {};
  if (typeof base.prompt !== 'string' || base.prompt === '') return output;
  return {
    ...output,
    hookSpecificOutput: {
      ...(hook ?? { hookEventName: 'PreToolUse' }),
      updatedInput: { ...base, prompt: `${base.prompt}\n\n${block}` },
    },
  };
}

// The approved decisions that match the prompt of an Agent or Task call, for that prompt (OMC_MEMORY=1). Read only and bounded: a late
// answer, a failure or an empty prompt gives '', and the call goes on unchanged. The memory module loads only with the switch on.
const TASK_DECISIONS_LIMIT_MS = 1000;
async function taskDecisionBlock(cwd, prompt) {
  if (!memorySwitch('memory', process.env) || prompt.trim() === '') return '';
  let timer;
  try {
    // The path is built from this script's location with literal segments after dist, so scripts/plugin-shipping-surface.mjs lists the module
    // and skips it while dist lacks it.
    const step = import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'memory-context', 'index.js')).href)
      .then((memory) => memory.taskDecisionsText({ cwd, task: prompt }));
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), TASK_DECISIONS_LIMIT_MS);
    });
    return (await Promise.race([step, limit])) ?? '';
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

// Opt-in (OMC_BG_JOBS_GATE=1): a background Bash or Agent call of a subagent is recorded for its SubagentStop gate, which holds the stop
// while the host lists the job as running (scripts/lib/owned-jobs.mjs). The main thread's calls are not recorded. Fail-open.
async function recordOwnedBackgroundJob(data, toolName, omcRoot, sessionId) {
  if (process.env.OMC_BG_JOBS_GATE !== '1') return;
  const agentId = typeof data.agent_id === 'string' ? data.agent_id : '';
  const toolInput = data.tool_input || data.toolInput || {};
  if (!agentId || !sessionId || toolInput.run_in_background !== true) return;
  const toolUseId = typeof data.tool_use_id === 'string' && data.tool_use_id.trim() !== '' ? data.tool_use_id : undefined;
  let job;
  if (toolName === 'Bash' && typeof toolInput.command === 'string') {
    job = { id: toolUseId, type: 'shell', description: toolInput.command };
  } else if ((toolName === 'Task' || toolName === 'Agent') && typeof toolInput.description === 'string') {
    job = { id: toolUseId, type: 'task', description: toolInput.description };
  } else {
    return;
  }
  try {
    const { recordOwnedJob } = await import('./lib/owned-jobs.mjs');
    recordOwnedJob(omcRoot, sessionId, agentId, job);
  } catch { /* fail-open: the stop then sees no owned job */ }
}

// Opt-in background limit (permissions.maxBackgroundTasks, OMC_MAX_BACKGROUND_TASKS; scripts/lib/background-limit.mjs): the call prepared here is
// the one settleBackgroundLimit reserves. The library is imported only for a background-looking call. Fail-open.
let backgroundLimitCall = null;

async function prepareBackgroundLimit(data, directory, omcRoot) {
  const toolName = data.tool_name || data.toolName || '';
  const toolInput = data.tool_input || data.toolInput || {};
  const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
  if (!sessionId || !isBackgroundCall(toolName, toolInput, data)) return;
  try {
    const lib = await import('./lib/background-limit.mjs');
    const setting = lib.backgroundTaskLimit(directory, process.env);
    if (setting === null) return;
    backgroundLimitCall = { lib, omcRoot, sessionId, setting, toolName, toolInput, toolUseId: typeof data.tool_use_id === 'string' ? data.tool_use_id : undefined };
  } catch { /* fail-open */ }
}

// The reservation settleBackgroundLimit took for this call. The agent pool refuses a call after it (settlePoolReservation), and then the reservation
// is released here, so a refused launch holds no slot.
let backgroundReserved = null;

function releaseBackgroundLimitReservation() {
  const held = backgroundReserved;
  backgroundReserved = null;
  if (held === null) return;
  try { held.lib.releaseBackgroundReservation(held); } catch { /* fail-open */ }
}

// Takes the slot of the prepared background call when the decision is not a deny, under the file lock, so the count and the reservation are one
// step: a call with the slots full is refused here, with the count and the key that sets the limit. emitPreToolUseOutput runs it before the agent
// pool, so a call the limit refuses never reaches the pool.
function settleBackgroundLimit(output) {
  const call = backgroundLimitCall;
  backgroundLimitCall = null;
  backgroundReserved = null;
  if (call === null || output?.hookSpecificOutput?.permissionDecision === 'deny') return output;
  try {
    const outcome = call.lib.reserveBackgroundSlot(call);
    if (outcome?.taken === true) {
      backgroundReserved = { lib: call.lib, omcRoot: call.omcRoot, sessionId: call.sessionId, toolUseId: outcome.toolUseId };
      return output;
    }
    if (outcome?.taken !== false) return output;
    return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: call.lib.backgroundLimitReason(outcome) } };
  } catch {
    return output;
  }
}

// Opt-in structured result (OMC_AGENT_YIELD=1): an agent_yield call is checked against the declaration of its agent and recorded (see
// scripts/lib/agent-yield.mjs). The library is imported only for such a call. A call with no agent id or session id is not recorded and
// passes, as the tool has no agent to answer for. An unsafe id or a busy record refuses the call, so the result is never lost silently.
async function evaluateAgentYield(toolName, data, omcRoot) {
  if (process.env.OMC_AGENT_YIELD !== '1') return undefined;
  // Only the omc server's tool (the omc-tools server is named t, with or without the plugin prefix): a same-named tool of another MCP server is not ours to record or allow.
  if (toolName !== 'mcp__t__agent_yield' && toolName !== 'mcp__plugin_oh-my-claudecode_t__agent_yield') return undefined;
  const agentId = typeof data.agent_id === 'string' ? data.agent_id : '';
  const { hookSessionId } = await import('./lib/agent-result-store.mjs');
  const sessionId = hookSessionId(data);
  if (!agentId || !sessionId) return undefined;
  const { recordYield } = await import('./lib/agent-yield.mjs');
  const toolInput = data.tool_input || data.toolInput || {};
  let outcome;
  try {
    outcome = recordYield(omcRoot, sessionId, agentId, toolInput);
  } catch {
    outcome = undefined;
  }
  if (outcome === undefined) {
    return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'agent_yield was not recorded: the record of this agent is busy or its id is not a safe file name. Call agent_yield again.' } };
  }
  if (outcome.refusal) {
    return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: outcome.refusal } };
  }
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'agent_yield recorded',
      ...(outcome.note ? { additionalContext: outcome.note } : {}),
    },
  };
}

// Opt-in declaration (OMC_AGENT_YIELD=1): the omc-yield, omc-steps and omc-workpool blocks of an Agent prompt are kept pending until the
// subagent starts (see scripts/lib/agent-yield.mjs), and the prompt the subagent gets is its first step with the items and the schema.
// Undefined when the prompt has no block (the call passes unchanged).
async function declareAgentYield(data, omcRoot) {
  if (process.env.OMC_AGENT_YIELD !== '1') return undefined;
  const toolInput = data.tool_input || data.toolInput || {};
  if (typeof toolInput.prompt !== 'string') return undefined;
  const { parseAgentDeclaration, declarePending, renderPrompt } = await import('./lib/agent-yield.mjs');
  const parsed = parseAgentDeclaration(toolInput.prompt);
  if (parsed === undefined) return undefined;
  if (parsed.refusal) return { refusal: parsed.refusal };
  const { hookSessionId } = await import('./lib/agent-result-store.mjs');
  const sessionId = hookSessionId(data);
  if (!sessionId) return { refusal: 'The declaration blocks need the session id of the call, which this call does not carry.' };
  try {
    declarePending(omcRoot, sessionId, toolInput.subagent_type, parsed.declaration);
  } catch {
    return { refusal: 'The declaration blocks could not be recorded for the subagent. Retry the Agent call.' };
  }
  return { prompt: renderPrompt(parsed.prompt, parsed.declaration) };
}

// An ask from the tool policy catalog or the injection scan is held until the call is about to be allowed. Every refusal that runs
// after it is emitted as a deny and wins; an allow becomes the ask, and the output's updatedInput is kept.
let pendingToolAsk = null;
function withPendingToolAsk(output) {
  if (pendingToolAsk === null) return output;
  const specific = output.hookSpecificOutput;
  if (specific?.permissionDecision === 'deny' || specific?.permissionDecision === 'ask') return output;
  return {
    ...output,
    hookSpecificOutput: {
      ...specific,
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: pendingToolAsk,
    },
  };
}

// The memory guard's ask, held until the call's output is known: it reaches the output unless a later guard denies the call.
let pendingMemoryAsk = null;

/**
 * The output with the held memory ask. A deny of a later guard stays as it is; an allow takes the ask; an ask of another guard
 * keeps its reason next to the memory reason.
 */
function withPendingMemoryAsk(output) {
  if (!pendingMemoryAsk || output?.continue === false) return output;
  const existing = output?.hookSpecificOutput;
  if (existing?.permissionDecision === 'deny') return output;
  const reason = existing?.permissionDecision === 'ask' && existing.permissionDecisionReason
    ? `${pendingMemoryAsk.reason}\n${existing.permissionDecisionReason}`
    : pendingMemoryAsk.reason;
  return {
    ...output,
    hookSpecificOutput: { ...(existing ?? {}), hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason },
  };
}

// Opt-in secrets group (OMC_ENABLE_TOOLS=secrets): the rules of secret-substitute.mjs, loaded in main while the group is on, else null.
let secretCommandRules = null;

// The notice of an automatic checkpoint that the snapshot could not take in time: it rides on the next output of the hook, once.
let checkpointNotice = '';
function withCheckpointNotice(output) {
  if (!checkpointNotice || !output || typeof output !== 'object') return output;
  const merged = { ...output, systemMessage: output.systemMessage ? `${checkpointNotice}\n${output.systemMessage}` : checkpointNotice };
  delete merged.suppressOutput; // the notice is meant to be seen
  checkpointNotice = '';
  return merged;
}

function emitPreToolUseOutput(output, input, space = 0) {
  // The background limit goes first: a call it refuses never reaches the agent pool, so the pool reserves nothing for it.
  output = settleBackgroundLimit(output);
  output = settlePoolReservation(output, input);
  output = withHandoffContext(output);
  output = withShellCheckContext(output);
  output = withCheckpointNotice(output);
  output = withToolPolicyContext(output);
  output = withUpdatedInputNote(output);
  output = withContentRuleContext(output);
  output = withPromptBlocks(output, input);
  output = withPendingToolAsk(output);
  // After the tool ask, so that the memory reason is shown next to it.
  output = withPendingMemoryAsk(output);
  output = withToolHintContext(output);
  output = withPromptPrerequisiteAdvice(output);
  // With the text cleaning switch on, every text of the output (a refusal, a model routing notice, the shell check warnings, the
  // reminders) is cleaned and bounded here, at the one place where the hook emits, so that no branch can skip it. updatedInput,
  // the decision and the flags are not touched; a text that the model has to give back in full (wholeTexts) is not cut. With
  // the switch off the output is written as it is.
  if (contextText) output = contextText.cleanHookOutput(output, { whole: wholeTexts });
  output = withSecretCommand(output, input, secretCommandRules);
  // The last step that can refuse the call: a reserved background slot is released here when the output denies it, so a refused call holds none.
  if (outputDeniesCall(output)) releaseBackgroundLimitReservation();
  flushJevRouting(output);
  // OpenClaw wake for pre-tool-use: allowed tools only, AskUserQuestion has its own event (non-blocking; OMC_OPENCLAW=1 only).
  {
    if (process.env.OMC_OPENCLAW === '1') {
      // input is null on the DISABLE_OMC and OMC_SKIP_HOOKS exits, so it is read here only, and with optional chaining.
      const wakeToolName = input?.tool_name || input?.toolName || '';
      if ((input?.session_id || input?.sessionId) && wakeToolName !== 'AskUserQuestion' && output?.hookSpecificOutput?.permissionDecision !== 'deny') {
        import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('pre-tool-use', { sessionId: input.session_id || input.sessionId, projectPath: input.cwd || process.cwd(), toolName: wakeToolName, toolInput: input.tool_input || input.toolInput }), () => {});
      }
    }
  }
  if (!isCodexPreToolUse(input)) {
    console.log(JSON.stringify(output, null, space));
    return;
  }

  const codexOutput = { ...output };
  const continueValue = codexOutput.continue;
  delete codexOutput.continue;
  delete codexOutput.suppressOutput;

  if (continueValue === false && codexOutput.decision !== 'block') {
    const existingHookOutput = codexOutput.hookSpecificOutput && typeof codexOutput.hookSpecificOutput === 'object'
      ? { ...codexOutput.hookSpecificOutput }
      : {};
    const reason = typeof existingHookOutput.permissionDecisionReason === 'string'
      ? existingHookOutput.permissionDecisionReason
      : typeof codexOutput.message === 'string'
        ? codexOutput.message
        : typeof codexOutput.reason === 'string'
          ? codexOutput.reason
          : typeof existingHookOutput.additionalContext === 'string'
            ? existingHookOutput.additionalContext
            : 'Tool call blocked by hook.';
    delete existingHookOutput.updatedInput;
    existingHookOutput.hookEventName = 'PreToolUse';
    existingHookOutput.permissionDecision = 'deny';
    existingHookOutput.permissionDecisionReason = reason;
    delete codexOutput.message;
    delete codexOutput.reason;
    codexOutput.hookSpecificOutput = existingHookOutput;
  }

  const hookSpecificOutput = codexOutput.hookSpecificOutput;
  if (hookSpecificOutput && typeof hookSpecificOutput === 'object') {
    const normalizedHookOutput = { ...hookSpecificOutput };
    if (normalizedHookOutput.updatedInput !== undefined && !normalizedHookOutput.permissionDecision) {
      normalizedHookOutput.permissionDecision = 'allow';
    }
    codexOutput.hookSpecificOutput = normalizedHookOutput;
  }

  delete codexOutput.message;
  if (codexOutput.decision !== 'block') delete codexOutput.reason;
  if (Object.keys(codexOutput).length > 0) {
    console.log(JSON.stringify(codexOutput, null, space));
  }
}

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the /goal objective and the expected objective are cleaned in the
// deny reason, and every output of the hook is cleaned and bounded in emitPreToolUseOutput, only when the switch is on. main()
// loads the module right after it reads the input; with the switch off nothing is imported.
let contextText = null;
// Prompt blocks of the Agent or Task call being decided, set in main and added to an allowed call by withPromptBlocks: the code pointers
// (OMC_CODE_POINTERS_AGENTS=1) and the approved decisions that match the task (OMC_MEMORY=1). Empty while their switches are off or the
// call is not an Agent or Task call.
let codePointerBlock = '';
let memoryDecisionBlock = '';
// Texts that a refusal asks the model to give back exactly (the expected /goal objective): cleanHookOutput does not cut them.
const wholeTexts = [];
// Plan write guard (opt-in, OMC_PLANNER_WRITE_GUARD=1): a Write, Edit, MultiEdit, NotebookEdit, apply_patch or text_edit
// call made inside a subagent whose agent_type is in the guarded list is denied unless the target is a Markdown file under <cwd>/.omc/plans/.
// The list comes from OMC_PLANNER_WRITE_GUARD_TYPES (comma separated, exact match after trimming; default:
// oh-my-claudecode:planner). Calls without agent_type and calls of other agent types pass. The path is normalized
// lexically first. The raw path and the normalized path are then walked from the working directory the way the kernel
// resolves them (see walkKernelPath), also when the plans directory does not exist yet, and the last component is followed
// one link at a time (see planEntryAllowed): every entry on the way must be a path that ends in .md inside the real plans directory, and the
// entry that ends the chain must be a regular file or must not exist yet. A link that cannot be resolved, a link that loops
// and a directory are denied. Every text among file_path, filePath, notebook_path, path and file (the names the hooks of
// this plugin read), in tool_input and in toolInput, must pass, because the tool may act on any of them; a call with none of
// them readable passes. The agent is guarded when agent_type or agentType is in the list. Anything else unreadable passes
// (fail-open). With the guard on, each call of a guarded tool adds one row to
// plan-write-guard.jsonl in OMC_JEV_LOG_DIR or <state dir>/jev, with decision allow or deny; a call without agent_type or
// with another agent_type adds one row with decision allow and a reason.

/** Every write tool the guards below check: the built-in writers, edit_file, the patch and text tools, and conflict_resolve and offload_task of the opt-in groups. */
function isWriteTool(toolName) {
  return PLAN_WRITE_TOOLS.has(toolName) || isEditFileTool(toolName) || PATCH_WRITE_TOOL.test(toolName) || CONFLICT_WRITE_TOOL.test(toolName)
    || OFFLOAD_WRITE_TOOL.test(toolName);
}
const PLAN_WRITE_DIR = join('.omc', 'plans');
const PLAN_WRITE_EXT = '.md';
const PLAN_WRITE_MAX_LINKS = 40;
const PLAN_WRITE_DEFAULT_TYPES = ['oh-my-claudecode:planner'];

function planWriteGuardTypes(env = process.env) {
  const list = String(env.OMC_PLANNER_WRITE_GUARD_TYPES ?? '').split(',').map((name) => name.trim()).filter(Boolean);
  return list.length > 0 ? list : PLAN_WRITE_DEFAULT_TYPES;
}

// A real directory and a name: the entry the tool opens is that name, followed through every link the way the kernel does,
// one link at a time (the Linux limit is 40). Every entry on the way must be inside the real plans directory and end in
// .md, so a link to a file of another extension, a link that leaves the plans directory and comes back, and a link to the
// plans directory are denied, as are a link that dangles or loops. The entry that ends the chain must be a regular file; it
// may be missing only when no link was followed, the way a new plan file is.
function planEntryAllowed(entry, nativePlansDir) {
  let current = entry;
  for (let hop = 0; hop <= PLAN_WRITE_MAX_LINKS; hop += 1) {
    if (current === null) return false;
    const rel = relative(nativePlansDir, current);
    if (rel === '' || rel.split(sep)[0] === '..' || isAbsolute(rel) || !current.endsWith(PLAN_WRITE_EXT)) return false;
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      return hop === 0 && error?.code === 'ENOENT';
    }
    if (!stat.isSymbolicLink()) return stat.isFile();
    try {
      current = walkKernelPath(readlinkSync(current), dirname(current), false);
    } catch {
      return false;
    }
  }
  return false;
}

function planWritePathAllowed(filePath, cwd) {
  const plansDir = resolve(cwd, PLAN_WRITE_DIR);
  const target = resolve(cwd, filePath);
  const rel = relative(plansDir, target);
  if (rel === '' || rel.split(sep)[0] === '..' || isAbsolute(rel) || !rel.endsWith(PLAN_WRITE_EXT)) return false;
  // The plans directory as the kernel reaches it, also when it does not exist yet: the existing part is resolved, the rest
  // stays text, so the raw walks below run in every case. A part that cannot be resolved is a denial.
  const nativePlansDir = walkKernelPath(plansDir, cwd);
  if (nativePlansDir === null) return false;
  // The raw path as the kernel resolves it must end inside the real plans directory: a link followed by ".." in the input
  // must not lead out of it, whether the link comes before or after the plans directory in the path. The normalized target is
  // checked the same way, for a caller that normalizes the path before it opens it.
  return planEntryAllowed(walkKernelPath(filePath, cwd, false), nativePlansDir)
    && planEntryAllowed(walkKernelPath(target, cwd, false), nativePlansDir);
}

// The switch files of lib/tool-policy.mjs (scopePath): the project, the local and the user file, and the two directories of custom
// policy files (tool-policy-custom.mjs). Same paths, kept here so that the catalog module stays unloaded while none of them exists.
function toolPolicyFilesExist(cwd) {
  // The project files and directory sit in the project root, an ancestor of cwd, so every ancestor is checked (a superset of the root).
  for (let dir = resolve(cwd); ; dir = join(dir, '..')) {
    if (['tool-policies.json', 'tool-policies.local.json', 'tool-policies'].some((name) => existsSync(join(dir, '.omc', name)))) return true;
    if (join(dir, '..') === dir) break;
  }
  return ['tool-policies.json', 'tool-policies'].some((name) => existsSync(join(homedir(), '.omc', name)));
}

// One row of a guard's log: <point>.jsonl in OMC_JEV_LOG_DIR or <state dir>/jev.
function appendGuardLogRow(data, toolName, stateDir, point, row) {
  try {
    const logDir = process.env.OMC_JEV_LOG_DIR || join(stateDir, 'jev');
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, `${point}.jsonl`);
    rotateJevLog(logPath, resolveJevLogMaxBytes(process.env));
    appendRegularFile(logPath, JSON.stringify({
      ts: new Date().toISOString(),
      point,
      ...jevLogContextOf(data),
      tool_name: toolName,
      ...row,
    }) + '\n');
  } catch { /* logging never breaks the hook */ }
}

function appendPlanWriteGuardRow(data, toolName, stateDir, row) {
  appendGuardLogRow(data, toolName, stateDir, 'plan-write-guard', row);
}

// Opt-in review records guard (OMC_ULTRAGOAL_STRICT_GATE=1): review-records.jsonl is written by the SubagentStop hook only,
// so no file-writing tool may write it, for any agent. Each denial is one row in review-records-guard.jsonl.
const REVIEW_RECORDS_FILE = 'review-records.jsonl';

// Built-in writers resolve relative paths against the call's cwd. The patch, text and edit_file tools resolve them against the
// writer's project root (patchWriterRoot), the same root the TDD guard and the freeze use. The two can differ when Claude runs
// from a subdirectory or a directory without Git.
// The cwd the call names, else the hook's directory. freezeVerdict takes this cwd and resolves the writer root itself.
function callCwd(data, directory) {
  return typeof data?.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
}

function writeGuardCwd(toolName, data, directory) {
  const cwd = callCwd(data, directory);
  if (OFFLOAD_WRITE_TOOL.test(toolName)) return offloadWriteRoot(cwd);
  return PATCH_WRITE_TOOL.test(toolName) || isEditFileTool(toolName) ? patchWriterRoot(cwd) : cwd;
}

// The records count for the gate under each switch that reads them: the strict gate, the boundary review, or a reviewer list.
function reviewRecordsGuardOn(env = process.env) {
  return env.OMC_ULTRAGOAL_STRICT_GATE === '1'
    || env.OMC_ULTRAGOAL_BOUNDARY_REVIEW === '1'
    || String(env.OMC_ULTRAGOAL_STRICT_REVIEWERS ?? '').trim() !== '';
}

function evaluateReviewRecordsGuard(toolName, data, directory, stateDir) {
  if (!reviewRecordsGuardOn() || !isWriteTool(toolName)) return null;
  const cwd = writeGuardCwd(toolName, data, directory);
  const recordsPath = writeToolTargets(toolName, data).find((candidate) => basename(resolve(cwd, candidate)) === REVIEW_RECORDS_FILE);
  if (recordsPath === undefined) return null;
  appendGuardLogRow(data, toolName, stateDir, 'review-records-guard', { decision: 'deny', path: recordsPath.slice(0, 300) });
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[REVIEW RECORDS GUARD] ${REVIEW_RECORDS_FILE} is written only by the SubagentStop hook (denied: "${recordsPath.slice(0, 200)}").`,
    },
  };
}

// The absolute targets of a write tool call (writeToolTargets), resolved against the call's cwd. Empty for any other tool.
function writeTargetPaths(toolName, data, directory) {
  if (!isWriteTool(toolName)) return [];
  const cwd = writeGuardCwd(toolName, data, directory);
  return writeToolTargets(toolName, data).map((target) => resolve(cwd, target));
}

// The paths a Bash or Monitor command writes or moves (bashWriteTargets with anyPathJudge), resolved against the call's cwd. A removal
// (rm, unlink, rmdir, find -delete) is no write of content, so it is not listed: a generated file may be deleted.
// A text the scanner cannot read to its end gives no path: the guard fails open there.
function bashCommandTargets(data, directory) {
  const input = data.toolInput || data.tool_input || {};
  const command = typeof input.command === 'string' ? input.command : '';
  if (command.trim() === '') return [];
  const cwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
  return bashWriteTargets(tokenizeBash(command), { cwd, judge: anyPathJudge })
    .filter((target) => !target.unread && !REMOVAL_TARGET.test(target.what))
    .map((target) => target.path);
}

// Opt-in edit claims (OMC_FILE_LOCKS=1): one owner per file. A write claims its target for the agent, or for the main
// thread. A file that another live owner holds is not denied: its owner gets one warning line (fileClaimWarning) with the
// holder's session, branch and time, and the edit goes on. A claim that is taken is also recorded in the subagent tracker
// (file_ownership) so the HUD and the interventions see it. Fail-open: an error gives no warning.
async function recordAgentFileOwnership(directory, agentId, target, sessionId) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot) return;
  try {
    const distPath = join(pluginRoot, 'dist', 'hooks', 'subagent-tracker', 'index.js');
    if (!existsSync(distPath)) return;
    const tracker = await import(pathToFileURL(distPath).href);
    tracker.recordFileOwnership(directory, agentId, target, sessionId);
    tracker.flushPendingWrites(); // the tracker writes are debounced, and this hook process exits before a timer would fire
  } catch { /* the claim record is the gate; the tracker entry is best-effort */ }
}

// The files a call writes: the targets of a write tool, or the write targets that the Bash scanner reads in a command. Pseudo devices
// (a redirect to /dev/null, for example) are not claimed: no agent edits them, and the /dev guard covers them. The set is DEV_SINK of
// dev-guard.mjs, repeated here so the hook does not load the guard. Other paths under /dev, such as /dev/shm scratch files, are claimed.
const PSEUDO_DEVICE = /^\/dev\/(?:null|zero|full|random|urandom|stdout|stderr|tty|fd\/\d+|tcp\/.+|udp\/.+)$/;

function fileEditTargets(toolName, data, directory) {
  const targets = toolName === 'Bash' ? absoluteClaimTargets(data, directory).map((found) => found.path) : writeTargetPaths(toolName, data, directory);
  return targets.filter((target) => typeof target === 'string' && target !== '/dev' && !PSEUDO_DEVICE.test(target));
}

// Warnings that the current call has given. commitFileClaimWarnings records them as given once the hook has written the warning
// to its output; a call that stops before that is warned again on its next try.
const pendingFileClaimWarnings = [];

function commitFileClaimWarnings() {
  for (const warning of pendingFileClaimWarnings) {
    try {
      markFileClaimWarned(warning);
    } catch { /* fail-open: a warning that is not recorded is given again */ }
  }
}

async function evaluateFileEditClaim(toolName, data, directory, stateDir) {
  if (!fileLocksOn(process.env)) return null;
  const targets = fileEditTargets(toolName, data, directory);
  if (targets.length === 0) return null;
  try {
    const rawAgent = data.agent_id ?? data.agentId;
    const agentId = typeof rawAgent === 'string' && rawAgent !== '' ? rawAgent : 'main';
    const sessionId = String(data.session_id || data.sessionId || '');
    const branch = checkedOutBranch(directory);
    const notes = []; // one warning line per target that a live owner holds, and only the first time this owner asks
    const taken = []; // the new claims and takeovers of this call; a renewal was taken by an earlier call
    for (const target of targets) {
      const claim = claimFile({ stateDir, filePath: target, agentId, sessionId, tool: toolName, branch, env: process.env });
      if (claim.status === 'held_by_other') {
        if (claim.warn) {
          notes.push(fileClaimWarning(target, claim.record));
          pendingFileClaimWarnings.push({ stateDir, holder: claim.record, warnKey: claim.warnKey });
        }
      } else if (claim.status === 'claimed' || claim.status === 'taken_over') {
        taken.push(target);
      }
    }
    // The tracker entry is written once for each new claim of the call.
    if (agentId !== 'main') for (const target of taken) await recordAgentFileOwnership(directory, agentId, target, sessionId);
    return notes.length > 0 ? notes.join('\n') : null;
  } catch { return null; }
}

// Opt-in generated-file guard (OMC_GENERATED_FILE_GUARD=1): a write to a generated file is denied, so that the change goes
// into the generator's source. Every target of a write tool call is checked, and so is every path a Bash or Monitor command
// writes or moves (a removal is not listed, see bashCommandTargets). Fail-open: an error gives no denial.
function evaluateGeneratedFileGuard(toolName, data, directory) {
  if (process.env.OMC_GENERATED_FILE_GUARD !== '1') return null;
  try {
    const viaShell = toolName === 'Bash' || toolName === 'Monitor';
    const targets = viaShell ? bashCommandTargets(data, directory) : writeTargetPaths(toolName, data, directory);
    // A shell write is a redirect, tee or sed -i; the generator itself must write the file through its own output option, which the scanner does not read.
    const advice = viaShell
      ? "Change the generator's source and regenerate the file instead: run the generator with its own output option (for example -o FILE or -destination=FILE) so that it writes the file itself."
      : "Change the generator's source and regenerate the file instead.";
    for (const target of targets) {
      const marker = generatedFileMarker(target);
      if (marker === undefined) continue;
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[GENERATED FILE GUARD] Cannot modify auto-generated file "${target.slice(0, 300)}" (${marker}). ${advice}`,
        },
      };
    }
    return null;
  } catch { return null; }
}

function planWriteTargets(data) {
  return [data.tool_input, data.toolInput]
    .filter((input) => input !== null && typeof input === 'object' && !Array.isArray(input))
    .flatMap((input) => PLAN_WRITE_PATH_FIELDS.map((field) => input[field]))
    .filter((value) => typeof value === 'string' && value.trim() !== '');
}

// The judge of the Bash part of the hook integrity guard: a leading ~ is the home directory. A path the scanner cannot place keeps its text
// (a variable leaves a NUL in it, a relative path after a cd it cannot follow stays relative), and the guard reads it as unread.
const integrityJudge = {
  ...anyPathJudge,
  keep: () => true, // a mode, owner, ACL or time change of the baseline or of its parents is refused too (as in hardeningJudge of the TDD guard)
  locate(raw, follow, resolve, cwd) {
    const path = raw === '~' || raw.startsWith('~/') ? homedir() + raw.slice(1) : raw;
    return anyPathJudge.locate(path, follow, resolve, cwd) ?? (path === '' ? null : path);
  },
};

// One segment of a path against one segment of the baseline: a wildcard (* ? and [...]) matches the names it can match.
function segmentMatches(pattern, name) {
  if (!/[*?[]/.test(pattern)) return pattern === name;
  const re = pattern.replace(/\[[^\]]*\]|[*?[]|[^*?[]+/g, (token) => {
    if (token === '*') return '.*';
    if (token === '?' || (token.length > 1 && token.startsWith('[') && token.endsWith(']'))) return '.';
    return token === '[' ? '\\[' : token.replace(/[.+^${}()|\\\]]/g, '\\$&');
  });
  return new RegExp(`^${re}$`).test(name);
}

// True when a path names the baseline directory, one of its parents or a path inside it: every segment the path shares with the baseline
// matches. Only an absolute path with no NUL is placed; any other text is decided by the unread check of the guard.
function overlapsBaseline(path, baselineDir) {
  if (!isAbsolute(path) || path.includes('\u0000')) return false;
  const want = baselineDir.split(sep).filter(Boolean);
  return path.split(sep).filter(Boolean).slice(0, want.length).every((segment, i) => segmentMatches(segment, want[i]));
}

// The text of a Bash word as the shell reads it: quotes and escapes removed. An expansion, or an ANSI-C text that does not decode, is a NUL,
// so it never reads as a part of the command name.
function bashWordText(parts) {
  return parts.map((p) => {
    if (p.kind === 'lit') return p.text.replace(/\\\n/g, '').replace(/\\(.)/gs, '$1');
    if (p.kind === 'single') return p.text;
    if (p.kind === 'ansi') return (p.closed ? ansiValue(p.text) : null) ?? '\u0000';
    if (p.kind === 'double') return p.parts.map((q) => (q.kind === 'lit' ? q.text.replace(/\\(?:\n|([$`"\\]))/g, '$1') : '\u0000')).join('');
    return '\u0000';
  }).join('');
}

// True when a word the shell reads in part (a NUL stands for an expansion) may read as the target text: the literal parts sit in place and
// the expansions stand for any text, so hook-"$X" may be hook-integrity.
function mayRead(word, target) {
  const segments = word.split('\u0000');
  if (segments.length === 1) return word === target;
  const [first, ...rest] = segments;
  const last = rest.pop();
  if (!target.startsWith(first)) return false;
  let text = target.slice(first.length);
  for (const middle of rest) {
    const at = text.indexOf(middle);
    if (at < 0) return false;
    text = text.slice(at + middle.length);
  }
  return text.endsWith(last);
}

const STORE_MAX_DEPTH = 8;

// True when a Bash text runs `omc hook-integrity store`. The words are read as the shell reads them, so st"ore" and sto\re are the store; a
// word that holds the name, or a here-document, is read as a command of its own (bash -c, eval, a substitution). The words are joined by spaces,
// so the name is found across the words of one command and an expansion right after it counts as store.
function runsBaselineStore(src, depth = 0, heredocBody = false) {
  if (depth > STORE_MAX_DEPTH) return /hook-integrity\s+store/.test(src);
  const { tokens, heredocs, errors } = tokenizeBash(src);
  // Text the tokenizer cannot read is refused only when it names the store or the baseline directory: a commit message with an apostrophe
  // names the checker and is no store. The words read before the error are checked below as usual: bash runs them before it stops.
  if (errors.length && /hook-integrity\s+store|hook-integrity[\\/]/.test(src)) return true;
  const words = [];
  const bodies = heredocs.map((h) => h.body ?? '');
  const texts = [];
  // The word after a redirection operator is its target, not an argument: `omc hook-integrity >/tmp/x store` runs the store. A here-document's
  // delimiter is in the token itself (target), not in the token list.
  const collect = (list) => {
    let redirTarget = false;
    for (const token of list) {
      if (token.type === 'redir') {
        redirTarget = token.target === undefined;
        continue;
      }
      if (token.type !== 'word') {
        redirTarget = false;
        continue;
      }
      const text = bashWordText(token.parts);
      if (!redirTarget) words.push(text);
      redirTarget = false;
      if (text.includes('hook-integrity') && text !== src) texts.push(text);
      for (const inner of subLists(token.parts)) collect(inner);
    }
  };
  collect(tokens);
  const joined = words.join(' ');
  if (/(?:^|\s)hook-integrity\s+store(?=\s|$)/.test(joined)) return true;
  // After a bin name (omc, omc-cli, oh-my-claudecode, oh-my-claudecode.js, the bundled cli.cjs: the whole last path segment) come the hook-integrity
  // word, which may itself be partly unreadable (hook-"$X"), and its verb. `--` is no verb: commander reads the word after it. A literal store is
  // refused. An unreadable verb (an expansion, or a brace such as {store,}) is refused only after a hook-integrity word with a literal part, so
  // `node "$ROOT/bridge/cli.cjs" "$A" "$B"` passes. A literal verify, another literal word or no word passes: `grep -rn hook-integrity "$DIR"` is a search.
  // A here-document body the tokenizer cannot read (an apostrophe in a commit message) keeps only the name rule above: its backtick name is text.
  if (!heredocBody || errors.length === 0) {
    const parts = joined.split(/\s+/).filter((w) => w !== '--');
    for (let i = 0; i + 1 < parts.length; i += 1) {
      if (!/(?:^|[\\/])(?:omc|omc-cli|oh-my-claudecode(?:\.js)?|cli\.cjs)$/.test(parts[i]) || !mayRead(parts[i + 1], 'hook-integrity')) continue;
      const verb = parts[i + 2];
      if (verb !== undefined && (verb === 'store' || (/[\u0000{]/.test(verb) && /[^\u0000]/.test(parts[i + 1])))) return true;
    }
  }
  for (const [list, fromBody] of [[bodies, true], [texts, false]]) {
    for (const text of list) if (text !== src && runsBaselineStore(text, depth + 1, fromBody)) return true;
  }
  return false;
}

// PowerShell words that write, move or remove a file: the cmdlets and their aliases. A move or a removal is in both lists.
const PS_REMOVE_OR_MOVE = /(?:^|[\s;|&(){}])(?:move-item|mi|mv|move|rename-item|rni|ren|remove-item|ri|rm|rd|rmdir|del|erase)(?=[\s;|&(){}]|$)/i;
const PS_WRITE = /(?:^|[\s;|&(){}])(?:set-content|sc|add-content|ac|out-file|tee-object|clear-content|new-item|ni|copy-item|cpi|cp|copy|move-item|mi|mv|move|rename-item|rni|ren|remove-item|ri|rm|rd|rmdir|del|erase)(?=[\s;|&(){}]|$)/i;
// The whole .omc or .omc/state directory as a path word: a trailing separator or a wildcard still names the whole directory, a child does not.
const OMC_WHOLE_DIRECTORY = /(?:^|[\s'"\/\\])\.omc(?:[\\/]state)?[\\/]?(?=$|[\s'";|&),}*])/i;

// A PowerShell text has no path scanner, so its words are judged: a command that names the baseline and writes it (a write cmdlet, a move,
// a removal, or a > or >> redirection), or that moves or removes the whole .omc or .omc/state directory, is refused.
function powerShellMutatesBaseline(text) {
  if (/hook-integrity/i.test(text) && (PS_WRITE.test(text) || />>?(?!&)/.test(text))) return true;
  return PS_REMOVE_OR_MOVE.test(text) && OMC_WHOLE_DIRECTORY.test(text);
}

// Hook integrity (OMC_HOOK_INTEGRITY=warn|enforce): the baseline directory <integrityStateDir()>/hook-integrity is written by the hooks
// and by omc hook-integrity only. A write tool call, or a shell command (Bash, Monitor with a command), that writes into that
// directory, into one of its parents (rm -rf of the state root) or by a wildcard that matches one of them is refused. So is a Bash command
// with a target the scanner cannot place (a variable, ~user, a relative path after a cd it cannot follow) when it names the baseline or .omc.
// A PowerShell command has no scanner: powerShellMutatesBaseline judges its words. Fail-open: an error gives no refusal.
async function evaluateHookIntegrityGuard(toolName, data, directory) {
  const toolInput = data?.tool_input ?? data?.toolInput;
  const shell = isShellCommandCall(toolName, toolInput);
  const powershell = toolName === 'PowerShell';
  if (!hookIntegrityMode(process.env) || (!shell && !powershell && !isWriteTool(toolName))) return null;
  try {
    const cwd = typeof data?.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
    const baselineDir = join(integrityStateDir(), 'hook-integrity');
    const command = shell || powershell ? (data?.tool_input?.command ?? data?.toolInput?.command) : null;
    const scanned = shell && typeof command === 'string' ? bashWriteTargets(tokenizeBash(command), { cwd, judge: integrityJudge }) : [];
    const paths = shell
      ? scanned.filter((target) => !target.unread).map((target) => target.path)
      : isWriteTool(toolName) ? absoluteWriteTargets(toolName, data, cwd).map((target) => target.path) : [];
    const inside = paths.some((path) => overlapsBaseline(path, baselineDir));
    const unreadNamed = scanned.some((target) => target.unread || !isAbsolute(target.path) || target.path.includes('\u0000'))
      && /hook-integrity|\.omc/.test(command);
    // `omc hook-integrity store` replaces the baseline from the current files, so a shell command that runs it is refused too, PowerShell included.
    const storesBaseline = typeof command === 'string' && runsBaselineStore(command);
    const psRefused = powershell && typeof command === 'string' && powerShellMutatesBaseline(command);
    if (!inside && !unreadNamed && !storesBaseline && !psRefused) return null;
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'hook-integrity: the baseline under the OMC state directory is written by the hooks and omc hook-integrity only.',
      },
    };
  } catch {
    return null;
  }
}

// The `input` text of a patch tool call (apply_patch). Empty when the call carries none.
function patchInputs(data) {
  return [data.tool_input, data.toolInput]
    .filter((input) => input !== null && typeof input === 'object' && !Array.isArray(input) && typeof input.input === 'string')
    .map((input) => input.input);
}

// Every file a patch names in its Add, Update, Delete and Move to headers, from both input fields (patchTargetsOf).
function patchWriteTargets(data) {
  return [data.tool_input, data.toolInput].flatMap(patchTargetsOf);
}

// Every path a write tool call names: its path fields (planWriteTargets), the files of its patch text (patchWriteTargets) and
// the files of its edit_file sections (editWriteTargets).
function writeToolTargets(toolName, data) {
  return [...planWriteTargets(data), ...patchWriteTargets(data), ...editWriteTargets(toolName, data), ...offloadWriteTargets(toolName, data)];
}

function offloadWriteTargets(toolName, data) {
  return OFFLOAD_WRITE_TOOL.test(toolName) ? [data.tool_input, data.toolInput].flatMap(offloadTargetsOf) : [];
}

function editWriteTargets(toolName, data) {
  return isEditFileTool(toolName) ? patchInputs(data).flatMap((input) => editFileTargets(input)) : [];
}

// TDD state hardening (OMC_TDD_GUARD_HARDEN=1, with the TDD guard on): the state and the rules change only by the hooks and by omc
// tdd-guard. Reading them stays allowed. It runs before the effect guard, so a call that both guards cover gets this text.
// `stateRoot` is the state root of the hook (resolveOmcStateRoot). Fail-open: an error gives no refusal.
async function evaluateTddHardening(toolName, data, directory, stateRoot) {
  if (!tddStateOn(process.env) || process.env.OMC_TDD_GUARD_HARDEN !== '1') return null;
  if (toolName !== 'Bash' && !isTddWriteCall(toolName, data.tool_input ?? data.toolInput)) return null;
  try {
    const rulesRoot = await resolveTddRulesRoot(directory);
    const guardCwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
    const target = tddStateTarget(toolName, data, guardCwd, { rulesDir: join(rulesRoot, 'tdd-guard'), stateRoot });
    if (target === null) return null;
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `[TDD GUARD] tdd-guard state and rules are changed by hooks and by omc tdd-guard only: "${target.path.slice(0, 300)}" is refused. Reading it stays allowed.`,
      },
    };
  } catch { return null; }
}

// Opt-in TDD guard (OMC_TDD_GUARD, lib/tdd-guard.mjs). The tdd skill arms it for the session; then a write to a guarded source
// file is refused until the test step the mode needs is recorded by the PostToolUse hooks. Only the state is read here.
// Fail-open: an error gives no refusal.
// `stateRoot` is the state root of the hook (resolveOmcStateRoot), which holds the session state. The rules and the instructions live under
// the rules root (resolveTddRulesRoot): the project's state root inside git or a workspace, else the .omc of the directory.
async function evaluateTddGuard(toolName, data, directory, stateRoot) {
  if (!tddStateOn(process.env)) return null;
  const mode = tddGuardMode(process.env);
  const model = tddModelOn(process.env);
  const stateDir = join(stateRoot, 'state');
  try {
    const rulesRoot = await resolveTddRulesRoot(directory);
    const sessionId = typeof data.session_id === 'string' && data.session_id !== '' ? data.session_id : undefined;
    const { readPath, writePath } = await resolveSessionStatePathsForHook(directory, TDD_STATE_NAME, sessionId, { fileName: TDD_STATE_FILE });
    if (toolName === 'Skill') {
      const toolInput = data.toolInput || data.tool_input || {};
      if (isTddSkill(toolInput.skill || toolInput.skill_name || toolInput.skillName || toolInput.command)) recordTddFields(writePath, ['skillAt']);
      return null;
    }
    const toolInput = data.tool_input ?? data.toolInput;
    // offload_task with a target writes one file, so it is judged like a Write of that file. Only this gate reads it: the PostToolUse
    // hooks do not count it as a test edit.
    const [offloadTarget] = OFFLOAD_WRITE_TOOL.test(toolName) ? offloadTargetsOf(toolInput) : [];
    if (toolName !== 'Bash' && offloadTarget === undefined && !isTddWriteCall(toolName, toolInput)) return null;
    const cwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
    const [writeTool, writeData] = offloadTarget === undefined
      ? [toolName, data]
      : ['Write', { tool_input: { file_path: resolve(offloadWriteRoot(cwd), offloadTarget) } }];
    const { rules, error: rulesError } = readTddRules(rulesRoot);
    if (rulesError !== null) appendGuardLogRow(data, toolName, stateDir, 'tdd-guard', { decision: 'rules-default', reason: rulesError });
    // A Bash command names every path its write targets name (the unread ones pass); a write call names its files (tddWriteTargets).
    const sources = toolName === 'Bash'
      ? bashWriteRels((data.toolInput || data.tool_input || {}).command, cwd).filter((rel) => isGuardedSource(rel, rules))
      : tddWriteTargets(writeTool, writeData, cwd).filter((rel) => isGuardedWrite(writeTool, rel, tddProjectRoot(cwd), rules));
    if (sources.length === 0) return null;
    // The state decides for the call, whatever its targets. The model check (OMC_TDD_GUARD_MODEL=1, loaded only while it is on) is asked
    // once for the call, with every guarded path in its prompt: one claude call per target would outlast the hook's time limit.
    const state = readTddState(readPath);
    let refusal = mode === null ? null : tddWriteRefusal(mode, state);
    if (refusal === null && model) {
      const { modelTddRefusal } = await import('./lib/tdd-model-guard.mjs');
      refusal = await modelTddRefusal({ rels: sources, data, state, rulesRoot });
    }
    if (refusal === null) return null;
    return {
      continue: true,
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusal },
    };
  } catch { return null; }
}

function evaluatePlanWriteGuard(toolName, data, directory, stateDir) {
  if (process.env.OMC_PLANNER_WRITE_GUARD !== '1' || !isWriteTool(toolName)) return null;
  try {
    const guardedTypes = planWriteGuardTypes();
    const agentTypes = [data?.agent_type, data?.agentType].filter((value) => typeof value === 'string').map((value) => value.trim()).filter(Boolean);
    const agentType = agentTypes.find((name) => guardedTypes.includes(name)) ?? agentTypes[0] ?? '';
    if (!agentType || !guardedTypes.includes(agentType)) {
      appendPlanWriteGuardRow(data, toolName, stateDir, {
        agent_type: agentType ? agentType.slice(0, 200) : null,
        decision: 'allow',
        reason: agentType ? 'agent_type not guarded' : 'no agent_type',
      });
      return null;
    }
    if (PATCH_UNDO_TOOL.test(toolName)) {
      const id = [data?.tool_input, data?.toolInput]
        .filter((input) => input !== null && typeof input === 'object' && !Array.isArray(input) && typeof input.id === 'string')
        .map((input) => input.id)[0] ?? '';
      appendPlanWriteGuardRow(data, toolName, stateDir, {
        agent_type: agentType.slice(0, 200),
        path: id.slice(0, 300),
        decision: 'deny',
      });
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[PLAN WRITE GUARD] The planner cannot undo patches; it may write only Markdown files under ${PLAN_WRITE_DIR}/.`,
        },
      };
    }
    const filePaths = writeToolTargets(toolName, data);
    // A patch whose text names no file cannot be checked, so it is refused rather than read as a call with no target.
    const unnamedPatch = filePaths.length === 0 && !isEditFileTool(toolName) && patchInputs(data).length > 0;
    if (filePaths.length === 0 && !unnamedPatch) return null;
    const cwd = writeGuardCwd(toolName, data, directory);
    const deniedPath = filePaths.find((candidate) => !planWritePathAllowed(candidate, cwd));
    const allowed = deniedPath === undefined && !unnamedPatch;
    const filePath = deniedPath ?? filePaths[0] ?? '';
    appendPlanWriteGuardRow(data, toolName, stateDir, {
      agent_type: agentType.slice(0, 200),
      path: filePath.slice(0, 300),
      decision: allowed ? 'allow' : 'deny',
    });
    if (allowed) return null;
    const reason = unnamedPatch
      ? `[PLAN WRITE GUARD] The patch names no file this guard can read, so it is refused. The planner may write only Markdown files under ${PLAN_WRITE_DIR}/.`
      : `[PLAN WRITE GUARD] The planner may write only Markdown files under ${PLAN_WRITE_DIR}/ (denied: "${filePath.slice(0, 200)}"). Write the plan to ${PLAN_WRITE_DIR}/<name>${PLAN_WRITE_EXT} instead.`;
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  } catch { return null; }
}

// A team worker of a read role (OMC_TEAM_ROLE, set by the team launch) is judged by the read-only profile only when the launch guarded it
// (OMC_TEAM_READ_GUARD=1: the guarded or probe switch, see isReadRoleGuarded). Under bypass the worker is not judged here. The team read
// profile (src/team/worker-permissions.ts) cannot deny Edit or Bash in its flags: the host allow rules would then also refuse the protocol
// write and the team API. So here Edit is allowed only under the worker's own directory, and Bash only as `omc team api` or a read-only
// command. A refusal is written to role-bash-guard.jsonl, and so is a failure of the check, which refuses the call too. Returns a deny
// output, null when the call passes, or undefined when this check does not judge the call.
function evaluateTeamReadWorker(toolName, data, stateDir) {
  if (process.env.OMC_TEAM_READ_GUARD !== '1') return undefined;
  const role = canonicalTeamRole(String(process.env.OMC_TEAM_ROLE ?? '').trim());
  if (role === '') return undefined;
  const profile = parseRoleBashRoles(DEFAULT_ROLE_BASH_GUARD_ROLES).get(`oh-my-claudecode:${role}`);
  if (profile !== 'readonly' || !roleGuardsTool(profile, toolName)) return undefined;
  const workerName = String(process.env.OMC_TEAM_WORKER ?? '').split('/').pop();
  const stateRoot = String(process.env.OMC_TEAM_STATE_ROOT ?? '').trim();
  const ownWorkerDir = stateRoot && workerName ? join(stateRoot, 'workers', workerName) : undefined;
  const base = { team_role: role.slice(0, 200), profile };
  const deny = (reason) => ({
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[ROLE BASH] team worker ${role} runs with a read-only shell: ${reason}. Allowed: ${roleBashAllowedSummary(profile, interceptCoveredCommands(bashInterceptRules().rules))}.`,
    },
  });
  try {
    const verdict = evaluateRoleToolCall(profile, toolName, data.tool_input ?? data.toolInput, { teamApi: true, ownWorkerDir, cwd: typeof data.cwd === 'string' && data.cwd ? data.cwd : data.directory });
    if (verdict.ok) return null;
    appendGuardLogRow(data, toolName, stateDir, 'role-bash-guard', { ...base, decision: 'deny', reason: verdict.reason.slice(0, 300) });
    return deny(verdict.reason);
  } catch (error) {
    const reason = String(error?.message ?? error).slice(0, 300);
    appendGuardLogRow(data, toolName, stateDir, 'role-bash-guard', { ...base, decision: 'error', reason });
    return deny(`the guard failed (${reason})`);
  }
}

// Team worker delegation deny (OMC_TEAM_WORKER or OMX_TEAM_WORKER, set by the team launch): a worker completes its task in its own session and does not
// spawn sub-agents, under either delegation tool name (worker-bootstrap.ts: "Do NOT spawn sub-agents"). The installed template
// (templates/hooks/pre-tool-use.mjs) and the bridge apply the same rule. This is not the read-role profile above, which only applies
// under OMC_TEAM_READ_GUARD=1 and only to the shell and edit tools. Returns a deny output, or null when the call is not judged.
function evaluateTeamWorkerDelegation(toolName) {
  if (toolName !== 'Task' && toolName !== 'Agent') return null;
  const worker = String(process.env.OMC_TEAM_WORKER || process.env.OMX_TEAM_WORKER || '').trim();
  if (!worker) return null;
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Worker ${worker} cannot spawn/delegate Task/Agent calls in worker mode.`,
    },
  };
}

// The checks of the Bash tool for one bash command of a sandbox run that this hook makes: { deny } with the reason, or { notes } for the
// context of the call. The git guardrails are not among them: the git-guardrails hook judges the sandbox tools too (hooks.json matcher).
async function bashCommandChecks(command, data, cwd, stateDir) {
  const notes = [];
  if (process.env.OMC_SHELL_CHECKS === '1') {
    const { runShellChecks } = await import('./lib/shell-checks.mjs');
    const verdict = runShellChecks('Bash', { tool_name: 'Bash', tool_input: { command }, cwd }, { logDir: join(stateDir, 'shell-checks') });
    if (verdict?.decision === 'deny' && verdict.reason) return { deny: verdict.reason };
    if (verdict?.context) notes.push(verdict.context);
  }
  if (process.env.OMC_ROOT_SEARCH_GUARD === '1') {
    const { rootSearchTarget } = await import('./lib/root-search.mjs');
    const rootHit = rootSearchTarget('Bash', { command }, { cwd });
    if (rootHit) return { deny: rootHit.reason };
  }
  if (process.env.OMC_PR_AUTHORITY_GATE === '1') {
    try {
      const { evaluatePrAuthorityGate } = await import('./lib/pr-authority-gate.mjs');
      const gate = evaluatePrAuthorityGate(command, cwd, 'Bash');
      if (gate) return { deny: gate.reason };
    } catch { /* fail-open, as for a Bash call */ }
  }
  return { notes };
}

// The PR authority gate of a sandbox_batch command that follows another command of the batch (OMC_PR_AUTHORITY_GATE=1). The gate reads each
// command alone, so the check happens here, at the split of the batch, where the position of the command is known. Fail-open, as the gate above.
async function batchPrCreateDenial(command) {
  if (process.env.OMC_PR_AUTHORITY_GATE !== '1') return null;
  try {
    const { evaluatePrCreateAfterOtherCommand } = await import('./lib/pr-authority-gate.mjs');
    return evaluatePrCreateAfterOtherCommand(command)?.reason ?? null;
  } catch {
    return null;
  }
}

// Sandbox guard (sandbox_run and sandbox_batch of this server, judged while the sandbox-run group is enabled). A python or node program that
// imports a module on the deny list is refused. A bash run gets the checks of the Bash tool (bashCommandChecks), the Bash intercept
// (OMC_BASH_INTERCEPT) included; the role profiles of a bash run are in evaluateRoleBashGuard. Returns the hook output of a deny, or null;
// the notes of the checks ride on the output of a passing call. In the careful mode (sessionGuard) the label of a destructive bash run is
// kept in sandboxCarefulLabel, and main asks with it after every guard that can refuse the call has passed, as for a Bash call. The git
// guardrails of a bash run are judged by the git-guardrails hook. Fail-open: an error here passes the call.
let sandboxCarefulLabel = null;

async function evaluateSandboxGuard(toolName, data, stateDir, sessionGuard, directory) {
  sandboxCarefulLabel = null;
  if (!SANDBOX_TOOL_PATTERN.test(toolName)) return null;
  if (!isToolGroupEnabled('sandbox-run', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) return null;
  try {
    const rules = bashInterceptRules().rules;
    const cwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
    const notes = [];
    let careful = null;
    for (const [index, run] of sandboxRuns(toolName, data.tool_input ?? data.toolInput).entries()) {
      let reason = sandboxImportDenial(run.language, run.code);
      if (!reason && run.language === 'bash' && index > 0) reason = await batchPrCreateDenial(run.code);
      if (!reason && run.language === 'bash') {
        reason = denyBashCommand(run.code, rules)?.reason ?? null;
        if (!reason) {
          const checks = await bashCommandChecks(run.code, data, cwd, stateDir);
          reason = checks.deny ?? null;
          notes.push(...(checks.notes ?? []));
        }
        if (!reason && sessionGuard?.careful && careful === null) careful = carefulLabel(run.code) || null;
      }
      if (!reason) continue;
      appendGuardLogRow(data, toolName, stateDir, 'sandbox-guard', { decision: 'deny', reason: reason.slice(0, 300) });
      return {
        continue: true,
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
      };
    }
    if (notes.length) shellCheckContext = [shellCheckContext, ...notes].filter(Boolean).join('\n\n');
    sandboxCarefulLabel = careful;
  } catch (error) {
    appendGuardLogRow(data, toolName, stateDir, 'sandbox-guard', { decision: 'error', reason: String(error?.message ?? error).slice(0, 300) });
  }
  return null;
}

// Role Bash guard (OMC_ROLE_BASH_GUARD=shadow|deny|off, shadow by default; roles in OMC_ROLE_BASH_GUARD_ROLES, see role-bash-guard.mjs). A call of a
// role in the map that the profile judges adds one row to role-bash-guard.jsonl: allow, would-deny (shadow) or deny (deny mode,
// which refuses the call; a PowerShell call is only logged). Tools the profile does not judge, and calls without a listed agent_type, add no row.
function evaluateRoleBashGuard(toolName, data, stateDir) {
  const teamWorker = evaluateTeamReadWorker(toolName, data, stateDir);
  if (teamWorker) return teamWorker;
  const mode = roleBashGuardMode();
  if (mode === 'off') return null;
  const agentType = typeof data?.agent_type === 'string' ? data.agent_type.trim() : '';
  const profile = agentType ? roleBashGuardRoles().get(agentType) : undefined;
  if (profile === undefined || !roleGuardsTool(profile, toolName)) return null;
  const base = { agent_type: agentType.slice(0, 200), profile };
  try {
    const verdict = evaluateRoleToolCall(profile, toolName, data.tool_input ?? data.toolInput, { cwd: typeof data.cwd === 'string' && data.cwd ? data.cwd : data.directory });
    if (verdict.ok) {
      appendGuardLogRow(data, toolName, stateDir, 'role-bash-guard', { ...base, decision: 'allow' });
      return null;
    }
    // A verdict with enforce false (PowerShell) is only logged, in every mode.
    const enforced = mode === 'deny' && verdict.enforce !== false;
    appendGuardLogRow(data, toolName, stateDir, 'role-bash-guard', { ...base, decision: enforced ? 'deny' : 'would-deny', reason: verdict.reason.slice(0, 300) });
    if (!enforced) return null;
    const shell = profile === 'readonly' ? 'a read-only shell' : 'a restricted shell';
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `[ROLE BASH] ${agentType} runs with ${shell}: ${verdict.reason}. Allowed: ${roleBashAllowedSummary(profile, interceptCoveredCommands(bashInterceptRules().rules))}.`,
      },
    };
  } catch (error) {
    // a failure of the guard passes the call, and the row says so
    appendGuardLogRow(data, toolName, stateDir, 'role-bash-guard', { ...base, decision: 'error', reason: String(error?.message ?? error).slice(0, 300) });
    return null;
  }
}

// Opt-in plan phase write guard (OMC_PLAN_PHASE_WRITE_GUARD=1). While ralplan, or deep-interview in its deep-interview phase,
// is live for the session, a call without agent_type (the main session) may write only inside the OMC state root, the plan
// directories of planDirectories, the planOutput.directory copy target inside the project (planOutputRoots) and the project memory directories under the Claude config directory. Live means active,
// not stale (see isStaleModeState) and not awaiting confirmation. A live state of any other mode in MODE_STATE_FILES or of
// autoresearch silences the guard: that mode is the work the planning hands to. Only the write tools (isWriteTool) are checked.
const PLAN_PHASE_MODES = [
  { mode: 'ralplan', phase: null },
  { mode: 'deep-interview', phase: 'deep-interview' },
];
const PLAN_PHASE_SILENCING_STATE_FILES = [...MODE_STATE_FILES, 'autoresearch-state.json'];

function isLiveModeState(state) {
  return state?.active === true && !isStaleModeState(state);
}

function activePlanPhaseMode(stateDir, sessionId) {
  for (const { mode, phase } of PLAN_PHASE_MODES) {
    const { state } = readSessionModeState(stateDir, mode, sessionId);
    if (!isLiveModeState(state) || isAwaitingConfirmation(state)) continue;
    if (phase !== null && state.current_phase !== phase) continue;
    return mode;
  }
  return null;
}

function otherModeLive(stateDir, sessionId) {
  return PLAN_PHASE_SILENCING_STATE_FILES.some((file) => {
    const mode = file.slice(0, -'-state.json'.length);
    return isLiveModeState(readSessionModeState(stateDir, mode, sessionId).state);
  });
}

// Project memory directories: <config dir>/projects/<project>/memory, the auto memory layout of Claude Code.
function claudeMemoryDirectories() {
  const projects = join(getClaudeConfigDir(), 'projects');
  try {
    return readdirSync(projects, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(projects, entry.name, 'memory'));
  } catch {
    return [];
  }
}

// acp_run (the MCP tool of the acp group) runs an external agent with that agent's own permissions. It is refused in plan
// mode, for an agent type whose definition disallows both Write and Edit, and for an agent type whose definition has no readable header, so
// such an agent cannot write through ACP.
const ACP_RUN_TOOL_RE = /(?:^|__)acp_run$/;

// The disallowedTools of an agent type: [] when it has no definition file, null when the definition exists but its frontmatter cannot be
// read (a FIFO, an unreadable file, a file with no header block, or a header that does not close within FRONTMATTER_READ_LIMIT).
// readAgentFrontmatter reads only a regular file, so a FIFO in place of the definition cannot block the hook.
function agentDisallowedTools(subagentType) {
  const agentType = String(subagentType ?? '').trim().replace(/^oh-my-claudecode:/, '');
  if (!/^[a-zA-Z0-9_-]+$/.test(agentType)) return [];
  const agentFile = getPluginAgentDirs().map((dir) => join(dir, `${agentType}.md`)).find((file) => existsSync(file));
  if (!agentFile) return [];
  const frontmatter = readAgentFrontmatter(agentFile);
  if (frontmatter === null) return null;
  const line = /^disallowedTools:[ \t]*(.*)$/m.exec(frontmatter)?.[1] ?? '';
  return line.split(',').map((name) => name.trim()).filter(Boolean);
}

// planOutput.directory as the config loader (src/config/loader.ts) merges the files: the project layer overrides the user
// layer. A planOutput section that is not an object replaces the whole section, and the first layer that sets directory
// decides its value even when it is blank or not a string. A lower layer's value then never applies.
function effectivePlanOutputDirectory(cwd) {
  for (const path of omcJsoncFiles(cwd)) {
    const config = readJsoncObject(path);
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
    if (!Object.hasOwn(config, 'planOutput')) continue;
    const planOutput = config.planOutput;
    if (planOutput === null || typeof planOutput !== 'object' || Array.isArray(planOutput)) return undefined;
    if (!Object.hasOwn(planOutput, 'directory')) continue;
    return planOutput.directory;
  }
  return undefined;
}

// The planOutput.directory copy target (src/config/plan-output.ts): a value that is not text or that getPlanOutputDirectory
// rejects (absolute, `~`, or with `..`) gives no root. The root is the real path of the directory, and it is a root only when
// it lies strictly inside the project: a link that leads out of the project, or the project itself, gives none.
function planOutputRoots(cwd) {
  const directory = effectivePlanOutputDirectory(cwd);
  if (typeof directory !== 'string') return [];
  const value = directory.trim();
  if (value === '' || value.includes('..') || value.startsWith('~') || isAbsolute(value)) return [];
  const project = walkKernelPath(cwd, cwd);
  const real = walkKernelPath(resolve(cwd, value), cwd);
  return project !== null && real !== null && insideRoot(real, project) ? [real] : [];
}

function planPhaseWriteRoots(stateDir, cwd) {
  const roots = [dirname(stateDir), ...planDirectories(cwd).map((entry) => entry.path), ...claudeMemoryDirectories()]
    .map((root) => walkKernelPath(root, cwd))
    .filter((root) => root !== null);
  return [...roots, ...planOutputRoots(cwd)];
}

function insideRoot(path, root) {
  const rel = relative(root, path);
  return rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel);
}

// The raw path and the normalized path, each as the kernel resolves it (a link followed where it stands, see walkKernelPath),
// must lie inside a real root. No extension condition applies: the roots are the directories the guard trusts.
function omcWritePathAllowed(filePath, roots, cwd) {
  const resolved = [walkKernelPath(filePath, cwd), walkKernelPath(resolve(cwd, filePath), cwd)];
  return resolved.every((real) => real !== null && roots.some((root) => insideRoot(real, root)));
}

function evaluatePlanPhaseWriteGuard(toolName, data, directory, stateDir, sessionId) {
  if (process.env.OMC_PLAN_PHASE_WRITE_GUARD !== '1' || !isWriteTool(toolName)) return null;
  try {
    const hasAgentType = [data?.agent_type, data?.agentType].some((value) => typeof value === 'string' && value.trim() !== '');
    if (hasAgentType) return null;
    const mode = activePlanPhaseMode(stateDir, sessionId);
    if (mode === null || otherModeLive(stateDir, sessionId)) return null;
    if (PATCH_UNDO_TOOL.test(toolName)) {
      appendPlanWriteGuardRow(data, toolName, stateDir, {
        point: 'plan-phase-write-guard',
        agent_type: null,
        mode,
        path: '',
        decision: 'deny',
      });
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[PLAN PHASE WRITE GUARD] ${mode} planning is active in this session, so apply_patch_undo is refused. Code changes wait until the user approves them and the work moves to an execution mode. To stop planning, the user runs /oh-my-claudecode:cancel.`,
        },
      };
    }
    const filePaths = writeToolTargets(toolName, data);
    if (filePaths.length === 0) return null;
    const cwd = writeGuardCwd(toolName, data, directory);
    const roots = planPhaseWriteRoots(stateDir, cwd);
    const deniedPath = filePaths.find((candidate) => !omcWritePathAllowed(candidate, roots, cwd));
    if (deniedPath === undefined) return null;
    appendPlanWriteGuardRow(data, toolName, stateDir, {
      point: 'plan-phase-write-guard',
      agent_type: null,
      mode,
      path: deniedPath.slice(0, 300),
      decision: 'deny',
    });
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `[PLAN PHASE WRITE GUARD] ${mode} planning is active in this session, so this write is refused. Write the plan to ${PLAN_WRITE_DIR}/ instead. Code changes wait until the user approves them and the work moves to an execution mode. To stop planning, the user runs /oh-my-claudecode:cancel.`,
      },
    };
  } catch { return null; }
}

function evaluateAcpRunGuard(toolName, data, stateDir) {
  // Off unless OMC_ACP=1: without the switch no omc acp_run tool exists, and a foreign tool of the same name is not ours to refuse.
  if (process.env.OMC_ACP !== '1') return null;
  if (!ACP_RUN_TOOL_RE.test(toolName ?? '')) return null;
  let reason = null;
  if (data?.permission_mode === 'plan') {
    reason = 'plan mode';
  } else {
    const agentType = data?.agent_type ?? data?.agentType;
    const disallowed = agentDisallowedTools(agentType);
    if (disallowed === null) {
      reason = `the definition of agent type "${agentType}" has no readable header`;
    } else if (disallowed.includes('Write') && disallowed.includes('Edit')) {
      reason = `agent type "${agentType}" disallows Write and Edit`;
    }
  }
  if (!reason) return null;
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denialReasonWithCounter('acp-run', `[ACP RUN] acp_run is not allowed here (${reason}); an ACP run works with the agent's own permissions.`, data, stateDir),
    },
  };
}

// The egress tools an off-record session refuses (docs/JEV.md, "Off-record sessions"). An MCP tool name is mcp__<server>__<tool>:
// the tool is the part after the last "__". Hindsight has three tools, all with the hindsight_ prefix.
const OFF_RECORD_EGRESS_TOOLS = new Set(['telegram_send_file', 'message_channel', 'room_send', 'artifact_publish', 'semantic_search', 'external_memory_search', 'external_memory_get', 'external_memory_forget', 'acp_run', 'effect_commit', 'ha_call_service', 'generate_image', 'x_read', 'video_generate', 'music_generate', 'generate_music', 'remote_task', 'github_publish', 'gitlab_write', 'voice_call', 'tts', 'a2a_send', 'a2a_status', 'a2a_cancel']);
// The memory write tools an off-record session refuses while OMC_MEMORY=1 (memorySwitch('memory')). These write on every call.
// The list mirrors MEMORY_WRITE_TOOL_NAMES in src/tools/http-invoke.ts.
const MEMORY_WRITE_TOOLS = new Set(['memory_feedback', 'project_memory_write', 'project_memory_add_directive', 'project_memory_remove_directive', 'notepad_write_priority', 'notepad_write_working', 'notepad_write_manual', 'notepad_prune', 'wiki_ingest', 'wiki_add', 'wiki_delete', 'wiki_lifecycle', 'shared_memory_write', 'shared_memory_delete', 'shared_memory_cleanup']);
// The tools that also read: a call reads only when its action is one of the listed ones, so a missing or unknown action writes.
// Tools whose write depends on another argument are in isMemoryWriteCall. The list mirrors MEMORY_READ_ACTIONS in src/tools/http-invoke.ts.
const MEMORY_READ_ACTIONS = new Map([['memory_entry', ['show', 'list', 'history', 'neighbors']], ['memory_conflicts', ['list']], ['memory_blacklist', ['list']], ['wiki_claim', ['get']]]);
function offRecordEgressToolName(toolName) {
  const name = String(toolName || '');
  return name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
}
// The voice_call actions that hand nothing to the call: get_status reads the local call store, and end_call hangs up, which stops
// the audio of a call that is already running. end_call with text, a task or a pane is refused like every other action.
function endsOrReadsVoiceCall(input) {
  if (input?.action === 'get_status') return true;
  return input?.action === 'end_call' && input.text === undefined && input.task === undefined && input.pane === undefined;
}
// Whether a call to a memory tool writes. memory_save previews with preview: true; wiki_evidence writes on attach and on reconcile
// with dryRun false (its default is a report); wiki_graph writes on export, wiki_merge on apply, wiki_relation_audit with verdicts and
// wiki_lint with writeReports. Everything else reads.
function isMemoryWriteCall(tool, toolInput) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  if (MEMORY_WRITE_TOOLS.has(tool)) return true;
  if (MEMORY_READ_ACTIONS.has(tool)) return !MEMORY_READ_ACTIONS.get(tool).includes(input.action);
  switch (tool) {
    case 'memory_save': return input.preview !== true;
    case 'wiki_evidence': return input.action === 'attach' || (input.action === 'reconcile' && input.dryRun === false);
    case 'wiki_graph': return input.op === 'export';
    case 'wiki_merge': return input.op === 'apply';
    case 'wiki_relation_audit': return Array.isArray(input.verdicts);
    case 'wiki_lint': return input.writeReports === true;
    default: return false;
  }
}
// The refusal of an egress tool call, or of a memory write, in an off-record session. The session is the one of the hook input (data.session_id), never
// CLAUDE_CODE_SESSION_ID: an MCP server keeps the id it had at its start. Undefined when the call may go on.
function offRecordEgressRefusal(data) {
  const tool = offRecordEgressToolName(data?.tool_name ?? data?.toolName);
  const toolInput = data?.tool_input ?? data?.toolInput;
  const memoryWrite = memorySwitch('memory') && isMemoryWriteCall(tool, toolInput);
  if (!memoryWrite && !OFF_RECORD_EGRESS_TOOLS.has(tool) && !tool.startsWith('hindsight_')) return undefined;
  if (tool === 'voice_call' && endsOrReadsVoiceCall(toolInput)) return undefined;
  const sessionId = typeof data?.session_id === 'string' ? data.session_id : typeof data?.sessionId === 'string' ? data.sessionId : '';
  // A marker that cannot be read counts as present, as in every other gate: the call is refused.
  if (!offRecordMarkedSync(sessionId)) return undefined;
  if (memoryWrite) return `[OFF-RECORD] this session is off-record: ${tool} writes memory, so the call is refused. Send "omc: on-record" to write again.`;
  return `[OFF-RECORD] this session is off-record: ${tool} sends nothing out, so the call is refused.`;
}
// Whether media_read would send the audio to a remote OMC_VOICE_STT_URL: the rules of transcribe (src/voice/stt.ts) and speechEnv
// (src/tools/media-frames.ts).
function sendsSpeechOut(env) {
  const url = env.OMC_VOICE_STT_URL?.trim();
  if (!url || env.OMC_VOICE_STT_CMD?.trim() || isLoopbackJevEndpoint(url)) return false;
  return env.OMC_MEDIA_ASK_REMOTE !== '1' || env.OMC_MEDIA_REMOTE === '1';
}
// The refusal of media_read in an off-record session while it would send the audio out. The tool checks the session too, but its
// server can hold the id of an earlier session, so the session of the hook input decides here.
function offRecordSpeechRefusal(data) {
  if (offRecordEgressToolName(data?.tool_name ?? data?.toolName) !== 'media_read' || !sendsSpeechOut(process.env)) return undefined;
  if (!offRecordMarkedSync(data?.session_id ?? data?.sessionId)) return undefined;
  return '[OFF-RECORD] this session is off-record: media_read can send the audio to OMC_VOICE_STT_URL, so the call is refused. media_frame still takes single frames.';
}
// The PreToolUse output that refuses an egress call, or undefined when the call may go on.
function offRecordDenyOutput(data) {
  const reason = offRecordEgressRefusal(data) ?? offRecordSpeechRefusal(data);
  if (!reason) return undefined;
  return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

// Opt-in standing consents (OMC_STANDING_CONSENTS=1): the consent log is out of the model's reach. It sits in the Claude config
// directory, which acceptEdits writes without a prompt, so a write there could grant a consent. The name is the one of
// src/lib/standing-consents.ts. A write to the log (or a link to it), or a Bash, PowerShell or Monitor command, or a sandbox_run or sandbox_batch program of any language, that names
// it in any letter case or runs `consent grant` (through any entry point, and by design also as text of another command),
// is denied. These are name checks: a write that reaches the log without naming it (a glob, a variable, a script the model
// writes and runs) is not caught. The log path is resolved as the kernel reaches it (walkKernelPath).
const CONSENT_LOG_NAME = 'consents.jsonl';
// The text names the consent log in any letter case, or runs `consent grant`.
function namesConsentLog(text) {
  return text.toLowerCase().includes(CONSENT_LOG_NAME) || /\bconsent\s+grant\b/i.test(text);
}
function evaluateConsentLogGuard(toolName, data, directory) {
  if (process.env.OMC_STANDING_CONSENTS !== '1') return null;
  try {
    const logPath = walkKernelPath(join(getClaudeConfigDir(), CONSENT_LOG_NAME), directory);
    if (logPath === null) return null;
    const cwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
    let hit = false;
    if (isWriteTool(toolName)) {
      // A file system that ignores letter case (macOS, Windows) reads any case of the name as the log, and the log may not exist yet.
      hit = writeTargetPaths(toolName, data, directory).some((target) => walkKernelPath(target, cwd)?.toLowerCase() === logPath.toLowerCase());
    } else if (toolName === 'Bash' || toolName === 'PowerShell' || toolName === 'Monitor') {
      const command = (data.tool_input ?? data.toolInput)?.command;
      hit = typeof command === 'string' && namesConsentLog(command);
    } else if (SANDBOX_TOOL_PATTERN.test(toolName)) {
      // Each program of a sandbox call (bash, python or node) is text, read by the same rule.
      hit = sandboxRuns(toolName, data.tool_input ?? data.toolInput).some((run) => namesConsentLog(run.code));
    }
    if (!hit) return null;
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '[CONSENT] The standing consent log is written only by the user, through omc consent grant in a terminal. This call is refused.',
      },
    };
  } catch { return null; }
}

// The human reward record (omc ultragoal reward apply) is written by the user, from a terminal, never by an agent. Opt-in:
// the guard runs only with OMC_REWARD_GUARD=1. When it runs it denies a write tool call on a decisions.jsonl of an ultragoal
// directory of a state root (.omc/ultragoal/, or $OMC_STATE_DIR/<project>/ultragoal/ when OMC_STATE_DIR is set; plans/<id>/ under either), with the target resolved as the kernel reaches it, and a Bash
// or PowerShell command that runs `reward apply` after `ultragoal` (options may sit between) at the start of a command.
// A Bash or PowerShell command that names decisions.jsonl and writes to it is denied too. The routes are matched in the
// text of the command, in any project: a redirect when decisions.jsonl is its target, cp, mv, ln, install and rsync when it
// is the last argument, tee, sed -i, perl -i, awk -i inplace, dd of=, truncate, and the write calls of an interpreter or of
// PowerShell. A read with a write-looking word (a redirect to another file, cp from the file, open for reading) is allowed.
// The guard sees only the text of the command: a script file written by an earlier call, a path built at run time, a pty
// wrapper, and a command that puts a non-option word between the CLI and `ultragoal`, are not seen. Quotes are not read: a `;`, `&`, `|` or `(` inside them counts as a separator, and a heredoc line that starts with
// the phrase is read as one.
const REWARD_DECISIONS_FILE = /[\\/]ultragoal[\\/](?:plans[\\/][^\\/]+[\\/])?decisions\.jsonl$/;
// An option's value never starts with a dash: a value that could also be read as the next option made the loop below
// backtrack exponentially on a long run of options.
const REWARD_APPLY_COMMAND = /(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*[^\s;&|()'"\n]+\s+(?:[^\s;&|()'"\n]+\s+)?(?:-[^\s;&|()'"\n]+\s+(?:[^\s;&|()'"\n-][^\s;&|()'"\n]*\s+)?)*ultragoal\b[^;&|\n]*\breward\s+apply\b/;
const REWARD_WRITE_ROUTE = new RegExp([
  String.raw`(?:^|[^<&=\-])>>?\s*['"]?[^\s;&|<>'"]*decisions\.jsonl`,
  String.raw`\btee\b[^;&|\n]*decisions\.jsonl`,
  String.raw`\bsed\b[^|;&\n]*\s-i`,
  String.raw`\bperl\b[^;&|\n]*\s-\w*i`,
  String.raw`\bawk\b[^;&|\n]*-i\s*inplace`,
  String.raw`\bdd\b[^;&|\n]*\bof=\S*decisions\.jsonl`,
  String.raw`\btruncate\b[^;&|\n]*decisions\.jsonl`,
  String.raw`\b(?:cp|mv|ln|install|rsync)\b[^;&|\n]*decisions\.jsonl['"]?\s*(?:$|[;&|\n])`,
  String.raw`\b(?:write|append)\w*\s*\(`,
  String.raw`\bfile_put_contents\b|\bcreateWriteStream\b`,
  String.raw`\bopen\w*\s*\([^)]*,\s*['"][wax+]`,
  String.raw`\b(?:os\.(?:replace|rename)|shutil\.\w+|copyFile\w*|rename\w*)\s*\(`,
  String.raw`\b(?:Set-Content|Add-Content|Out-File|Tee-Object|Copy-Item|Move-Item|Rename-Item|Clear-Content)\b`,
  String.raw`\[(?:System\.)?IO\.File\]::\w*(?:Write|Append|Copy|Move|Replace|Create)`,
].join('|'), 'i');
function evaluateRewardRecordGuard(toolName, data, directory) {
  if (process.env.OMC_REWARD_GUARD !== '1') return null;
  try {
    let hit = false;
    if (isWriteTool(toolName)) {
      hit = writeTargetPaths(toolName, data, directory).some((target) => {
        const resolved = walkKernelPath(target, directory);
        return resolved !== null && REWARD_DECISIONS_FILE.test(resolved);
      });
    } else if (toolName === 'Bash' || toolName === 'PowerShell') {
      const command = (data.tool_input ?? data.toolInput)?.command;
      hit = typeof command === 'string' && (REWARD_APPLY_COMMAND.test(command) || (command.includes('decisions.jsonl') && REWARD_WRITE_ROUTE.test(command)));
    }
    if (!hit) return null;
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '[REWARD] The human reward is recorded by the user, from a terminal (omc ultragoal reward apply). This call is refused.',
      },
    };
  } catch { return null; }
}

async function main() {
  // DISABLE_OMC=1 switches the whole hook off, the off-record refusal included.
  if (process.env.DISABLE_OMC === '1') {
    emitPreToolUseOutput({ continue: true }, null);
    return;
  }

  // Skip guard: check OMC_SKIP_HOOKS env var (see issue #838). A skipped hook still refuses the egress tools of an
  // off-record session, which needs OMC_OFF_RECORD=1; the payload is read only then.
  const _skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(s => s.trim());
  if (_skipHooks.includes('pre-tool-use')) {
    let data = null;
    if (offRecordSwitchOn()) {
      try { data = JSON.parse(await readStdin()); } catch { data = null; }
    }
    const deny = data ? offRecordDenyOutput(data) : undefined;
    emitPreToolUseOutput(deny ?? { continue: true }, deny ? data : null);
    return;
  }

  // Renew this session's cache-occupancy record while its owner runs, so a foreign reader does not expire an occupied root after 30 days.
  try {
    if (process.env.CLAUDE_PLUGIN_ROOT) renewCacheOccupancy(process.env.CLAUDE_PLUGIN_ROOT, getClaudeConfigDir());
  } catch { /* occupancy renewal is best-effort */ }

  let data = {};
  let input = '';
  try {
    input = await readStdin();
    // An off-record session refuses the egress tools before the context and the state root are read.
    data = {};
    try { data = JSON.parse(input); } catch {}
    const offRecordDeny = offRecordDenyOutput(data);
    if (offRecordDeny) {
      emitPreToolUseOutput(offRecordDeny, data);
      return;
    }
    contextText = await loadContextText();
    secretCommandRules = await loadSecretCommandRules();

    const toolName = extractJsonField(input, 'tool_name') || extractJsonField(input, 'toolName', 'unknown');
    const directory = extractJsonField(input, 'cwd') || extractJsonField(input, 'directory', process.cwd());

    // Opt-in SSH agent link (OMC_SSH_AGENT_LINK=1): a Bash or Monitor call repoints the stable agent link to a live socket. The module is not
    // loaded without the variable, and a failure here does not change the verdict of this hook.
    if ((toolName === 'Bash' || toolName === 'Monitor') && process.env.OMC_SSH_AGENT_LINK === '1') {
      try {
        const { refreshAgentLink, stableAgentPath } = await import('./lib/ssh-agent-link.mjs');
        const stablePath = stableAgentPath(process.env);
        if (stablePath !== null) await refreshAgentLink({ ...process.env, SSH_AUTH_SOCK: stablePath });
      } catch {
        // the agent link is advisory
      }
    }

    // The shared checkout guard (OMC_SHARED_CHECKOUT_GUARD=1) records the checkout this session works in. A subagent has its own copy and leaves the
    // session's entry alone. A failure here does not change the verdict of this hook.
    if (process.env.OMC_SHARED_CHECKOUT_GUARD === '1' && isValidSessionId(data?.session_id) && !(data?.agent_id || data?.agentId)) {
      try {
        const { recordSessionCheckout } = await import('./lib/shared-checkout-guard.mjs');
        recordSessionCheckout({ sessionId: data.session_id, cwd: directory });
      } catch {
        // The entry is a hint: the previous one stays.
      }
    }

    // Resolve the .omc state root once, honoring OMC_STATE_DIR.
    // All helpers receive stateDir so they stay in sync with the centralized
    // resolver used by session-start.mjs and persistent-mode (issue #2518, PR #2532).
    const omcRoot = await resolveOmcStateRoot(directory);
    const stateDir = join(omcRoot, 'state');
    await prepareBackgroundLimit(data, directory, omcRoot);

    // Opt-in plan turn guard (OMC_PLAN_TURN_GUARD=1): the last main-thread tool of a plan-mode turn.
    await recordTurnTool(data);
    await setJevHookContext(data);
    await resolveJevSessionFiles(data, directory);
    if (process.env.OMC_KEEP_AWAKE === '1') {
      try {
        const { touchLease, deliverSystemMessage } = await import('./lib/keep-awake.mjs');
        const notice = touchLease(data.session_id, 900);
        if (notice) deliverSystemMessage(notice);
      } catch { /* keep-awake never breaks the hook */ }
    }

    // Hook integrity (OMC_HOOK_INTEGRITY=warn|enforce) refuses first: a command that reaches its guard files is refused with its reason,
    // not with the effect guard's.
    const integrityDeny = await evaluateHookIntegrityGuard(toolName, data, directory);
    if (integrityDeny) {
      integrityDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('hook-integrity', integrityDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(integrityDeny, data);
      return;
    }
    // TDD state hardening (OMC_TDD_GUARD_HARDEN=1) runs before the effect guard below: a call both guards cover gets the TDD text.
    const tddHardeningDeny = await evaluateTddHardening(toolName, data, directory, omcRoot);
    if (tddHardeningDeny) {
      tddHardeningDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('tdd-guard', tddHardeningDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(tddHardeningDeny, data);
      return;
    }

    // Team worker delegation deny: a team worker (OMC_TEAM_WORKER) does not spawn sub-agents through Task or Agent. The same rule as the
    // installed template's worker guard, placed before the guards below so the worker gets this reason and not a later one.
    const teamWorkerDelegationDeny = evaluateTeamWorkerDelegation(toolName);
    if (teamWorkerDelegationDeny) {
      teamWorkerDelegationDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('team-worker-delegation', teamWorkerDelegationDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(teamWorkerDelegationDeny, data);
      return;
    }

    // Effect acceptance guard (.omc/effect-accept.json): a protected Bash or MCP call is denied before it runs, so the
    // effect reaches the provider through effect_commit instead. A model call that writes the rules file is denied too.
    const effectGuard = evaluateEffectGuard(toolName, data.toolInput ?? data.tool_input ?? {}, omcRoot, directory);
    if (effectGuard) {
      emitPreToolUseOutput({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: effectGuard.reason,
        },
      }, data);
      return;
    }

    // Each program of a sandbox call (bash, python or node) is judged by the effect guard as a Bash command, so a run cannot remove
    // or forge the effect state that a Bash call cannot touch. Outside evaluateSandboxGuard: its fail-open catch does not cover this.
    if (SANDBOX_TOOL_PATTERN.test(toolName)) {
      const sandboxCwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
      for (const run of sandboxRuns(toolName, data.tool_input ?? data.toolInput)) {
        // A bash program is judged as it is; a python or node program is judged with its interpreter name, as Bash judges `node -e`.
        const command = run.language === 'bash' ? run.code : `${run.language} ${run.code}`;
        const sandboxEffectGuard = evaluateEffectGuard('Bash', { command }, omcRoot, sandboxCwd);
        if (sandboxEffectGuard) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: sandboxEffectGuard.reason,
            },
          }, data);
          return;
        }
      }
      // Opt-in secrets group: the runs are read as shell commands for the store and the model's get and proxy commands (secret-hook.mjs).
      const secretRunDeny = secretSandboxDeny(secretCommandRules, toolName, data.tool_input ?? data.toolInput, sandboxCwd);
      if (secretRunDeny) {
        emitPreToolUseOutput(secretDenyOutput(secretRunDeny), data);
        return;
      }
    }

    // Opt-in agent pool (OMC_JEV_POOL=1): refuses Agent/Task calls over the ceiling before any Jev query.
    if (toolName === 'Task' || toolName === 'Agent') {
      const poolDeny = evaluateAgentPool(toolName, data, stateDir, omcRoot);
      if (poolDeny) {
        poolDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('agent-pool', poolDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
        emitPreToolUseOutput(poolDeny, data);
        return;
      }
    }

    const sessionId =
      typeof data.session_id === 'string'
        ? data.session_id
        : typeof data.sessionId === 'string'
          ? data.sessionId
          : '';

    // Prompt prerequisites (promptPrerequisites.enabled: true): a session without a state file reads nothing more and loads nothing. A blocking
    // tool gets advice, and a refusal only with OMC_HOOK_ROLLBACK=PreToolUse or OMC_HOOK_DISPATCHER=off. A failure here never breaks the hook.
    try {
      const { checkPromptPrerequisites } = await import('./lib/prompt-prerequisites.mjs');
      const prerequisites = await checkPromptPrerequisites({ omcRoot, directory, sessionId, toolName, toolInput: data.tool_input ?? data.toolInput ?? {} });
      if (prerequisites?.deny) {
        emitPreToolUseOutput({ continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: prerequisites.deny } }, data);
        return;
      }
      if (prerequisites?.advice) promptPrerequisiteAdvice = prerequisites.advice;
    } catch { /* fail-open */ }

    // A Write, Edit or MultiEdit that would put masked text in place of a real value is refused: the real value would be overwritten.
    // The stored secret literals are read for these tools only.
    const writeToolName = data.tool_name || data.toolName || '';
    const maskedRefusal = MASKED_WRITE_TOOLS.has(writeToolName) ? maskedLineWriteRefusal(writeToolName, data.tool_input || data.toolInput || {}, loadSecretLiterals()) : null;
    if (maskedRefusal) {
      emitPreToolUseOutput({ continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: maskedRefusal } }, data);
      return;
    }

    // Opt-in temp tracking (OMC_TEMP_CLEANUP=track|clean): an Edit, MultiEdit or Write of a tracked temp file is marked for the PostToolUse of this call.
    if (process.env.OMC_TEMP_CLEANUP && sessionId) {
      try {
        const temp = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'lib', 'temp-tracker.mjs')).href);
        if (temp.tempCleanupMode() !== 'off') {
          temp.markTempRewrite({ stateDir, sessionId, toolName, toolInput: data.toolInput ?? data.tool_input, toolUseId: data.tool_use_id });
        }
      } catch { /* never breaks the hook */ }
    }

    // Opt-in session guard (OMC_SESSION_GUARD=1, lib/session-guard.mjs): a session with a state set by session-guard-cli.mjs.
    // A frozen directory refuses the write tools outside it here. The careful mode asks before a destructive Bash or Monitor command, further
    // down, after the guards that may refuse the call, so their deny always wins over the ask. Without a state nothing here applies.
    const sessionGuard = process.env.OMC_SESSION_GUARD === '1' && sessionId ? await readGuardState(guardOmcRoot(), sessionId) : null;
    if (sessionGuard) {
      const frozen = freezeVerdict(toolName, data.toolInput || data.tool_input, callCwd(data, directory), sessionGuard);
      if (frozen) {
        const reason = `[GUARD] Writes are frozen to "${frozen.frozen}", so "${frozen.path.slice(0, 300)}" is refused. Run the guard skill with unfreeze to lift the freeze.`;
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: denialReasonWithCounter('session-guard', reason, data, stateDir),
          },
        }, data);
        return;
      }
    }

    // Opt-in standing consents (OMC_STANDING_CONSENTS=1): a direct write to the consent log by name, or a grant command, is refused.
    const consentLogDeny = evaluateConsentLogGuard(toolName, data, directory);
    if (consentLogDeny) {
      consentLogDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('consent-log-guard', consentLogDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(consentLogDeny, data);
      return;
    }

    // Human reward (omc ultragoal reward apply): refused to an agent on the usual routes; the user runs it in a terminal.
    const rewardRecordDeny = evaluateRewardRecordGuard(toolName, data, directory);
    if (rewardRecordDeny) {
      rewardRecordDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('reward-record-guard', rewardRecordDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(rewardRecordDeny, data);
      return;
    }

    // Opt-in plan write guard (OMC_PLANNER_WRITE_GUARD=1): the planner may write only plan files.
    if (isWriteTool(toolName)) {
      const reviewRecordsDeny = evaluateReviewRecordsGuard(toolName, data, directory, stateDir);
      if (reviewRecordsDeny) {
        reviewRecordsDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('review-records-guard', reviewRecordsDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
        emitPreToolUseOutput(reviewRecordsDeny, data);
        return;
      }
      const planWriteDeny = evaluatePlanWriteGuard(toolName, data, directory, stateDir);
      if (planWriteDeny) {
        planWriteDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('plan-write-guard', planWriteDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
        emitPreToolUseOutput(planWriteDeny, data);
        return;
      }
    }


    // Opt-in generated-file guard (OMC_GENERATED_FILE_GUARD=1): a write to a generated file is refused.
    const generatedFileDeny = evaluateGeneratedFileGuard(toolName, data, directory);
    if (generatedFileDeny) {
      generatedFileDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('generated-file', generatedFileDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(generatedFileDeny, data);
      return;
    }

    // Opt-in memory write guard (OMC_MEMORY_GUARD=1): a Write, Edit or MultiEdit of a Claude Code memory file is judged before it runs.
    // The memory guard has its own try: a failure asks and skips no other guard. A deny returns now; an ask is held in
    // pendingMemoryAsk and reaches the output only when no later guard denies the call.
    let memoryWrite = null;
    try {
      memoryWrite = await nativeMemoryWriteDecision(toolName, data.tool_input || data.toolInput, directory);
    } catch (error) {
      memoryWrite = { decision: 'ask', reason: `Memory guard failed (${String(error?.message ?? error).slice(0, 300)}). The write needs confirmation.` };
    }
    if (memoryWrite?.decision === 'deny') {
      emitPreToolUseOutput({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: memoryWrite.reason },
      }, data);
      return;
    }
    if (memoryWrite) pendingMemoryAsk = memoryWrite;

    // Opt-in plan phase write guard (OMC_PLAN_PHASE_WRITE_GUARD=1): the main session may not write outside the plan and state
    // roots while ralplan or deep-interview planning is live. See evaluatePlanPhaseWriteGuard.
    if (isWriteTool(toolName)) {
      const planPhaseDeny = evaluatePlanPhaseWriteGuard(toolName, data, directory, stateDir, sessionId);
      if (planPhaseDeny) {
        planPhaseDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('plan-phase-write-guard', planPhaseDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
        emitPreToolUseOutput(planPhaseDeny, data);
        return;
      }
    }

    // Role Bash guard (OMC_ROLE_BASH_GUARD, shadow by default): the read-only and verify profiles for the roles in OMC_ROLE_BASH_GUARD_ROLES.
    const roleBashDeny = evaluateRoleBashGuard(toolName, data, stateDir);
    if (roleBashDeny) {
      roleBashDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('role-bash-guard', roleBashDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(roleBashDeny, data);
      return;
    }
    // Skill curator lock (OMC_SKILL_CURATOR=1): a learned skill the user locked is changed only by the user.
    const curatorLockReason = skillCuratorLockDeny(toolName, data.toolInput || data.tool_input || {}, directory);
    if (curatorLockReason) {
      emitPreToolUseOutput({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: denialReasonWithCounter('skill-curator-lock', curatorLockReason, data, stateDir),
        },
      }, data);
      return;
    }

    // Opt-in content rules (OMC_CONTENT_RULES=1, content-rules.mjs): a rule whose condition matches the tool input denies the call, or
    // adds its text (remind). Placed before every side effect of this call (the routing records, the question notice, the flow trace,
    // the Bash rewrite, the read budget), so a denied call leaves none behind. A failure here skips only these rules.
    let contentDecision = null;
    try {
      const contentSession = await openContentRules({
        directory,
        sessionId: typeof data.session_id === 'string' ? data.session_id : '',
        agentId: typeof data.agent_id === 'string' ? data.agent_id : '',
        stateDir,
        // A subagent reads only its own transcript: without one its history is '' (see historyPathOf).
        transcriptPath: historyPathOf(typeof data.transcript_path === 'string' ? data.transcript_path : '', typeof data.session_id === 'string' ? data.session_id : '', typeof data.agent_id === 'string' ? data.agent_id : ''),
      });
      if (contentSession) {
        const bashCommands = SANDBOX_TOOL_PATTERN.test(toolName)
          ? sandboxRuns(toolName, data.tool_input ?? data.toolInput).filter((run) => run.language === 'bash').map((run) => run.code)
          : [];
        contentDecision = preToolContentDecision(contentSession, { toolName, toolInput: data.toolInput || data.tool_input || {}, bashCommands });
      }
    } catch { /* the content rules are skipped for this call */ }
    if (contentDecision?.deny) {
      emitPreToolUseOutput({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: denialReasonWithCounter('content-rule', contentDecision.deny, data, stateDir),
        },
      }, data);
      return;
    }

    // The remind text is attached to the output of this call, unless the output denies or blocks (withContentRuleContext).
    contentRuleContext = contentDecision?.remind ?? null;

    // Opt-in structured result (OMC_AGENT_YIELD=1): the agent_yield call is checked against its declaration and recorded.
    const yieldVerdict = await evaluateAgentYield(toolName, data, omcRoot);
    if (yieldVerdict) {
      emitPreToolUseOutput(yieldVerdict, data);
      return;
    }

    // acp_run: refused in plan mode and for agent types that may not write (see evaluateAcpRunGuard).
    const acpRunDeny = evaluateAcpRunGuard(toolName, data, stateDir);
    if (acpRunDeny) {
      emitPreToolUseOutput(acpRunDeny, data);
      return;
    }

    // Opt-in skill states come first: a Skill call refused for a disabled skill is no skill call for the TDD guard or the flow trace.
    if (toolName === 'Skill') {
      const stateDeny = evaluateSkillStateDeny(rawSkillNameOf(data), directory);
      if (stateDeny) {
        stateDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('skill-state', stateDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
        emitPreToolUseOutput(stateDeny, data);
        return;
      }
    }

    // Opt-in TDD guard (OMC_TDD_GUARD=1|strict|always|always-strict): a source write before its test step is refused.
    const tddDeny = await evaluateTddGuard(toolName, data, directory, omcRoot);
    if (tddDeny) {
      tddDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('tdd-guard', tddDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      emitPreToolUseOutput(tddDeny, data);
      return;
    }

    const sandboxOutput = await evaluateSandboxGuard(toolName, data, stateDir, sessionGuard, directory);
    if (sandboxOutput) {
      if (sandboxOutput.hookSpecificOutput.permissionDecision === 'deny') {
        sandboxOutput.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('sandbox-guard', sandboxOutput.hookSpecificOutput.permissionDecisionReason, data, stateDir);
      }
      emitPreToolUseOutput(sandboxOutput, data);
      return;
    }

    // Opt-in root search guard (OMC_ROOT_SEARCH_GUARD=1): refuses recursive searches of the filesystem root and of the home directory
    // in Grep, Glob and Bash calls, and in Monitor calls that carry a command. Fail-open: any error here leaves the hook behaving as without the guard.
    if (process.env.OMC_ROOT_SEARCH_GUARD === '1' && (toolName === 'Grep' || toolName === 'Glob' || isShellCommandCall(toolName, data.tool_input ?? data.toolInput))) {
      try {
        const { rootSearchTarget } = await import('./lib/root-search.mjs');
        const rootHit = rootSearchTarget(toolName, data.tool_input ?? data.toolInput, {
          cwd: typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory,
        });
        if (rootHit) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denialReasonWithCounter('root-search', rootHit.reason, data, stateDir),
            },
          }, data);
          return;
        }
      } catch { /* fail-open */ }
    }

    // Opt-in public boundary (OMC_PUBLIC_BOUNDARY=1): private text must not leave the machine through gh, git push or a
    // GitHub MCP write. A push whose commits cannot be read is refused: the check is not skipped. With
    // OMC_PUBLIC_BOUNDARY_LOCK=1 the rules are locked for the session (lib/public-boundary.mjs) and any error in that
    // check refuses the call.
    if (process.env.OMC_PUBLIC_BOUNDARY === '1') {
      const { lockOn, publicBoundaryDenial, publicBoundaryLockDenial, publicBoundarySnapshotPath } = await import('./lib/public-boundary.mjs');
      const configPath = join(getClaudeConfigDir(), '.omc-config.json');
      const toolInput = data.tool_input ?? data.toolInput ?? {};
      let boundaryReason = null;
      try {
        // A sandbox call is judged as the bash programs of its call: each command of a batch is one program, read on its own.
        const isSandbox = SANDBOX_TOOL_PATTERN.test(toolName);
        const commands = isSandbox
          ? sandboxRuns(toolName, data.tool_input ?? data.toolInput).filter((run) => run.language === 'bash').map((run) => run.code)
          : undefined;
        const boundaryCall = isSandbox ? { toolName: 'Bash', toolInput: {}, commands } : { toolName, toolInput };
        // The runner of a sandbox call works in the Git top-level of the server's directory, which the hook cannot read for certain:
        // the call is judged in the session directory and in the project root (patchWriterRoot), and a denial in either one denies it.
        const boundaryDirs = isSandbox ? [...new Set([directory, patchWriterRoot(directory)])] : [directory];
        if (lockOn(process.env)) {
          const sessionId = typeof data.session_id === 'string' && data.session_id !== '' ? data.session_id : undefined;
          const snapshotPath = await publicBoundarySnapshotPath(directory, sessionId);
          // Under the lock each bash program of a sandbox call is checked as a Bash call of its own.
          const lockCalls = isSandbox
            ? commands.map((command) => ({ toolName: 'Bash', toolInput: { command }, data: { ...data, tool_name: 'Bash', tool_input: { command } } }))
            : [{ toolName, toolInput, data }];
          const lockDirs = isSandbox ? boundaryDirs : [typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory];
          for (const cwd of lockDirs) {
            for (const lockCall of lockCalls) {
              boundaryReason ??= publicBoundaryLockDenial({ ...lockCall, cwd, configPath, snapshotPath });
            }
          }
        }
        for (const cwd of boundaryDirs) {
          boundaryReason ??= publicBoundaryDenial({ ...boundaryCall, cwd, configPath });
        }
      } catch (error) {
        if (!lockOn(process.env)) throw error;
        boundaryReason = '[PUBLIC BOUNDARY] the rules lock could not be checked, so the call is refused.';
      }
      if (boundaryReason) {
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: denialReasonWithCounter('public-boundary', boundaryReason, data, stateDir),
          },
        }, data);
        return;
      }
    }

    // Opt-in shell checks (OMC_SHELL_CHECKS=1) for Bash, Monitor (with a command) and PowerShell commands, and for the file writers whose path field
    // shows /dev. Fail-open: any error here leaves the hook behaving as without the checks.
    if (process.env.OMC_SHELL_CHECKS === '1' && (isShellCommandCall(toolName, data.tool_input ?? data.toolInput) || toolName === 'PowerShell' || isDevFileCall(toolName))) {
      try {
        const { runShellChecks } = await import('./lib/shell-checks.mjs');
        const verdict = runShellChecks(toolName, data, { logDir: join(stateDir, 'shell-checks') });
        if (verdict?.decision === 'deny' && verdict.reason) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denialReasonWithCounter('shell-checks', verdict.reason, data, stateDir),
            },
          }, data);
          return;
        }
        if (verdict?.context) shellCheckContext = verdict.context;
      } catch { /* fail-open */ }
    }

    // Opt-in tool policies (lib/tool-policy.mjs): the catalog and pack policies that a .omc/tool-policies*.json file or
    // ~/.omc/tool-policies.json enables, and the trusted custom policy files, decide the call. OMC_TOOL_POLICIES=0 turns it off. The
    // module is imported only when one of those files or directories exists. Fail-open: an error here leaves the hook as without it.
    const toolPolicyCwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory;
    if (process.env.OMC_TOOL_POLICIES !== '0' && toolPolicyFilesExist(toolPolicyCwd)) {
      try {
        const { evaluateToolPolicies } = await import('./lib/tool-policy.mjs');
        const verdict = await evaluateToolPolicies({
          toolName,
          toolInput: data.toolInput || data.tool_input || {},
          payload: data,
          sessionId,
          cwd: toolPolicyCwd,
          permissionMode: typeof data.permission_mode === 'string' ? data.permission_mode : '',
          careful: sessionGuard?.careful === true,
          stateDir,
        });
        if (verdict?.decision === 'deny') {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denialReasonWithCounter('tool-policy', verdict.reason, data, stateDir),
            },
          }, data);
          return;
        }
        // An ask waits for the refusals that run after it: the call is asked only when nothing else refuses it.
        if (verdict?.decision === 'ask') pendingToolAsk ??= verdict.reason;
        if (verdict?.decision === 'instruct') toolPolicyContext = verdict.reason;
      } catch { /* fail-open */ }
    }

    // Opt-in loop guard (OMC_LOOP_GUARD=warn|stop, or a per-agent list in OMC_LOOP_GUARD_AGENTS; lib/loop-guard.mjs): a note rides on
    // the output; in stop mode a call that repeats past the stop count is refused and ends the turn. Fail-open: any error leaves the
    // hook behaving as without the guard.
    if (['warn', 'stop'].includes(String(process.env.OMC_LOOP_GUARD ?? '').trim()) || String(process.env.OMC_LOOP_GUARD_AGENTS ?? '').trim()) {
      try {
        const { evaluateLoopGuard } = await import('./lib/loop-guard.mjs');
        const verdict = await evaluateLoopGuard(data, directory);
        if (verdict?.deny) {
          const reason = denialReasonWithCounter('loop-guard', verdict.deny.reason, data, stateDir);
          if (reason !== null) {
            emitPreToolUseOutput({
              continue: false,
              stopReason: verdict.deny.stopReason,
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: reason,
              },
            }, data);
            return;
          }
        }
        if (verdict?.note) shellCheckContext = [shellCheckContext, verdict.note].filter(Boolean).join('\n\n');
      } catch { /* fail-open */ }
    }

    // Opt-in PR authority gate (OMC_PR_AUTHORITY_GATE=1): gh pr create is refused while the branch adds an allow rule or a hook to the
    // settings files. Fail-open on an error in the gate itself, as the shell checks above.
    if (process.env.OMC_PR_AUTHORITY_GATE === '1' && (toolName === 'Bash' || toolName === 'PowerShell')) {
      try {
        const { evaluatePrAuthorityGate } = await import('./lib/pr-authority-gate.mjs');
        const bashInput = data.toolInput || data.tool_input || {};
        const gate = typeof bashInput.command === 'string'
          ? evaluatePrAuthorityGate(bashInput.command, typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory, toolName)
          : null;
        if (gate) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denialReasonWithCounter('pr-authority-gate', gate.reason, data, stateDir),
            },
          }, data);
          return;
        }
      } catch { /* fail-open */ }
    }

    // Opt-in delegate guard (OMC_DELEGATE=1): refuses send on level 1 and a hard block on every level. Loaded only when on.
    if (process.env.OMC_DELEGATE === '1') {
      const { delegateGuardDenial } = await import('./lib/delegate-guard.mjs');
      const writeTargets = writeTargetPaths(toolName, data, directory);
      const delegateReason = delegateGuardDenial(toolName, data, { cwd: directory, stateDir, env: process.env, writeTargets });
      if (delegateReason) {
        const reason = denialReasonWithCounter('delegate', delegateReason, data, stateDir);
        if (reason !== null) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
          }, data);
          return;
        }
      }
    }

    // Automatic checkpoints (on in a git repository unless OMC_AUTO_CHECKPOINT=0) and first-write turn saves (OMC_AUTO_COMMIT=1). Only calls that
    // pass the checks above reach this point. Fail-open: the tool runs whatever happens here.
    const { autoCheckpointsOn, workPointsOn } = await import('./lib/auto-checkpoint-switch.mjs');
    // A program tool can name another directory than the session's, so with work points on saveWork makes that test itself.
    if (autoCheckpointsOn(directory) || process.env.OMC_AUTO_COMMIT === '1' || await workPointsOn({ sessionId, cwd: directory, stateDir })) {
      try {
        const { onPreTool, saveWork } = await import('./lib/auto-checkpoint.mjs');
        const input = data.tool_input || data.toolInput || {};
        const call = { sessionId, toolName, agentId: data.agent_id ?? data.agentId, command: input.command, input, cwd: directory, stateDir };
        // The work point's notice is kept before the turn point runs: if the turn point throws, its notice still reaches the user.
        checkpointNotice = (await saveWork(call)) ?? '';
        const notice = await onPreTool(call);
        // Both notices stay: each on its own line, and a line that repeats an earlier one is shown once.
        if (notice) checkpointNotice = [...new Set([checkpointNotice, notice].filter(Boolean).flatMap((text) => text.split('\n')))].join('\n');
      } catch { /* fail-open */ }
    }

    recordToolInvocation(data, directory);

    // Activate skill state when Skill tool is invoked (issue #1033)
    // Writes skill-active-state.json so the persistent-mode Stop hook can
    // prevent premature session termination while a skill is executing.
    if (toolName === 'Skill') {
      const toolInput = data.toolInput || data.tool_input || {};
      const skillName = extractSkillName(toolInput);
      if (skillName) {
        const sid = typeof data.session_id === 'string' ? data.session_id
          : typeof data.sessionId === 'string' ? data.sessionId : '';
        // A crystallized spec approved in deep-interview: an execution skill is refused while the approved spec differs on disk.
        const specApproval = checkApprovedSpec(omcRoot, sid, skillName);
        if (!specApproval.allowed) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: specApproval.reason },
          }, data);
          return;
        }
        // Pass rawSkillName to distinguish OMC skills from project custom skills (issue #1581)
        const rawSkillName = rawSkillNameOf(data);
        writeSkillActiveState(stateDir, skillName, sid, rawSkillName);
        confirmSkillModeStates(stateDir, skillName, sid);
      }
    }

    setJevSessionId(sessionId, data.agent_id || data.agentId);
    await recordOwnedBackgroundJob(data, toolName, omcRoot, sessionId);
    // The permission mode of the main session, for omc_info. Recorded only while OMC_ENABLE_TOOLS names info.
    if (sessionId && !(data.agent_id || data.agentId) && typeof data.permission_mode === 'string' && isInfoGroupOn()) {
      await recordPermissionMode(directory, sessionId, data.permission_mode);
    }

    // Opt-in session handoff at a large transcript (OMC_JEV_HANDOFF=1, lib/jev-handoff.mjs). A main session: after the takeover
    // line in the handoff file every tool is refused (through the denial counter under the guard name `handoff`); from the
    // warning threshold the warning with the handoff steps is attached to the calls that pass (its frequency is kept in the
    // handoff state); the path of an allowed write of the handoff file goes to the state. Nothing is imported or read while off.
    const handoffOn = isDenialSwitchOn('OMC_JEV_HANDOFF');
    const handoff = handoffOn ? await import('./lib/jev-handoff.mjs') : null;
    const handoffSize = handoffOn ? handoffTranscriptSize(data, directory, sessionId) : null; // statSync, no reading of the file
    const handoffBefore = handoffOn ? handoff.handoffBeforeGuard({ stateDir, handoffFile: jevSessionFiles.handoff, sessionId, data, sizeBytes: handoffSize }) : { output: null, context: '' };
    if (handoffBefore.output) {
      const handedOverReason = handoffBefore.output?.hookSpecificOutput?.permissionDecision === 'deny'
        ? denialReasonWithCounter('handoff', handoffBefore.output.hookSpecificOutput.permissionDecisionReason, data, stateDir)
        : '';
      if (handedOverReason !== null && handedOverReason !== '') handoffBefore.output.hookSpecificOutput.permissionDecisionReason = handedOverReason; // the guard `handoff` is never released: the denial stays
      emitPreToolUseOutput(handoffBefore.output, data);
      return;
    }
    if (handoffBefore.context) { handoffContext = handoffBefore.context; handoffDeliver = handoffBefore.deliver ?? null; }

    const ultragoalDenyReason = evaluateUltragoalPreToolEnforcement(stateDir, directory, sessionId, data);
    if (ultragoalDenyReason) {
      // Handoff mode replaces the denial when readBoundedTranscript recognised the size overflow: a subagent passes with a
      // journal row, a main session gets the handoff tools or the "hand the session over" denial (through the denial counter
      // under the guard name `handoff`, which is never released).
      const handoffOverride = handoffOn ? handoff.overrideUltragoalDenial({ stateDir, handoffFile: jevSessionFiles.handoff, sessionId, data, sizeBytes: handoffSize, overLimit: transcriptOverLimit }) : null;
      if (handoffOverride) {
        handoffContext = ''; // in handoff mode a warning would only grow the transcript
        handoffDeliver = null;
        if (handoffOverride.hookSpecificOutput?.permissionDecision === 'deny') {
          const handoffReason = denialReasonWithCounter('handoff', handoffOverride.hookSpecificOutput.permissionDecisionReason, data, stateDir);
          if (handoffReason !== null) handoffOverride.hookSpecificOutput.permissionDecisionReason = handoffReason;
          emitPreToolUseOutput(handoffOverride, data);
          return;
        }
        // A passed call does not return early and skips the denial below: the rest of the hook keeps running (skill-vs-agent,
        // model routing, force delegation, read budget, the effort cap and the "Spawning agent" context).
      } else {
        const ultragoalGuard = ultragoalDenyReason.includes('no active Claude /goal snapshot was visible') ? 'ultragoal-goal-missing' : 'ultragoal-goal';
        const ultragoalReason = denialReasonWithCounter(ultragoalGuard, ultragoalDenyReason, data, stateDir);
        // A null reason is a release by the denial counter: the call passes and the rest of the hook runs.
        if (ultragoalReason !== null) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: ultragoalReason
            }
          }, data);
          return;
        }
      }
    }

    // Opt-in Bash intercept (OMC_BASH_INTERCEPT, bash-intercept.mjs): refuses a command that a dedicated tool does better (cat, sed, search).
    // It runs after the state guards above, so no advice is given for a call that one of them refuses. Bash only: Monitor passes, and so does
    // Codex (no Read or Edit tool there). The tail and tail-strip conflict is logged once per Bash call.
    // Opt-in secrets group: a subagent may not ask for a secret (evaluateSecretSubagentCall).
    const secretDeny = await evaluateSecretSubagentCall(toolName, data);
    if (secretDeny) {
      emitPreToolUseOutput(secretDeny, data);
      return;
    }
    // Opt-in secrets group: the agent does not read, search or change the secret store, which holds every value (secretStoreDenial).
    const storeDeny = secretCommandRules?.secretStoreDenial(toolName, data.tool_input ?? data.toolInput ?? {}, { cwd: directory });
    if (storeDeny) {
      emitPreToolUseOutput(secretDenyOutput(storeDeny), data);
      return;
    }

    const bashIntercept = toolName === 'Bash' && !isCodexPreToolUse(data) ? bashInterceptRules() : null;
    const bashInput = data.toolInput || data.tool_input || {};
    const bashCommand = typeof bashInput.command === 'string' ? bashInput.command : '';
    if (bashIntercept?.conflict) {
      appendGuardLogRow(data, toolName, stateDir, 'bash-intercept', { decision: 'warn', reason: 'tail-strip is off: tail is listed in OMC_BASH_INTERCEPT' });
    }
    if (bashIntercept && bashIntercept.rules.size > 0) {
      const denial = denyBashCommand(bashCommand, bashIntercept.rules);
      const interceptReason = denial ? denialReasonWithCounter('bash-intercept', denial.reason, data, stateDir) : null;
      if (denial && interceptReason !== null) {
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: interceptReason,
          },
        }, data);
        return;
      }
    }

    // Opt-in large-output hint (sandbox-run group, tool-hints.mjs): judged after the intercept, so a refused call gets no hint. Bash only, not Codex.
    if (toolName === 'Bash' && !isCodexPreToolUse(data) && isToolGroupEnabled('sandbox-run', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) {
      toolHintContext = sandboxHint({ command: bashCommand, cwd: typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : directory, stateDir, sessionId });
    }

    const modeActive = hasActiveMode(stateDir, sessionId);

    // When set, replaces the Task/Agent tool input via hookSpecificOutput.updatedInput
    // so a configured per-agent model (agents.<name>.model) is applied (issue #3242).
    let updatedToolInput = null;

    // Force-inherit check: deny Task/Agent calls with invalid model param when forceInherit is
    // enabled (Bedrock, Vertex, CC Switch, etc.) - issues #1135, #1201, #1767, #1868
    //
    // New behaviour (issue #1868 — [1m] suffix deadlock):
    //   ALLOW explicit valid provider-specific model IDs (full Bedrock/Vertex format, no [1m])
    //   DENY  tier names (sonnet/opus/haiku) and [1m]-suffixed IDs
    //   DENY  no-model calls when the session model itself has [1m] — guide to OMC_SUBAGENT_MODEL
    if (toolName === 'Task' || toolName === 'Agent') {
      const toolInput = data.toolInput || data.tool_input || {};
      // Agent-type deny list (OMC_AGENT_TYPE_DENY): before any Jev query and before model routing.
      const agentTypeDeny = evaluateForbiddenAgentType(toolName, data, stateDir);
      if (agentTypeDeny) {
        agentTypeDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('agent-type', agentTypeDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
        emitPreToolUseOutput(agentTypeDeny, data);
        return;
      }
      // Skill vs agent namespace guard (issue #3667): deny BEFORE the native
      // boundary when a bundled skill name is passed as subagent_type, with an
      // error that names the Skill tool and the correct identifier.
      const skillAgentDeny = evaluateSkillAsAgentCall(toolName, toolInput, directory);
      if (skillAgentDeny) {
        skillAgentDeny.hookSpecificOutput.permissionDecisionReason = denialReasonWithCounter('skill-vs-agent', skillAgentDeny.hookSpecificOutput.permissionDecisionReason, data, stateDir);
        emitPreToolUseOutput(skillAgentDeny, data);
        return;
      }
      const toolModel = toolInput.model;
      if (isForceInheritEnabled()) {
        // A model param that is not a string has no model ID to check. Refuse it here: the checks below
        // would throw on it, and the top-level catch would then allow the call.
        if (toolModel != null && typeof toolModel !== 'string') {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denialReasonWithCounter('model-routing', `[MODEL ROUTING] The \`model\` parameter is not a string (${Array.isArray(toolModel) ? 'array' : typeof toolModel}), so it cannot be read as a model ID. Remove the \`model\` parameter, or pass a tier alias (sonnet/opus/haiku) as a string.`, data, stateDir)
            }
          }, data);
          return;
        }
        // Trimmed: a trailing space or newline must not hide the [1m] suffix or the tier alias.
        const requestedModel = (toolModel || '').trim();
        // Check both vars: if either carries [1m] the session model is unsafe for sub-agents.
        // Avoids a split-brain between the hook and runtime code that may read the vars in
        // different orders (e.g. model-contract.ts uses ANTHROPIC_MODEL first).
        const claudeModel = (process.env.CLAUDE_MODEL || '').trim();
        const anthropicModel = (process.env.ANTHROPIC_MODEL || '').trim();
        const sessionHasLmSuffix =
          hasExtendedContextSuffix(claudeModel) || hasExtendedContextSuffix(anthropicModel);
        // For error messages: prefer whichever var actually carries the [1m] suffix.
        const sessionModel = hasExtendedContextSuffix(claudeModel)
          ? claudeModel
          : hasExtendedContextSuffix(anthropicModel)
            ? anthropicModel
            : claudeModel || anthropicModel;

        // A non-empty model param is always checked, even when it is only whitespace (which denies as before).
        if (toolModel) {
          // Allow tier aliases (sonnet/opus/haiku) when a subagent-safe model can be
          // resolved for that tier. Resolution chain: OMC_SUBAGENT_MODEL (global override)
          // → CLAUDE_CODE_BEDROCK_*_MODEL → ANTHROPIC_DEFAULT_*_MODEL.
          if (isTierAlias(requestedModel) && resolveTierAliasToSafeModel(requestedModel)) {
            // fall through to continue — tier alias resolves to a safe provider-specific ID
          } else if (!isSubagentSafeModelId(requestedModel) && !isAltProviderModelId(requestedModel)) {
            const tierUpper = isTierAlias(requestedModel) ? requestedModel.toUpperCase() : '';
            const derivedTier = tierUpper || (normalizeToCcAlias(requestedModel) || '').toUpperCase();
            const guidance = derivedTier
              ? `Set ANTHROPIC_DEFAULT_${derivedTier}_MODEL=<valid-bedrock-id> in settings.json env, or set OMC_SUBAGENT_MODEL as a global override.`
              : `Remove the \`model\` parameter, or set ANTHROPIC_DEFAULT_SONNET_MODEL=<valid-bedrock-id> in settings.json env.`;
            emitPreToolUseOutput({
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: denialReasonWithCounter('model-routing', `[MODEL ROUTING] This environment uses a non-standard provider (Bedrock/Vertex/proxy). ${guidance} The model "${requestedModel}" is not valid for this provider.`, data, stateDir)
              }
            }, data);
            return;
          }
          // else: valid provider-specific model ID — fall through to continue.
        } else if (sessionHasLmSuffix && !isAltProviderModelId(sessionModel)) {
          // No model param, but the session model has a [1m] context-window suffix.
          // Sub-agents would inherit it and fail — the runtime strips [1m] to a bare
          // Anthropic model ID (e.g. claude-sonnet-5) which is invalid on Bedrock.
          // Fix: pass a tier alias (sonnet/haiku/opus). The Agent tool schema only accepts
          // tier aliases for the model param — full Bedrock IDs are rejected by the schema.
          const tierAlias = normalizeToCcAlias(sessionModel) || 'sonnet';
          const resolvedSafe = resolveTierAliasToSafeModel(tierAlias);
          const suggestion = resolvedSafe
            ? `Pass model="${tierAlias}" explicitly on this ${toolName} call — tier aliases resolve cleanly on Bedrock.`
            : `Pass model="${tierAlias}" explicitly on this ${toolName} call, and set ANTHROPIC_DEFAULT_${tierAlias.toUpperCase()}_MODEL=<valid-bedrock-id> in settings.json env.`;
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denialReasonWithCounter('model-routing', `[MODEL ROUTING] Your session model "${sessionModel}" has a context-window suffix ([1m]) that sub-agents cannot inherit — the runtime strips it to a bare Anthropic model ID which is invalid on Bedrock. ${suggestion}`, data, stateDir)
            }
          }, data);
          return;
        }
        // Agent-definition model check: runs for any no-model call with a subagent_type,
        // independent of the sessionHasLmSuffix branch above (which may have matched and
        // fallen through safely). Claude Code reads the agent definition's `model:` field
        // AFTER this hook and injects it — if that's a bare Anthropic ID, Bedrock rejects
        // with 400. Detect it here and deny with guidance to retry with an explicit tier alias.
        if (!toolModel && toolInput.subagent_type) {
          const agentDefModel = readAgentDefinitionModel(toolInput.subagent_type);
          // Only deny when a safe routing target exists for the derived tier alias.
          // Without a routing target the tier-alias escape hatch doesn't exist, so blocking
          // would strand Claude in a retry loop with no viable path forward.
          const defTierAlias = agentDefModel ? normalizeToCcAlias(agentDefModel) : null;
          const resolvedModel = defTierAlias ? resolveTierAliasToSafeModel(defTierAlias) : '';
          const hasSafeRouting = !!resolvedModel;
          if (agentDefModel && !isSubagentSafeModelId(agentDefModel) && !isTierAlias(agentDefModel)
              && hasSafeRouting && !isAltProviderModelId(agentDefModel)) {
            const guidance = `Add model="${defTierAlias}" to this ${toolName} call — tier aliases resolve to configured provider models (${resolvedModel}).`;
            const agentType = (toolInput.subagent_type).replace(/^oh-my-claudecode:/, '');
            emitPreToolUseOutput({
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: denialReasonWithCounter('model-routing', `[MODEL ROUTING] Agent type "${agentType}" has model "${agentDefModel}" in its definition, which is not valid for this Bedrock/Vertex/proxy environment. ${guidance}`, data, stateDir)
              }
            }, data);
            return;
          }
        }
        // else: no model param and no [1m] on session model → normal forceInherit,
        // agents inherit the parent session's model cleanly.
      } else if (!toolModel && toolInput.subagent_type) {
        // Non-forceInherit: honor agents.<name>.model from config.jsonc for native
        // Task/Agent calls without an explicit model param. Without this, Claude Code
        // reads the static agents/*.md frontmatter and silently ignores the user's
        // per-agent override (issue #3242). Inject the resolved tier alias via
        // updatedInput so the spawned subagent runs on the configured model.
        const configuredModel = resolveConfiguredAgentModel(toolInput.subagent_type, directory);
        if (configuredModel && configuredModel !== 'inherit') {
          const normalizedModel = normalizeToCcAlias(configuredModel);
          if (normalizedModel) {
            updatedToolInput = { ...toolInput, model: normalizedModel };
          }
        } else if (!configuredModel) {
          // No agents.<name>.model: the model alias of the agent's model group applies (routing.modelAliases).
          const aliasModel = resolveGroupAliasModel(toolInput.subagent_type, directory);
          if (aliasModel) updatedToolInput = { ...toolInput, model: aliasModel };
        }
      }
    }

    if (toolName === 'Task' || toolName === 'Agent') {
      const toolInput = data.toolInput || data.tool_input || {};
      // Extract inherited session model for Jev baseline when forceInherit is enabled
      // or when model-routing-all-agents is enabled (both handle unpinned calls with inherited models)
      let inheritedModel = null;
      if (isForceInheritEnabled() || isModelRoutingAllAgentsEnabled()) {
        const claudeModel = process.env.CLAUDE_MODEL || '';
        const anthropicModel = process.env.ANTHROPIC_MODEL || '';
        inheritedModel = claudeModel || anthropicModel || null;
      }
      const jevUpdated = recordModelRoutingShadow(toolName, toolInput, updatedToolInput, data.permission_mode, data.transcript_path || data.transcriptPath || '', directory, data.session_id || data.sessionId || '', stateDir, data.tool_use_id || data.toolUseID, inheritedModel, data);
      // In active mode, Jev may override the model choice
      if (jevUpdated) updatedToolInput = jevUpdated;
      // Test-only: force exception after Jev routing is staged to verify catch path
      if (process.env.OMC_JEV_TESTING_FORCE_LATE_ERROR === '1') {
        throw new Error('Test-forced error after Jev routing staging');
      }
      // OMC_JEV_MAX_EFFORT_ALWAYS=1: the cap holds whether or not Jev set the effort.
      const effortCapped = capExplicitEffort(updatedToolInput || toolInput);
      if (effortCapped) updatedToolInput = effortCapped;
      // model-overlay (opt-in OMC_MODEL_OVERLAY=1): record the model of this Agent call for the subagent overlay.
      if (isModelOverlayEnabled() && toolInput.subagent_type) {
        try {
          const agentModel = (updatedToolInput || toolInput).model;
          const agentSessionDir = sessionDirFor(await resolveOmcStateRoot(directory), data.session_id || data.sessionId || '');
          if (agentSessionDir && agentModel) rememberAgentCallModel(agentSessionDir, toolInput.subagent_type, agentModel);
        } catch { /* best-effort */ }
      }
    }

    // Opt-in ultragoal question guard (OMC_ULTRAGOAL_ASK_GUARD=1). It runs before the question contract below, so a refused question
    // leaves no notice behind.
    if (toolName === 'AskUserQuestion') {
      const askGuardRefusal = evaluateUltragoalAskGuard(stateDir, directory, sessionId, data);
      if (askGuardRefusal) {
        const askGuardReason = denialReasonWithCounter('ultragoal-ask', askGuardRefusal, data, stateDir);
        // A null reason is a release by the denial counter: the question goes on to the user.
        if (askGuardReason !== null) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: askGuardReason,
            },
          }, data);
          return;
        }
      }
    }

    // Opt-in question contract (OMC_ASK_CONTRACT=1, lib/ask-contract.mjs). It runs before the notification below, so a refused
    // question leaves no notice behind. The deep-interview round rules apply only to a fresh active state of this session.
    if (toolName === 'AskUserQuestion' && isAskContractOn()) {
      const askViolation = validateAsk(data.toolInput || data.tool_input || {}, readDeepInterviewState(stateDir, sessionId, STATE_STALE_MS));
      if (askViolation) {
        const askReason = denialReasonWithCounter('ask-contract', `[ASK CONTRACT] ${askViolation.code}: ${askViolation.hint}`, data, stateDir);
        // A null reason is a release by the denial counter: the question goes on to the user.
        if (askReason !== null) {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: askReason,
            },
          }, data);
          return;
        }
      }
    }

    // Recovery (OMC_RECOVER=1): the open question stays on disk until it is answered, interrupted, or shown on a resume.
    if (toolName === 'AskUserQuestion') {
      try {
        const { savePendingAsk } = await import(new URL('./lib/session-recover.mjs', import.meta.url));
        savePendingAsk(omcRoot, sessionId, {
          toolUseId: data.tool_use_id || data.toolUseID,
          transcriptPath: data.transcript_path || data.transcriptPath || '',
          questions: (data.toolInput || data.tool_input || {}).questions,
        });
      } catch {
        // Recovery is advisory: a failed write never blocks the question.
      }
    }

    // OpenClaw wake for ask-user-question (non-blocking; loaded only when OMC_OPENCLAW=1, never awaited).
    if (toolName === 'AskUserQuestion' && process.env.OMC_OPENCLAW === '1' && (data.session_id || data.sessionId)) {
      const askQuestions = (data.toolInput || data.tool_input || {}).questions || [];
      import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('ask-user-question', { sessionId: data.session_id || data.sessionId, projectPath: directory, question: askQuestions.map((q) => q.question || '').filter(Boolean).join('; ') || 'User input requested' }), () => {});
    }
    // Send notification when AskUserQuestion is about to execute (user input needed)
    // Fires in PreToolUse so users get notified BEFORE the tool blocks for input (#597)
    if (toolName === 'AskUserQuestion') {
      try {
        const notifySessionId = data.session_id || data.sessionId || '';
        const toolInput = data.toolInput || data.tool_input || {};
        const questions = toolInput.questions || [];
        const questionText = questions.map(q => q.question || '').filter(Boolean).join('; ') || 'User input requested';
        // A detached child sends it. This hook waits only until the child has the payload on stdin, never for the network.
        // An off-record session and OMC_NOTIFY=0 send nothing.
        await dispatchNotificationAndHandOver('ask-user-question', {
          sessionId: notifySessionId,
          projectPath: directory,
          question: questionText,
        });
      } catch {
        // Notification not available, skip
      }
    }

    // Stream Deck entry: the question waits for the operator (written only while deck.enabled is on).
    if (toolName === 'AskUserQuestion') {
      try {
        const questions = (data.toolInput || data.tool_input || {}).questions || [];
        // The entry is a file: writeDeckEntry masks credential patterns and the stored secret literals in the question text.
        writeDeckEntry({
          sessionId: data.session_id || data.sessionId || '',
          kind: 'question',
          toolName,
          toolUseId: data.tool_use_id || data.toolUseId || null,
          // One line per question: the operator's screen shows the first question first, and the reply matches its first line.
          question: questions.map(q => q?.question || '').filter(Boolean).join('\n'),
          env: process.env,
        });
      } catch {
        // The entry is advisory: the question proceeds either way.
      }
    }

    const todoStatus = await getTodoStatus(directory, data);

    // Force-agent-delegation: blocks raw Read/Edit/Write/Grep/Glob when configured
    // rules indicate the work should be delegated to a specialised agent. Default OFF
    // — only fires when `.omc/config.json` has `routing.forceDelegation.enforce`.
    const delegationBlock = evaluateForceAgentDelegation({
      toolName,
      stateDir,
      loadOmcConfig,
    });
    if (delegationBlock) {
      // Force-delegation returns `{ decision: 'block', reason }`. Translate to the
      // Claude Code hookSpecificOutput shape (`permissionDecision: 'deny'`).
      emitPreToolUseOutput({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: denialReasonWithCounter('force-delegation', delegationBlock.reason, data, stateDir),
        },
      }, data);
      return;
    }

    // Unchanged-file read placeholder (OMC_READ_DEDUP=1, lib/read-dedup.mjs): a Read of content the agent still holds is
    // refused once, before the read budget; the identical call repeated right after the refusal goes through.
    if (toolName === 'Read') {
      const dedupReason = await readDedupDenial({
        directory,
        sessionId: typeof data.session_id === 'string' ? data.session_id : '',
        agentId: typeof data.agent_id === 'string' ? data.agent_id : '',
        toolInput: data.toolInput || data.tool_input || {},
        cwd: directory,
        loadConfig: loadOmcConfig,
      });
      if (dedupReason) {
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: denialReasonWithCounter('read-dedup', dedupReason, data, stateDir),
          },
        }, data);
        return;
      }
    }

    // Opt-in injection scan (OMC_INJECTION_SCAN=on, injection-scan.mjs): a call whose text scores at or above the threshold is asked about,
    // or denied in bypassPermissions and dontAsk, where no question reaches anyone. The log keeps the identifier, never the text.
    if (injectionScanEnabled()) {
      const verdict = await injectionVerdict({
        toolName,
        toolInput: data.toolInput || data.tool_input || {},
        permissionMode: data.permission_mode,
      });
      if (verdict) {
        appendGuardLogRow(data, toolName, stateDir, 'injection-scan', {
          decision: verdict.decision,
          id: verdict.id,
          source: verdict.source,
          score: verdict.score,
          error: verdict.error,
        });
        if (verdict.decision === 'deny') {
          emitPreToolUseOutput({
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: verdict.reason,
            },
          }, data);
          return;
        }
        // An ask waits for the security patterns and the agent declaration below, which may still refuse the call.
        if (verdict.decision === 'ask') pendingToolAsk ??= verdict.reason;
      }
    }

    // Read budget (issue #4054): enforce the <Context_Budget> rule that has only
    // existed as prose in agents/explore.md. A full-file Read of an oversized file
    // is warned once and denied afterwards; targeted reads, small files,
    // allowlisted paths, and OMC_READ_BUDGET=off pass through.
    // OMC_READ_GATE_HISTORY=1: the warning and the denial quote the observations of the file (see read-gate-history.mjs).
    // Relative spellings of the file are read from the project root, not from the cwd, which may be a subdirectory of it.
    const historyLookup = (absolutePath) => fileObservationRows({ omcRoot, absolutePath, projectRoot: projectRootOf(directory) ?? directory });
    // Not in auto mode: a Read input changed without a decision may be rejected there, as the image copy and the Bash rewrite are skipped too.
    let readBudget = evaluateReadBudget({
      toolName,
      toolInput: data.toolInput || data.tool_input || {},
      stateDir,
      allowSkeleton: data.permission_mode !== 'auto',
      loadOmcConfig,
      cwd: directory,
      historyLookup,
    });
    // OMC_READ_SKELETON=1 (see read-budget-preflight.mjs): the read is redirected to the skeleton file. A file outside the
    // workspace, one a Read deny or ask rule can cover, or any file while an organization policy source exists, gets no skeleton
    // (skeletonMayShow). When no skeleton can be written, the read falls back to the warn-then-deny gate below.
    if (readBudget?.decision === 'skeleton') {
      const toolInput = data.toolInput || data.tool_input || {};
      const displayName = relative(directory, readBudget.path) || readBudget.path;
      let skeletonPath = null;
      try {
        if (skeletonMayShow(readBudget.path, directory, getClaudeConfigDir())) skeletonPath = writeReadSkeleton(readBudget.path, omcRoot, displayName);
      } catch {
        // An unreadable file or an unwritable state root leaves the read to the gate below.
      }
      if (skeletonPath) {
        const timeline = timelineText(readBudget.history, HISTORY_CONTEXT_BYTES);
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            updatedInput: { ...toolInput, file_path: skeletonPath },
            additionalContext: `[OMC READ SKELETON] ${displayName} is large, so this read shows its skeleton. Bodies longer than 5 lines are elided; each marker gives the original range and the Read offset/limit that shows it. Edit the original file.${timeline ? `\n${timeline}` : ''}`,
          },
        }, data);
        return;
      }
      readBudget = evaluateReadBudget({
        toolName,
        toolInput,
        stateDir,
        allowSkeleton: false,
        loadOmcConfig,
        cwd: directory,
        historyLookup,
      });
    }
    if (readBudget?.decision === 'block') {
      emitPreToolUseOutput({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: denialReasonWithCounter('read-budget', readBudget.reason, data, stateDir),
        },
      }, data);
      return;
    }
    if (readBudget?.decision === 'warn') {
      emitPreToolUseOutput({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: readBudget.reason,
        },
      }, data);
      return;
    }

    // Opt-in security patterns (OMC_SECURITY_PATTERNS=block, security-patterns.mjs): a write whose new text or path trips a rule is denied
    // with the rule name and its fix hint.
    if (securityPatternsBlocking()) {
      const securityHit = securityPatternDenial(toolName, data.toolInput || data.tool_input || {});
      if (securityHit) {
        appendGuardLogRow(data, toolName, stateDir, 'security-patterns', { decision: 'deny', rule: securityHit.name });
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `[SECURITY PATTERN ${securityHit.name}] ${securityHit.hint}`,
          },
        }, data);
        return;
      }
    }
    // Opt-in edit claims (OMC_FILE_LOCKS=1): a file that another live owner holds gets one warning line; the edit goes on.
    const fileClaimNote = await evaluateFileEditClaim(toolName, data, directory, stateDir);

    // Image downscale (OMC_IMAGE_DOWNSCALE=1): the Read gets a copy of a large PNG, and the note rides on the output that carries the new input.
    let downscale = imageDownscaleOf(toolName, data.toolInput || data.tool_input || {}, directory, stateDir, data.permission_mode);
    if (downscale && SESSION_ID_PATTERN.test(sessionId)) {
      // Only prompt prerequisites read the record, so it is written only while the session has them. Without it PostToolUse cannot credit a required
      // picture, so a Read whose source cannot be recorded keeps the original.
      try {
        const options = { omcRoot: dirname(stateDir) };
        const { sessionScopedPath: prerequisitesPath } = await resolveSessionStatePathsForHook(directory, 'prompt-prerequisites', sessionId, options);
        if (existsSync(prerequisitesPath)) {
          const { sessionScopedPath } = await resolveSessionStatePathsForHook(directory, downscaledSourceStateName(data.tool_use_id || data.toolUseId || basename(downscale.updatedInput.file_path)), sessionId, options);
          rememberDownscaledSource(sessionScopedPath, downscale.updatedInput.file_path, downscale.source);
        }
      } catch {
        downscale = null;
      }
    }
    if (downscale) {
      updatedToolInput = downscale.updatedInput;
      updatedInputNote = downscale.note;
    }

    // OMC_READ_GATE_HISTORY=1: a smaller file gets its observation timeline once per session as context (main agent only).
    if (!readBudget) {
      const historyContext = evaluateReadHistoryContext({
        toolName,
        toolInput: data.toolInput || data.tool_input || {},
        agentId: data.agent_id || data.agentId || '',
        sessionId: data.session_id || data.sessionId || '',
        stateDir,
        cwd: directory,
        historyLookup,
      });
      if (historyContext) {
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: historyContext,
            ...(updatedToolInput ? { updatedInput: updatedToolInput } : {}),
          },
        }, data);
        return;
      }
    }

    const slopWarning = generateSlopWarning(data, toolName);
    let message;
    let delegationHint = '';
    if (BUILT_IN_TASK_LIST_TOOL_NAMES.has(toolName)) {
      emitPreToolUseOutput({ continue: true, suppressOutput: true }, data);
      return;
    }

    // Opt-in declaration (OMC_AGENT_YIELD=1): the blocks of an Agent prompt are checked and the subagent gets the step that is due.
    if (toolName === 'Task' || toolName === 'Agent') {
      const declared = await declareAgentYield(data, omcRoot);
      if (declared?.refusal) {
        emitPreToolUseOutput({
          continue: true,
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: declared.refusal },
        }, data);
        return;
      }
      if (declared?.prompt !== undefined) {
        updatedToolInput = { ...(updatedToolInput || data.toolInput || data.tool_input || {}), prompt: declared.prompt };
      }
    }

    if (toolName === 'Task' || toolName === 'Agent') {
      const toolInput = data.toolInput || data.tool_input || null;
      const pointerPrompt = (updatedToolInput || toolInput)?.prompt;
      // Not in auto mode, where an input changed without a decision may be rejected (as for the Bash rewrite below).
      codePointerBlock = data.permission_mode === 'auto' ? '' : await agentPointerBlock(directory, typeof pointerPrompt === 'string' ? pointerPrompt : '');
      // The approved decisions that match the task go into the prompt the same way: not in auto mode either, and after every change to the call.
      memoryDecisionBlock = data.permission_mode === 'auto' ? '' : await taskDecisionBlock(directory, typeof pointerPrompt === 'string' ? pointerPrompt : '');
      // Reflect any injected per-agent model (issue #3242) in the advisory label.
      message = await generateAgentSpawnMessage(updatedToolInput || toolInput, stateDir, directory, todoStatus, sessionId);
      delegationHint = toolInput && typeof toolInput === 'object' ? await delegationHintFor(toolName, toolInput, data, directory, sessionId) : ''; // coordinator hint (point delegation), context only
    } else {
      message = generateMessage(toolName, todoStatus, modeActive);
    }
    message = combineHookMessages(delegationHint, slopWarning, message);

    // Opt-in session guard, careful mode: asks before a destructive Bash or Monitor command, or before a destructive bash run of a
    // sandbox call (its label is kept by evaluateSandboxGuard). It comes after every guard above that can refuse the call, so their
    // deny wins, and before the Bash rewrites, which see the command as the user wrote it.
    const carefulLabelOfCall = sandboxCarefulLabel ?? (sessionGuard?.careful && isShellCommandCall(toolName, bashInput) ? carefulLabel(bashCommand) : null);
    if (carefulLabelOfCall) {
      emitPreToolUseOutput({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: `[GUARD] ${carefulLabelOfCall}: confirm to run it, or lift the careful mode with the guard skill.`,
          ...(updatedToolInput ? { updatedInput: updatedToolInput } : {}),
        },
      }, data);
      return;
    }

    // Opt-in Bash rewrites (OMC_BASH_INTERCEPT): the command text changes through updatedInput and updatedInputNote says why. Decided here, last,
    // so a refusal above leaves no note behind. Not in auto mode, where an input changed without a decision may be rejected.
    if (bashIntercept && bashIntercept.rules.size > 0 && data.permission_mode !== 'auto') {
      const rewrite = rewriteBashCommand(bashCommand, bashIntercept.rules);
      if (rewrite) {
        updatedToolInput = { ...bashInput, command: rewrite.command };
        updatedInputNote = rewrite.note;
      }
    }

    // Opt-in rtk rewrite (OMC_RTK, rtk-rewrite.mjs): rtk shortens the command text that the model reads. One updatedInput per call, so it
    // is skipped after an intercept rewrite. Not in auto mode (a changed input may be rejected there) and not on the Codex path (its
    // updatedInput gets an allow decision). With the TDD guard on, a test command keeps its text: the PostToolUse recorder reads the
    // command it ran, and a rtk prefix would hide the test run from the guard.
    if (toolName === 'Bash' && !updatedToolInput && data.permission_mode !== 'auto' && !isCodexPreToolUse(data)
      && !(tddStateOn(process.env) && isTestCommand(bashCommand))) {
      const rtkCommand = rtkRewriteBashCommand(bashCommand, { stateDir });
      if (rtkCommand !== null) updatedToolInput = { ...bashInput, command: rtkCommand };
    }

    // Carry any per-agent model injection (issue #3242) even when the advisory
    // message is empty or throttled, so the configured model is always applied.
    const modelInjection = updatedToolInput
      ? { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: updatedToolInput } }
      : null;

    if (fileClaimNote) message = message ? `${fileClaimNote}\n\n${message}` : fileClaimNote;

    if (!message) {
      emitPreToolUseOutput(
        modelInjection
          ? { continue: true, suppressOutput: true, ...modelInjection }
          : { continue: true, suppressOutput: true },
        data,
      );
      return;
    }

    if (!delegationHint && !fileClaimNote && !shouldEmitAdvisoryMessage(stateDir, sessionId, message)) { // the hint and a file-claim warning are decisions of this call, never throttled
      emitPreToolUseOutput(
        modelInjection
          ? { continue: true, suppressOutput: true, ...modelInjection }
          : { continue: true, suppressOutput: true },
        data,
      );
      return;
    }

    emitPreToolUseOutput({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: message,
        ...(updatedToolInput ? { updatedInput: updatedToolInput } : {})
      }
    }, data, 2);
    commitFileClaimWarnings();
  } catch (error) {
    // On error, always continue. A decision noted before the error is not applied, so it is not recorded either.
    pendingJevRouting = undefined;
    // With OMC_JEV_MAX_EFFORT_ALWAYS=1 a Task/Agent call
    // still does not run above the effort cap; nothing else in it is changed.
    const capped = capExplicitEffortAfterError(data, input);
    if (capped) {
      emitPreToolUseOutput({
        continue: true,
        suppressOutput: true,
        hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: capped.toolInput },
      }, capped.input);
    } else {
      emitPreToolUseOutput({ continue: true, suppressOutput: true }, data);
    }
  }
}

main();
