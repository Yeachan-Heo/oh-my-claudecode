import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolveRoleAssignment, buildResolvedRoutingSnapshot } from '../stage-router.js';
import { CANONICAL_TEAM_ROLES } from '../../shared/types.js';
import type { CanonicalTeamRole, PluginConfig } from '../../shared/types.js';
import { CLAUDE_FAMILY_DEFAULTS, BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../../config/models.js';

type TeamRoleRoutingConfig = NonNullable<NonNullable<PluginConfig['team']>['roleRouting']>;

const EMPTY: PluginConfig = {};

const ENV_KEYS = [
  'OMC_MODEL_HIGH',
  'OMC_MODEL_MEDIUM',
  'OMC_MODEL_LOW',
  'CLAUDE_CODE_BEDROCK_OPUS_MODEL',
  'CLAUDE_CODE_BEDROCK_SONNET_MODEL',
  'CLAUDE_CODE_BEDROCK_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
];

const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] !== undefined) {
      process.env[key] = savedEnv[key];
    } else {
      delete process.env[key];
    }
  }
});

const EXPECTED_DEFAULTS: Record<CanonicalTeamRole, { model: string; agent: string }> = {
  orchestrator: { model: CLAUDE_FAMILY_DEFAULTS.OPUS, agent: 'omc' },
  planner: { model: CLAUDE_FAMILY_DEFAULTS.OPUS, agent: 'planner' },
  analyst: { model: CLAUDE_FAMILY_DEFAULTS.OPUS, agent: 'analyst' },
  architect: { model: CLAUDE_FAMILY_DEFAULTS.OPUS, agent: 'architect' },
  executor: { model: CLAUDE_FAMILY_DEFAULTS.SONNET, agent: 'executor' },
  debugger: { model: CLAUDE_FAMILY_DEFAULTS.SONNET, agent: 'debugger' },
  critic: { model: CLAUDE_FAMILY_DEFAULTS.OPUS, agent: 'critic' },
  'code-reviewer': { model: CLAUDE_FAMILY_DEFAULTS.OPUS, agent: 'codeReviewer' },
  'security-reviewer': { model: CLAUDE_FAMILY_DEFAULTS.SONNET, agent: 'securityReviewer' },
  'test-engineer': { model: CLAUDE_FAMILY_DEFAULTS.SONNET, agent: 'testEngineer' },
  designer: { model: CLAUDE_FAMILY_DEFAULTS.SONNET, agent: 'designer' },
  writer: { model: CLAUDE_FAMILY_DEFAULTS.HAIKU, agent: 'writer' },
  'code-simplifier': { model: CLAUDE_FAMILY_DEFAULTS.OPUS, agent: 'codeSimplifier' },
  explore: { model: CLAUDE_FAMILY_DEFAULTS.HAIKU, agent: 'explore' },
  'document-specialist': { model: CLAUDE_FAMILY_DEFAULTS.SONNET, agent: 'documentSpecialist' },
};

describe('stage-router resolveRoleAssignment', () => {
  describe('defaults (no team.roleRouting)', () => {
    for (const role of CANONICAL_TEAM_ROLES) {
      it(`resolves ${role} → claude + tier-default model + canonical agent`, () => {
        const out = resolveRoleAssignment(role, EMPTY);
        expect(out.provider).toBe('claude');
        expect(out.agent).toBe(EXPECTED_DEFAULTS[role].agent);
        expect(out.model).toBe(EXPECTED_DEFAULTS[role].model);
      });
    }
  });

  describe('explicit overrides', () => {
    it('respects provider=codex with explicit model passthrough', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { critic: { provider: 'codex', model: 'gpt-5.3-codex' } } },
      };
      const out = resolveRoleAssignment('critic', cfg);
      expect(out.provider).toBe('codex');
      expect(out.model).toBe('gpt-5.3-codex');
      expect(out.agent).toBe('critic');
    });

    it('respects provider=gemini and resolves model from builtin defaults when omitted', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { 'code-reviewer': { provider: 'gemini' } } },
      };
      const out = resolveRoleAssignment('code-reviewer', cfg);
      expect(out.provider).toBe('gemini');
      expect(out.model).toBe(BUILTIN_EXTERNAL_MODEL_DEFAULTS.geminiModel);
      expect(out.agent).toBe('codeReviewer');
    });

    it('respects provider=grok and resolves to empty model (no Claude fallthrough) when omitted', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { 'code-reviewer': { provider: 'grok' } } },
      };
      const out = resolveRoleAssignment('code-reviewer', cfg);
      expect(out.provider).toBe('grok');
      // grok has no builtin default model and none configured → resolves to ''
      // (NOT a Claude tier model id).
      expect(out.model).toBe('');
      expect(out.model).not.toBe(CLAUDE_FAMILY_DEFAULTS.OPUS);
      expect(out.agent).toBe('codeReviewer');
    });

    it('respects provider=grok with explicit model passthrough', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { critic: { provider: 'grok', model: 'grok-4-fast' } } },
      };
      const out = resolveRoleAssignment('critic', cfg);
      expect(out.provider).toBe('grok');
      expect(out.model).toBe('grok-4-fast');
      expect(out.agent).toBe('critic');
    });

    it('respects provider=cursor and resolves to empty model (cursor-agent owns model selection)', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { provider: 'cursor' } } },
      };
      const out = resolveRoleAssignment('executor', cfg);
      expect(out.provider).toBe('cursor');
      expect(out.model).toBe('');
      expect(out.model).not.toBe(CLAUDE_FAMILY_DEFAULTS.OPUS);
      expect(out.agent).toBe('executor');
    });


    it('accepts provider=cursor for reviewer/verdict roles (issue #3880)', () => {
      // Cursor reviewers emit the verdict-file contract like every other
      // non-Claude provider, so the role gate that used to throw here is gone.
      for (const role of ['code-reviewer', 'critic', 'security-reviewer', 'test-engineer'] as const) {
        const cfg: PluginConfig = {
          team: { roleRouting: { [role]: { provider: 'cursor' } } },
        };
        expect(resolveRoleAssignment(role, cfg).provider).toBe('cursor');
      }
    });

    it('grok resolves configured externalModels.defaults.grokModel when model omitted', () => {
      const cfg: PluginConfig = {
        externalModels: { defaults: { grokModel: 'grok-code-fast-1' } },
        team: { roleRouting: { 'code-reviewer': { provider: 'grok' } } },
      };
      const out = resolveRoleAssignment('code-reviewer', cfg);
      expect(out.provider).toBe('grok');
      expect(out.model).toBe('grok-code-fast-1');
    });

    it('cursor resolves configured externalModels.defaults.cursorModel when model omitted', () => {
      const cfg: PluginConfig = {
        externalModels: { defaults: { cursorModel: 'cursor-grok-4.6-high' } },
        team: { roleRouting: { 'code-reviewer': { provider: 'cursor' } } },
      };
      const out = resolveRoleAssignment('code-reviewer', cfg);
      expect(out.provider).toBe('cursor');
      expect(out.model).toBe('cursor-grok-4.6-high');
    });

    it('tier name on cursor provider falls back to configured cursorModel', () => {
      // Previously a tier resolved to '' with no diagnostic, so a user asking
      // for HIGH silently got whatever cursor-agent defaults to.
      const cfg: PluginConfig = {
        externalModels: { defaults: { cursorModel: 'cursor-grok-4.6-high' } },
        team: { roleRouting: { executor: { provider: 'cursor', model: 'HIGH' } } },
      };
      expect(resolveRoleAssignment('executor', cfg).model).toBe('cursor-grok-4.6-high');
    });

    it('explicit cursor model id outranks the configured default', () => {
      const cfg: PluginConfig = {
        externalModels: { defaults: { cursorModel: 'composer-2.5' } },
        team: { roleRouting: { executor: { provider: 'cursor', model: 'cursor-grok-4.6-xhigh' } } },
      };
      expect(resolveRoleAssignment('executor', cfg).model).toBe('cursor-grok-4.6-xhigh');
    });

    it('unconfigured cursor stays empty so cursor-agent picks its own model', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { provider: 'cursor' } } },
      };
      expect(resolveRoleAssignment('executor', cfg).model).toBe('');
    });

    it('tier name on grok provider falls back to provider default (tiers are claude-centric)', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { provider: 'grok', model: 'HIGH' } } },
      };
      const out = resolveRoleAssignment('executor', cfg);
      expect(out.provider).toBe('grok');
      // tier names are claude-centric → grok ignores them and uses its (empty) default
      expect(out.model).toBe('');
      expect(out.model).not.toBe(CLAUDE_FAMILY_DEFAULTS.OPUS);
    });

    it('resolves tier name (HIGH) into Claude opus model for claude provider', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { provider: 'claude', model: 'HIGH' } } },
      };
      const out = resolveRoleAssignment('executor', cfg);
      expect(out.provider).toBe('claude');
      expect(out.model).toBe(CLAUDE_FAMILY_DEFAULTS.OPUS);
    });

    it('tier name on external provider falls back to provider builtin (tiers are claude-centric)', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { provider: 'codex', model: 'HIGH' } } },
      };
      const out = resolveRoleAssignment('executor', cfg);
      expect(out.provider).toBe('codex');
      expect(out.model).toBe(BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel);
    });

    it('respects explicit agent override', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { agent: 'debugger' } } },
      };
      const out = resolveRoleAssignment('executor', cfg);
      expect(out.agent).toBe('debugger');
    });

    it('respects routing.tierModels overrides for claude tier resolution', () => {
      const cfg: PluginConfig = {
        routing: { tierModels: { HIGH: 'claude-opus-custom-id' } },
        team: { roleRouting: { critic: { provider: 'claude', model: 'HIGH' } } },
      };
      const out = resolveRoleAssignment('critic', cfg);
      expect(out.model).toBe('claude-opus-custom-id');
    });

    it('resolves reasoningEffort from spec', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { provider: 'claude', reasoningEffort: 'high' } } },
      };
      const out = resolveRoleAssignment('executor', cfg);
      expect(out.reasoningEffort).toBe('high');
    });

    it('resolves reasoningEffort for external providers', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { critic: { provider: 'codex', reasoningEffort: 'ultra' } } },
      };
      const out = resolveRoleAssignment('critic', cfg);
      expect(out.reasoningEffort).toBe('ultra');
      expect(out.provider).toBe('codex');
    });

    it('does not include reasoningEffort when not specified', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { executor: { provider: 'claude' } } },
      };
      const out = resolveRoleAssignment('executor', cfg);
      expect(out.reasoningEffort).toBeUndefined();
    });
  });

  describe('orchestrator pinning', () => {
    it('orchestrator provider always pinned to claude even when user specifies codex', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { orchestrator: { model: 'HIGH' } } },
      };
      const out = resolveRoleAssignment('orchestrator', cfg);
      expect(out.provider).toBe('claude');
      expect(out.agent).toBe('omc');
    });

    it('does not pass an external provider model id to the pinned orchestrator', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { orchestrator: { provider: 'codex', model: 'gpt-5.3-codex' } } },
      };
      const out = resolveRoleAssignment('orchestrator', cfg);
      expect(out.provider).toBe('claude');
      expect(out.model).toBe(resolveRoleAssignment('orchestrator', EMPTY).model);
    });

    it('does not pass an external provider model id to the orchestrator fallback', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { orchestrator: { provider: 'gemini', model: 'gemini-2.5-pro' } } },
      };
      const snap = buildResolvedRoutingSnapshot(cfg);
      expect(snap.orchestrator.fallback.provider).toBe('claude');
      expect(snap.orchestrator.fallback.model).toBe(buildResolvedRoutingSnapshot(EMPTY).orchestrator.fallback.model);
    });

    it('keeps a tier name for the pinned orchestrator and its fallback when the spec names an external provider', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { orchestrator: { provider: 'codex', model: 'LOW' } } },
      };
      const expected = resolveRoleAssignment('orchestrator', {
        team: { roleRouting: { orchestrator: { provider: 'claude', model: 'LOW' } } },
      }).model;
      expect(expected).not.toBe(resolveRoleAssignment('orchestrator', EMPTY).model);
      expect(resolveRoleAssignment('orchestrator', cfg).model).toBe(expected);
      expect(buildResolvedRoutingSnapshot(cfg).orchestrator.fallback.model).toBe(expected);
    });

    it('does not pass a codex model id to the orchestrator fallback', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { orchestrator: { provider: 'codex', model: 'gpt-5.3-codex' } } },
      };
      const snap = buildResolvedRoutingSnapshot(cfg);
      expect(snap.orchestrator.fallback.provider).toBe('claude');
      expect(snap.orchestrator.fallback.model).toBe(buildResolvedRoutingSnapshot(EMPTY).orchestrator.fallback.model);
    });
  });

  describe('alias normalization', () => {
    it('"reviewer" alias normalizes to code-reviewer (resolved as code-reviewer)', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { reviewer: { provider: 'codex' } } as TeamRoleRoutingConfig },
      };
      const out = resolveRoleAssignment('reviewer' as CanonicalTeamRole, cfg);
      expect(out.provider).toBe('codex');
      expect(out.agent).toBe('codeReviewer');
    });

    it('canonical role lookup honors alias-keyed roleRouting entries', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { reviewer: { provider: 'gemini' } } as TeamRoleRoutingConfig },
      };
      const out = resolveRoleAssignment('code-reviewer', cfg);
      expect(out.provider).toBe('gemini');
      expect(out.agent).toBe('codeReviewer');
    });

    it('resolved snapshot uses alias-keyed routing entries for canonical stage roles', () => {
      const cfg: PluginConfig = {
        team: { roleRouting: { reviewer: { provider: 'codex' } } as TeamRoleRoutingConfig },
      };
      const snap = buildResolvedRoutingSnapshot(cfg);
      expect(snap['code-reviewer'].primary.provider).toBe('codex');
    });
  });

  describe('cli account of a role', () => {
    const CODEX_2_DIR = '/home/tester/.codex-2';
    const cfg: PluginConfig = {
      team: {
        accounts: [{ id: 'codex-2', type: 'cli', key: { dir: CODEX_2_DIR } }],
        roleRouting: {
          critic: { provider: 'codex', account: 'codex-2' },
        } as TeamRoleRoutingConfig,
      },
    };

    it('resolves the account of a role to its CLI home variable and directory', () => {
      expect(resolveRoleAssignment('critic', cfg).cliHome).toEqual({
        account: 'codex-2',
        variable: 'CODEX_HOME',
        dir: CODEX_2_DIR,
      });
    });

    it('gives a role without an account no CLI home', () => {
      expect(resolveRoleAssignment('executor', cfg).cliHome).toBeUndefined();
    });

    it('keeps the CLI home out of the Claude fallback of the same role', () => {
      const snap = buildResolvedRoutingSnapshot(cfg);
      expect(snap.critic.primary.cliHome?.account).toBe('codex-2');
      expect(snap.critic.fallback.provider).toBe('claude');
      expect(snap.critic.fallback.cliHome).toBeUndefined();
    });

    it('refuses a CLI home of a config built in code whose directory is not absolute', () => {
      const relative: PluginConfig = {
        team: {
          accounts: [{ id: 'codex-2', type: 'cli', key: { dir: 'codex-2' } }],
          roleRouting: { critic: { provider: 'codex', account: 'codex-2' } } as TeamRoleRoutingConfig,
        },
      };
      expect(() => buildResolvedRoutingSnapshot(relative)).toThrow(/team\.roleRouting\.critic\.account/);
    });

    it('refuses a CLI account id of a config built in code that is not id-shaped', () => {
      const badId: PluginConfig = {
        team: {
          accounts: [{ id: '../x', type: 'cli', key: { dir: CODEX_2_DIR } }],
          roleRouting: { critic: { provider: 'codex', account: '../x' } } as TeamRoleRoutingConfig,
        },
      };
      expect(() => buildResolvedRoutingSnapshot(badId)).toThrow(/team\.roleRouting\.critic\.account/);
    });
  });
});
