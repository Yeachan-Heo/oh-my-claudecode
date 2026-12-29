import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isBedrock,
  isVertexAI,
  isNonClaudeProvider,
  isProviderSpecificModelId,
  resolveClaudeFamily,
  CLAUDE_FAMILY_DEFAULTS,
  hasExtendedContextSuffix,
  isSubagentSafeModelId,
  isAltProviderModelId,
  resolveInheritedModelFromEnv,
  shouldAutoForceInherit,
} from '../models.js';
import { saveAndClear, restore } from './test-helpers.js';

const TIER_MODEL_ENV_KEYS = [
  'OMC_MODEL_HIGH',
  'OMC_MODEL_MEDIUM',
  'OMC_MODEL_LOW',
  'CLAUDE_CODE_BEDROCK_OPUS_MODEL',
  'CLAUDE_CODE_BEDROCK_SONNET_MODEL',
  'CLAUDE_CODE_BEDROCK_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
] as const;
const BEDROCK_KEYS = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_MODEL', 'ANTHROPIC_MODEL', ...TIER_MODEL_ENV_KEYS] as const;
const VERTEX_KEYS = ['CLAUDE_CODE_USE_VERTEX', 'CLAUDE_MODEL', 'ANTHROPIC_MODEL', ...TIER_MODEL_ENV_KEYS] as const;
const ALL_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_MODEL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_BASE_URL',
  'OMC_ROUTING_FORCE_INHERIT',
  ...TIER_MODEL_ENV_KEYS,
] as const;

// ---------------------------------------------------------------------------
// isBedrock() with truthy flag behavior — issue #5131
// ---------------------------------------------------------------------------
describe('isBedrock() — CLAUDE_CODE_USE_BEDROCK with truthy flag behavior', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => { saved = saveAndClear(BEDROCK_KEYS); });
  afterEach(() => { restore(saved); });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=1', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    expect(isBedrock()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=true (string) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = 'true';
    expect(isBedrock()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=TRUE (uppercase) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = 'TRUE';
    expect(isBedrock()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=True (mixed case) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = 'True';
    expect(isBedrock()).toBe(true);
  });

  it('returns false when CLAUDE_CODE_USE_BEDROCK=0', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '0';
    expect(isBedrock()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_BEDROCK=false', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = 'false';
    expect(isBedrock()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_BEDROCK is empty string', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '';
    expect(isBedrock()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isBedrock()
// ---------------------------------------------------------------------------
describe('isBedrock()', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => { saved = saveAndClear(BEDROCK_KEYS); });
  afterEach(() => { restore(saved); });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=1', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    expect(isBedrock()).toBe(true);
  });

  it('returns false when CLAUDE_CODE_USE_BEDROCK=0', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '0';
    expect(isBedrock()).toBe(false);
  });

  // --- ANTHROPIC_MODEL pattern detection ---

  it('detects global. inference profile — the [1m] 1M-context case', () => {
    process.env.ANTHROPIC_MODEL = 'global.anthropic.claude-sonnet-4-6[1m]';
    expect(isBedrock()).toBe(true);
  });

  it('detects global. inference profile without suffix', () => {
    process.env.ANTHROPIC_MODEL = 'global.anthropic.claude-sonnet-4-6-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('detects us. region prefix', () => {
    process.env.ANTHROPIC_MODEL = 'us.anthropic.claude-opus-4-6-v1';
    expect(isBedrock()).toBe(true);
  });

  it('detects eu. region prefix', () => {
    process.env.ANTHROPIC_MODEL = 'eu.anthropic.claude-haiku-4-5-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('detects ap. region prefix', () => {
    process.env.ANTHROPIC_MODEL = 'ap.anthropic.claude-sonnet-4-6-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('detects apac. region prefix', () => {
    process.env.ANTHROPIC_MODEL = 'apac.anthropic.claude-sonnet-4-6-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('detects bare anthropic.claude prefix (legacy Bedrock IDs)', () => {
    process.env.ANTHROPIC_MODEL = 'anthropic.claude-3-haiku-20240307-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('detects Bedrock inference-profile ARNs', () => {
    process.env.ANTHROPIC_MODEL = 'arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('detects Bedrock application-inference-profile ARNs', () => {
    process.env.CLAUDE_MODEL = 'arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123/global.anthropic.claude-sonnet-4-6-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('also checks CLAUDE_MODEL', () => {
    process.env.CLAUDE_MODEL = 'global.anthropic.claude-sonnet-4-6[1m]';
    expect(isBedrock()).toBe(true);
  });

  it('detects Bedrock model IDs from tier model env vars', () => {
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'global.anthropic.claude-sonnet-4-6-v1:0';
    expect(isBedrock()).toBe(true);
  });

  it('returns false for bare Anthropic model IDs', () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-4-6';
    expect(isBedrock()).toBe(false);
  });

  it('returns false when no relevant env var is set', () => {
    expect(isBedrock()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isVertexAI() with truthy flag behavior — issue #5131
// ---------------------------------------------------------------------------
describe('isVertexAI() — CLAUDE_CODE_USE_VERTEX with truthy flag behavior', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => { saved = saveAndClear(VERTEX_KEYS); });
  afterEach(() => { restore(saved); });

  it('returns true when CLAUDE_CODE_USE_VERTEX=1', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    expect(isVertexAI()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_VERTEX=true (string) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = 'true';
    expect(isVertexAI()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_VERTEX=TRUE (uppercase) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = 'TRUE';
    expect(isVertexAI()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_VERTEX=True (mixed case) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = 'True';
    expect(isVertexAI()).toBe(true);
  });

  it('returns false when CLAUDE_CODE_USE_VERTEX=0', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '0';
    expect(isVertexAI()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_VERTEX=false', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = 'false';
    expect(isVertexAI()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_VERTEX is empty string', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '';
    expect(isVertexAI()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isVertexAI()
// ---------------------------------------------------------------------------
describe('isVertexAI()', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => { saved = saveAndClear(VERTEX_KEYS); });
  afterEach(() => { restore(saved); });

  it('returns true when CLAUDE_CODE_USE_VERTEX=1', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    expect(isVertexAI()).toBe(true);
  });

  it('detects vertex_ai/ prefix in ANTHROPIC_MODEL', () => {
    process.env.ANTHROPIC_MODEL = 'vertex_ai/claude-sonnet-4-6@20250301';
    expect(isVertexAI()).toBe(true);
  });

  it('detects Vertex model IDs from tier model env vars', () => {
    process.env.OMC_MODEL_MEDIUM = 'vertex_ai/claude-sonnet-4-6@20250301';
    expect(isVertexAI()).toBe(true);
  });

  it('returns false for Bedrock or bare model IDs', () => {
    process.env.ANTHROPIC_MODEL = 'global.anthropic.claude-sonnet-4-6[1m]';
    expect(isVertexAI()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_VERTEX=0', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '0';
    expect(isVertexAI()).toBe(false);
  });

  it('returns false when no relevant env var is set', () => {
    expect(isVertexAI()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isNonClaudeProvider()
// ---------------------------------------------------------------------------
describe('isNonClaudeProvider()', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => { saved = saveAndClear(ALL_KEYS); });
  afterEach(() => { restore(saved); });

  it('returns true for global. Bedrock inference profile (the [1m] case)', () => {
    process.env.ANTHROPIC_MODEL = 'global.anthropic.claude-sonnet-4-6[1m]';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('returns true for Bedrock inference-profile ARNs', () => {
    process.env.ANTHROPIC_MODEL = 'arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=1', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_VERTEX=1', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('returns true when OMC_ROUTING_FORCE_INHERIT=true', () => {
    process.env.OMC_ROUTING_FORCE_INHERIT = 'true';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('returns true when Anthropic tier defaults target a non-Claude provider', () => {
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'kimi-k2.6:cloud';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('returns true when OMC tier defaults target a non-Claude provider', () => {
    process.env.OMC_MODEL_MEDIUM = 'glm-5.1:cloud';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('does not globally force inheritance for tier-only non-Claude defaults', () => {
    process.env.OMC_MODEL_HIGH = 'glm-5.1:cloud';

    expect(isNonClaudeProvider()).toBe(true);
    expect(shouldAutoForceInherit()).toBe(false);
  });

  it('does globally force inheritance for direct non-Claude session models', () => {
    process.env.CLAUDE_MODEL = 'glm-5.1:cloud';

    expect(isNonClaudeProvider()).toBe(true);
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('lets a direct Claude CLAUDE_MODEL beat a stale non-Claude ANTHROPIC_MODEL', () => {
    process.env.CLAUDE_MODEL = 'claude-sonnet-4-6';
    process.env.ANTHROPIC_MODEL = 'kimi-k2.6:cloud';

    expect(isNonClaudeProvider()).toBe(false);
  });

  it('lets a direct Claude CLAUDE_MODEL beat stale non-Claude tier defaults', () => {
    process.env.CLAUDE_MODEL = 'claude-sonnet-4-6';
    process.env.OMC_MODEL_MEDIUM = 'glm-5.1:cloud';

    expect(isNonClaudeProvider()).toBe(false);
  });

  it('lets a direct Claude ANTHROPIC_MODEL beat stale non-Claude tier defaults', () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-4-6';
    process.env.OMC_MODEL_MEDIUM = 'glm-5.1:cloud';

    expect(isNonClaudeProvider()).toBe(false);
  });

  it('does not treat bare tier aliases as non-Claude provider IDs', () => {
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'sonnet';
    expect(isNonClaudeProvider()).toBe(false);
  });

  it.each(['opusplan', 'default', 'best', 'sonnet[1m]'])('does not treat the Claude name %s as a non-Claude provider ID', (name) => {
    process.env.ANTHROPIC_MODEL = name;
    expect(isNonClaudeProvider()).toBe(false);
    expect(shouldAutoForceInherit()).toBe(false);
  });

  it.each(['opusplan', 'default', 'best', 'sonnet[1m]'])('does not treat the Claude name %s as a non-Claude tier default', (name) => {
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = name;
    expect(isNonClaudeProvider()).toBe(false);
  });

  it('still counts an alternative provider model with a context suffix as non-Claude', () => {
    process.env.ANTHROPIC_MODEL = 'acme-large[1m]';
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('returns false for standard Anthropic API bare model IDs', () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-4-6';
    expect(isNonClaudeProvider()).toBe(false);
  });

  it('returns false when no env vars are set', () => {
    expect(isNonClaudeProvider()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// shouldAutoForceInherit() with truthy flag behavior — issue #5131
// ---------------------------------------------------------------------------
describe('shouldAutoForceInherit() — Bedrock/Vertex truthy flag behavior', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => { saved = saveAndClear(ALL_KEYS); });
  afterEach(() => { restore(saved); });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=1', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=true (string) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = 'true';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_BEDROCK=TRUE (uppercase) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = 'TRUE';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_VERTEX=1', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_VERTEX=true (string) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = 'true';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('returns true when CLAUDE_CODE_USE_VERTEX=TRUE (uppercase) — issue #5131', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = 'TRUE';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('returns false when CLAUDE_CODE_USE_BEDROCK=0', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '0';
    expect(shouldAutoForceInherit()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_BEDROCK=false', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = 'false';
    expect(shouldAutoForceInherit()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_VERTEX=0', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = '0';
    expect(shouldAutoForceInherit()).toBe(false);
  });

  it('returns false when CLAUDE_CODE_USE_VERTEX=false', () => {
    process.env.CLAUDE_CODE_USE_VERTEX = 'false';
    expect(shouldAutoForceInherit()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveInheritedModelFromEnv()
// ---------------------------------------------------------------------------
describe('resolveInheritedModelFromEnv()', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => { saved = saveAndClear(ALL_KEYS); });
  afterEach(() => { restore(saved); });

  it('prefers explicit session model env vars over tier defaults', () => {
    process.env.CLAUDE_MODEL = 'claude-session-parent';
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'kimi-k2.6:cloud';

    expect(resolveInheritedModelFromEnv()).toBe('claude-session-parent');
  });

  it('falls back to the medium tier env model for forceInherit without session model vars', () => {
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'glm-5.1:cloud';
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'kimi-k2.6:cloud';

    expect(resolveInheritedModelFromEnv()).toBe('kimi-k2.6:cloud');
  });

  it('uses OMC tier model env vars as inherit fallback when provider envs are absent', () => {
    process.env.OMC_MODEL_MEDIUM = 'gpt-5.3:proxy';

    expect(resolveInheritedModelFromEnv()).toBe('gpt-5.3:proxy');
  });

  it('returns undefined instead of a built-in Claude fallback when no model env is configured', () => {
    expect(resolveInheritedModelFromEnv()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// isProviderSpecificModelId() — issue #1695
// ---------------------------------------------------------------------------
describe('isProviderSpecificModelId()', () => {
  it('detects Bedrock region-prefixed model IDs', () => {
    expect(isProviderSpecificModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(true);
    expect(isProviderSpecificModelId('global.anthropic.claude-opus-4-6-v1:0')).toBe(true);
    expect(isProviderSpecificModelId('eu.anthropic.claude-haiku-4-5-v1:0')).toBe(true);
    expect(isProviderSpecificModelId('ap.anthropic.claude-sonnet-4-6-v1:0')).toBe(true);
    expect(isProviderSpecificModelId('apac.anthropic.claude-sonnet-4-6-v1:0')).toBe(true);
    expect(isProviderSpecificModelId('APAC.ANTHROPIC.CLAUDE-SONNET-4-6-V1:0')).toBe(true);
  });

  it('detects Bedrock bare anthropic.claude prefix (legacy)', () => {
    expect(isProviderSpecificModelId('anthropic.claude-3-haiku-20240307-v1:0')).toBe(true);
  });

  it('detects Bedrock ARN formats', () => {
    expect(isProviderSpecificModelId('arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0')).toBe(true);
    expect(isProviderSpecificModelId('arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123/global.anthropic.claude-sonnet-4-6-v1:0')).toBe(true);
  });

  it('detects Vertex AI model IDs', () => {
    expect(isProviderSpecificModelId('vertex_ai/claude-sonnet-4-6@20250514')).toBe(true);
  });

  it('returns false for bare Anthropic API model IDs', () => {
    expect(isProviderSpecificModelId('claude-sonnet-4-6')).toBe(false);
    expect(isProviderSpecificModelId('claude-opus-4-6')).toBe(false);
    expect(isProviderSpecificModelId('claude-haiku-4-5')).toBe(false);
  });

  it('returns false for aliases', () => {
    expect(isProviderSpecificModelId('sonnet')).toBe(false);
    expect(isProviderSpecificModelId('opus')).toBe(false);
    expect(isProviderSpecificModelId('haiku')).toBe(false);
  });

  it('returns false for non-Claude model IDs', () => {
    expect(isProviderSpecificModelId('gpt-4o')).toBe(false);
    expect(isProviderSpecificModelId('gemini-1.5-pro')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveClaudeFamily() — ensure Bedrock profile IDs map to correct families
// ---------------------------------------------------------------------------
describe('resolveClaudeFamily() — Bedrock inference profile IDs', () => {
  it('resolves global. sonnet [1m] profile to SONNET', () => {
    expect(resolveClaudeFamily('global.anthropic.claude-sonnet-4-6[1m]')).toBe('SONNET');
  });

  it('resolves us. opus profile to OPUS', () => {
    expect(resolveClaudeFamily('us.anthropic.claude-opus-4-6-v1')).toBe('OPUS');
  });

  it('resolves eu. haiku profile to HAIKU', () => {
    expect(resolveClaudeFamily('eu.anthropic.claude-haiku-4-5-v1:0')).toBe('HAIKU');
  });

  it('resolves bare Anthropic model IDs', () => {
    expect(resolveClaudeFamily('claude-sonnet-5')).toBe('SONNET');
    expect(resolveClaudeFamily('claude-opus-4-6')).toBe('OPUS');
    expect(resolveClaudeFamily('claude-haiku-4-5')).toBe('HAIKU');
    expect(resolveClaudeFamily('claude-fable-5')).toBe('FABLE');
  });

  it('resolves fable provider profile IDs to FABLE (issue #3246)', () => {
    expect(resolveClaudeFamily('us.anthropic.claude-fable-5-v1:0')).toBe('FABLE');
    expect(resolveClaudeFamily('global.anthropic.claude-fable-5[1m]')).toBe('FABLE');
  });

  it('maps the FABLE family default to claude-fable-5 (issue #3246)', () => {
    expect(CLAUDE_FAMILY_DEFAULTS.FABLE).toBe('claude-fable-5');
  });

  it('returns null for non-Claude model IDs', () => {
    expect(resolveClaudeFamily('gpt-4o')).toBeNull();
    expect(resolveClaudeFamily('gemini-1.5-pro')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// hasExtendedContextSuffix() — issue: [1m] suffix breaks Bedrock sub-agents
// ---------------------------------------------------------------------------
describe('hasExtendedContextSuffix()', () => {
  it('detects [1m] suffix (1M context window annotation)', () => {
    expect(hasExtendedContextSuffix('global.anthropic.claude-sonnet-4-6[1m]')).toBe(true);
  });

  it('detects [200k] suffix (200k context window annotation)', () => {
    expect(hasExtendedContextSuffix('global.anthropic.claude-sonnet-4-6[200k]')).toBe(true);
  });

  it('detects [100k] suffix', () => {
    expect(hasExtendedContextSuffix('us.anthropic.claude-opus-4-6[100k]')).toBe(true);
  });

  it('returns false for standard Bedrock cross-region profile ID', () => {
    expect(hasExtendedContextSuffix('global.anthropic.claude-sonnet-4-6-v1:0')).toBe(false);
  });

  it('returns false for versioned Bedrock ID without suffix', () => {
    expect(hasExtendedContextSuffix('global.anthropic.claude-opus-4-6-v1')).toBe(false);
  });

  it('returns false for bare Anthropic model ID', () => {
    expect(hasExtendedContextSuffix('claude-sonnet-4-6')).toBe(false);
  });

  it('returns false for tier aliases', () => {
    expect(hasExtendedContextSuffix('sonnet')).toBe(false);
    expect(hasExtendedContextSuffix('opus')).toBe(false);
    expect(hasExtendedContextSuffix('haiku')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isSubagentSafeModelId() — safe to pass as `model` param on Bedrock/Vertex
// ---------------------------------------------------------------------------
describe('isSubagentSafeModelId()', () => {
  it('accepts global. cross-region Bedrock profile without suffix', () => {
    expect(isSubagentSafeModelId('global.anthropic.claude-sonnet-4-6-v1:0')).toBe(true);
  });

  it('accepts us. regional Bedrock profile', () => {
    expect(isSubagentSafeModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(true);
  });

  it('accepts eu. regional Bedrock profile', () => {
    expect(isSubagentSafeModelId('eu.anthropic.claude-haiku-4-5-v1:0')).toBe(true);
  });

  it('accepts Bedrock ARN format', () => {
    expect(isSubagentSafeModelId('arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0')).toBe(true);
  });

  it('accepts Vertex AI model ID', () => {
    expect(isSubagentSafeModelId('vertex_ai/claude-sonnet-4-6@20250514')).toBe(true);
  });

  it('rejects [1m]-suffixed model ID — the core bug case', () => {
    expect(isSubagentSafeModelId('global.anthropic.claude-sonnet-4-6[1m]')).toBe(false);
  });

  it('rejects [200k]-suffixed model ID', () => {
    expect(isSubagentSafeModelId('global.anthropic.claude-sonnet-4-6[200k]')).toBe(false);
  });

  it('rejects bare Anthropic model ID (not provider-specific)', () => {
    expect(isSubagentSafeModelId('claude-sonnet-4-6')).toBe(false);
  });

  it('rejects tier alias "sonnet"', () => {
    expect(isSubagentSafeModelId('sonnet')).toBe(false);
  });

  it('rejects tier alias "opus"', () => {
    expect(isSubagentSafeModelId('opus')).toBe(false);
  });

  it('rejects tier alias "haiku"', () => {
    expect(isSubagentSafeModelId('haiku')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isAltProviderModelId()
// ---------------------------------------------------------------------------
describe('isAltProviderModelId()', () => {
  const KEYS = [...ALL_KEYS, 'OMC_PROVIDER_MODEL_PREFIXES'] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = saveAndClear(KEYS);
    process.env.ANTHROPIC_BASE_URL = 'https://llm.acme.example/anthropic';
    process.env.ANTHROPIC_MODEL = 'acme-large[1m]';
  });
  afterEach(() => { restore(saved); });

  it('returns false without OMC_PROVIDER_MODEL_PREFIXES (behaviour unchanged)', () => {
    expect(isAltProviderModelId('acme-large[1m]')).toBe(false);
    expect(isAltProviderModelId('acme-large')).toBe(false);
  });

  it('accepts a listed prefix with and without a context suffix for a non-Claude provider', () => {
    process.env.OMC_PROVIDER_MODEL_PREFIXES = 'acme-';
    expect(isAltProviderModelId('acme-large[1m]')).toBe(true);
    expect(isAltProviderModelId('acme-small')).toBe(true);
    expect(isAltProviderModelId('ACME-Small[200k]')).toBe(true);
  });

  it('accepts any prefix of a comma-separated list and ignores blank entries', () => {
    process.env.OMC_PROVIDER_MODEL_PREFIXES = ' , other- ,acme-';
    expect(isAltProviderModelId('other-x1[1m]')).toBe(true);
    expect(isAltProviderModelId('acme-large[1m]')).toBe(true);
  });

  it('rejects ids that do not start with a listed prefix or do not match the id shape', () => {
    process.env.OMC_PROVIDER_MODEL_PREFIXES = 'acme-';
    expect(isAltProviderModelId('gpt-5')).toBe(false);
    expect(isAltProviderModelId('claude-sonnet-5[1m]')).toBe(false);
    expect(isAltProviderModelId('acme-')).toBe(false);
    expect(isAltProviderModelId('acme-large[1m] extra')).toBe(false);
  });

  it('treats the prefix literally, not as a pattern', () => {
    process.env.OMC_PROVIDER_MODEL_PREFIXES = 'a.me-';
    expect(isAltProviderModelId('a.me-large')).toBe(true);
    expect(isAltProviderModelId('acme-large')).toBe(false);
  });

  it('rejects when the process does not talk to a non-Claude provider', () => {
    process.env.OMC_PROVIDER_MODEL_PREFIXES = 'acme-';
    process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-5';
    expect(isAltProviderModelId('acme-large[1m]')).toBe(false);
  });

  it('rejects on Bedrock and on Vertex AI', () => {
    process.env.OMC_PROVIDER_MODEL_PREFIXES = 'acme-';
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    expect(isAltProviderModelId('acme-large[1m]')).toBe(false);
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    expect(isAltProviderModelId('acme-large[1m]')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OMC_ALLOW_LOOPBACK_PROXY_PORT
// ---------------------------------------------------------------------------
describe('OMC_ALLOW_LOOPBACK_PROXY_PORT', () => {
  const KEYS = [...ALL_KEYS, 'OMC_ALLOW_LOOPBACK_PROXY_PORT', 'OMC_ACCOUNT_POOL'] as const;
  const PORT = '33177';
  let saved: Record<string, string | undefined>;
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // The host of an account session has OMC_ACCOUNT_POOL in its environment (the launcher's settings env block): these cases must not depend on it.
    process.env.OMC_ACCOUNT_POOL = 'anthropic';
    saved = saveAndClear(KEYS);
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${PORT}`;
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errors.mockRestore();
    restore(saved);
    delete process.env.OMC_ACCOUNT_POOL;
  });

  const guardLines = () => errors.mock.calls.filter((call: unknown[]) => String(call[0]).includes('[SSRF Guard]'));

  it('is a non-Claude provider without a stderr line when the variable names the proxy port', () => {
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = PORT;
    expect(isNonClaudeProvider()).toBe(true);
    expect(shouldAutoForceInherit()).toBe(true);
    expect(guardLines()).toHaveLength(0);
  });

  it('keeps the stderr line without the variable', () => {
    expect(isNonClaudeProvider()).toBe(true);
    expect(guardLines()).toHaveLength(1);
  });

  it('keeps the stderr line when the variable names another port', () => {
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = '33178';
    expect(isNonClaudeProvider()).toBe(true);
    expect(guardLines()).toHaveLength(1);
  });

  it.each(['0', 'abc', '99999', '', '1e3', '-5'])('keeps the stderr line for the invalid value %j', (value) => {
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = value;
    expect(isNonClaudeProvider()).toBe(true);
    expect(shouldAutoForceInherit()).toBe(true);
    expect(guardLines()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// OMC_ACCOUNT_POOL: the loopback gateway of the account pool counts as Anthropic
// ---------------------------------------------------------------------------
describe('OMC_ACCOUNT_POOL gateway detection', () => {
  const KEYS = [...ALL_KEYS, 'OMC_ALLOW_LOOPBACK_PROXY_PORT', 'OMC_ACCOUNT_POOL'] as const;
  const PORT = '33177';
  let saved: Record<string, string | undefined>;
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    saved = saveAndClear(KEYS);
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${PORT}`;
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = PORT;
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errors.mockRestore();
    restore(saved);
  });

  const guardLines = () => errors.mock.calls.filter((call: unknown[]) => String(call[0]).includes('[SSRF Guard]'));

  it('the gateway on the marked port is not a non-Claude provider, nothing forces inherit, no stderr line', () => {
    process.env.OMC_ACCOUNT_POOL = 'anthropic';
    expect(isNonClaudeProvider()).toBe(false);
    expect(shouldAutoForceInherit()).toBe(false);
    expect(guardLines()).toHaveLength(0);
  });

  it('the gateway on port 80 is not a non-Claude provider, with or without the port in the base URL', () => {
    process.env.OMC_ACCOUNT_POOL = 'anthropic';
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = '80';
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:80';
    expect(isNonClaudeProvider()).toBe(false);
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1';
    expect(isNonClaudeProvider()).toBe(false);
    expect(guardLines()).toHaveLength(0);
  });

  it('without the marker the same gateway is a non-Claude provider', () => {
    expect(isNonClaudeProvider()).toBe(true);
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it.each([
    ['another marker value', { OMC_ACCOUNT_POOL: 'other' }, `http://127.0.0.1:${PORT}`],
    ['the marker without the port variable', { OMC_ACCOUNT_POOL: 'anthropic', OMC_ALLOW_LOOPBACK_PROXY_PORT: undefined }, `http://127.0.0.1:${PORT}`],
    ['another port than the variable', { OMC_ACCOUNT_POOL: 'anthropic' }, 'http://127.0.0.1:33178'],
    ['localhost instead of 127.0.0.1', { OMC_ACCOUNT_POOL: 'anthropic' }, `http://localhost:${PORT}`],
    ['https on the same port', { OMC_ACCOUNT_POOL: 'anthropic' }, `https://127.0.0.1:${PORT}`],
  ])('is still a non-Claude provider with %s', (_label, extra, base) => {
    for (const [name, value] of Object.entries(extra)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.env.ANTHROPIC_BASE_URL = base;
    expect(isNonClaudeProvider()).toBe(true);
    expect(shouldAutoForceInherit()).toBe(true);
  });
});
