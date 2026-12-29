/**
 * The rules that read OMC state (team role routing, team worker profiles, reply ingress) and the policy sections that
 * name them. The OMC state comes from an injected source, so no file of the machine is read, except in the one block
 * that loads a real configuration from a temporary repository under the home directory.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getConfigPaths } from '../../config/loader.js';
import type { SecurityConfig } from '../../lib/security-config.js';
import { checkPolicy } from '../check.js';
import type { PolicyEvidence } from '../evidence.js';
import { defaultOmcState, type OmcStateSource, type ReplyState } from '../omc-state.js';
import { parsePolicy, type PolicyDocument } from '../schema.js';
import type { PolicyFinding } from '../types.js';
import { CANONICAL_TEAM_ROLES, type WorkerProfile } from '../vocabulary.js';

const SECURITY_OFF: SecurityConfig = {
  restrictToolPaths: false,
  pythonSandbox: false,
  disableProjectSkills: false,
  disableAutoUpdate: false,
  hardMaxIterations: 500,
  disableRemoteMcp: false,
  disableExternalLLM: false,
};

const EMPTY_EVIDENCE: PolicyEvidence = { cwd: '/nonexistent-repo', settings: [], mcpServers: [] };

/** The roles that a rule checks without a role: every canonical role but the orchestrator, which is pinned to claude. */
const CHECKED_ROLES = CANONICAL_TEAM_ROLES.filter((role) => role !== 'orchestrator');

interface FakeState {
  /** The providers of the roles that have an entry; every other role is on claude. */
  routing?: Record<string, string>;
  throwRouting?: boolean;
  throwWorkers?: boolean;
  profile?: WorkerProfile;
  /** A profile per role; a role without an entry gets `profile`. */
  profiles?: Partial<Record<string, WorkerProfile>>;
  reply?: ReplyState | null;
}

function fakeOmc(state: FakeState = {}): OmcStateSource {
  return {
    roleRouting: () => {
      if (state.throwRouting) throw new Error('the configuration cannot be read');
      return Object.fromEntries(CANONICAL_TEAM_ROLES.map((role) => [role, state.routing?.[role] ?? 'claude']));
    },
    workerProfile: (role) => {
      if (state.throwWorkers) throw new Error('the worker profile cannot be read');
      return state.profiles?.[role] ?? state.profile ?? 'bypass';
    },
    reply: () => state.reply ?? null,
  };
}

function run(policy: PolicyDocument, omc: OmcStateSource, role?: string): PolicyFinding[] {
  return checkPolicy(policy, EMPTY_EVIDENCE, { security: () => SECURITY_OFF, omc, role });
}

function ids(findings: PolicyFinding[]): string[] {
  return findings.map((finding) => finding.checkId);
}

describe('policy check, team role routing', () => {
  it('reports a configured role whose provider the policy does not allow, at the role path', () => {
    const findings = run({ team: { roleRouting: { allowProviders: ['claude'] } } }, fakeOmc({ routing: { executor: 'codex' } }));
    expect(findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/team-role-provider-disallowed',
        ocPath: 'team.roleRouting.executor.provider',
      }),
    ]);
    expect(findings[0].fixHint).not.toBe('');
  });

  it('reports a configured role whose provider the policy denies', () => {
    const omc = fakeOmc({ routing: { executor: 'codex', planner: 'claude' } });
    expect(ids(run({ team: { roleRouting: { denyProviders: ['codex'] } } }, omc))).toEqual(['policy/team-role-provider-denied']);
  });

  it('gives a role without an entry the default provider, claude, when that role is checked', () => {
    const policy: PolicyDocument = { team: { roleRouting: { allowProviders: ['codex'] } } };
    expect(run(policy, fakeOmc(), 'architect').map((finding) => finding.ocPath)).toEqual([
      'team.roleRouting.architect.provider',
    ]);
  });

  it('checks every canonical role but the orchestrator without a role, so a role without an entry is checked too', () => {
    const policy: PolicyDocument = { team: { roleRouting: { allowProviders: ['codex'] } } };
    const findings = run(policy, fakeOmc({ routing: { executor: 'codex' } }));
    expect(findings.map((finding) => finding.ocPath).sort()).toEqual(
      CHECKED_ROLES.filter((role) => role !== 'executor')
        .map((role) => `team.roleRouting.${role}.provider`)
        .sort(),
    );
  });

  it('gives the orchestrator no provider finding, since it is pinned to claude', () => {
    const policy: PolicyDocument = { team: { roleRouting: { allowProviders: ['codex'] } } };
    expect(run(policy, fakeOmc(), 'orchestrator')).toEqual([]);
  });

  it('applies the provider rule of a role scope to its own role only', () => {
    const policy: PolicyDocument = {
      scopes: { impl: { roles: ['executor'], team: { roleRouting: { denyProviders: ['codex'] } } } },
    };
    const findings = run(policy, fakeOmc({ routing: { executor: 'codex', planner: 'codex' } }));
    expect(findings.map((finding) => finding.ocPath)).toEqual(['team.roleRouting.executor.provider']);
  });

  it('reports the routing rule as unobservable when the configuration cannot be read', () => {
    const findings = run({ team: { roleRouting: { allowProviders: ['claude'] } } }, fakeOmc({ throwRouting: true }));
    expect(ids(findings)).toEqual(['policy/omc-state-unobservable']);
    expect(findings[0].message).toContain('team.roleRouting');
  });
});

describe('policy check, team workers', () => {
  const POLICY: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['read'] } } };

  it('reports a role whose worker profile is not allowed', () => {
    const omc = fakeOmc({ profile: 'guarded' });
    expect(ids(run(POLICY, omc, 'critic'))).toEqual(['policy/team-worker-profile-disallowed']);
  });

  it('checks the worker profile of every role but the orchestrator without a role', () => {
    const policy: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['guarded'] } } };
    const findings = run(policy, fakeOmc({ profile: 'bypass' }));
    expect(ids(findings)).toEqual(CHECKED_ROLES.map(() => 'policy/team-worker-profile-disallowed'));
    expect(findings.map((finding) => finding.message)).toEqual(
      CHECKED_ROLES.map((role) => expect.stringContaining(`the ${role} worker runs`)),
    );
  });

  it('checks a scope rule for its own role without a role, and for no other role', () => {
    const policy: PolicyDocument = {
      scopes: { readers: { roles: ['critic'], team: { workers: { allowPermissionProfiles: ['read'] } } } },
    };
    const findings = run(policy, fakeOmc({ profile: 'guarded' }));
    expect(ids(findings)).toEqual(['policy/team-worker-profile-disallowed']);
    expect(findings[0].message).toContain('the critic worker runs');
  });

  it('gives no finding for a profile the policy allows', () => {
    const policy: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['guarded'] } } };
    expect(run(policy, fakeOmc({ profile: 'guarded' }), 'critic')).toEqual([]);
  });

  it('judges the profile of each role on its own, so a role-specific profile gives its own finding only', () => {
    const policy: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['guarded'] } } };
    const findings = run(policy, fakeOmc({ profile: 'bypass', profiles: { critic: 'guarded' } }));
    expect(findings.map((finding) => finding.message)).toEqual(
      CHECKED_ROLES.filter((role) => role !== 'critic').map((role) => expect.stringContaining(`the ${role} worker runs`)),
    );
  });

  it('reports one unobservable finding without a role when the worker profile cannot be read, not one per role', () => {
    const policy: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['guarded'] } } };
    expect(ids(run(policy, fakeOmc({ throwWorkers: true })))).toEqual(['policy/omc-state-unobservable']);
  });

  it('allows the read profile under a guarded allow-list, since read is the stricter profile', () => {
    const policy: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['guarded'] } } };
    expect(run(policy, fakeOmc({ profile: 'read' }), 'architect')).toEqual([]);
  });

  it('still reports the read profile when the allow-list names neither read nor guarded', () => {
    const policy: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['bypass'] } } };
    expect(ids(run(policy, fakeOmc({ profile: 'read' }), 'architect'))).toEqual(['policy/team-worker-profile-disallowed']);
  });
});

describe('policy check, reply ingress', () => {
  const SLACK_OPEN: ReplyState = { platforms: ['slack-bot'], authorizedDiscordUserIds: [], authorizedSlackUserIds: [] };
  const REQUIRE: PolicyDocument = { ingress: { reply: { requireAuthorizedUsers: true } } };

  it('reports an enabled Slack reply platform with no authorized user, at the Slack list', () => {
    const findings = run(REQUIRE, fakeOmc({ reply: SLACK_OPEN }));
    expect(findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/ingress-reply-open',
        ocPath: 'notifications.reply.authorizedSlackUserIds',
      }),
    ]);
  });

  it('gives no finding with one authorized Slack user', () => {
    const reply: ReplyState = { ...SLACK_OPEN, authorizedSlackUserIds: ['U12345678'] };
    expect(run(REQUIRE, fakeOmc({ reply }))).toEqual([]);
  });

  it('gives no finding when no reply platform is enabled', () => {
    expect(run(REQUIRE, fakeOmc({ reply: null }))).toEqual([]);
  });

  it('reports a reply platform the policy does not allow', () => {
    const reply: ReplyState = {
      platforms: ['slack-bot', 'telegram'],
      authorizedDiscordUserIds: [],
      authorizedSlackUserIds: ['U12345678'],
    };
    expect(ids(run({ ingress: { reply: { allowPlatforms: ['slack-bot'] } } }, fakeOmc({ reply })))).toEqual([
      'policy/ingress-reply-platform-disallowed',
    ]);
  });

  it('reports Telegram with requireAuthorizedUsers as unobservable, since OMC keeps no Telegram user list', () => {
    const reply: ReplyState = { platforms: ['telegram'], authorizedDiscordUserIds: [], authorizedSlackUserIds: [] };
    expect(ids(run(REQUIRE, fakeOmc({ reply })))).toEqual(['policy/omc-state-unobservable']);
  });

  it('reports an enabled Feishu reply as unobservable under requireAuthorizedUsers, and as not allowed by allowPlatforms', () => {
    const reply: ReplyState = { platforms: [], feishu: true, authorizedDiscordUserIds: [], authorizedSlackUserIds: [] };
    expect(ids(run(REQUIRE, fakeOmc({ reply })))).toEqual(['policy/omc-state-unobservable']);
    expect(ids(run({ ingress: { reply: { allowPlatforms: ['telegram'] } } }, fakeOmc({ reply })))).toEqual([
      'policy/ingress-reply-platform-disallowed',
    ]);
  });
});

describe('policy file, OMC state sections', () => {
  it('accepts the team and ingress sections with their known values', () => {
    const parsed = parsePolicy(
      JSON.stringify({
        team: { roleRouting: { allowProviders: ['claude', 'codex'] }, workers: { allowPermissionProfiles: ['guarded', 'read'] } },
        ingress: { reply: { requireAuthorizedUsers: true, allowPlatforms: ['slack-bot'] } },
      }),
    );
    expect(parsed.findings).toEqual([]);
    expect(parsed.policy).not.toBeNull();
  });

  it('rejects an unknown worker profile and an unknown reply platform, naming each key', () => {
    const parsed = parsePolicy(
      JSON.stringify({
        team: { workers: { allowPermissionProfiles: ['yolo'] } },
        ingress: { reply: { allowPlatforms: ['irc'] } },
      }),
    );
    expect(parsed.policy).toBeNull();
    expect(parsed.findings.map((finding) => finding.ocPath)).toEqual(
      expect.arrayContaining(['policy.jsonc:team.workers.allowPermissionProfiles', 'policy.jsonc:ingress.reply.allowPlatforms']),
    );
  });
});

describe('default OMC state, team roles and worker profiles', () => {
  let root = '';
  let savedSwitch: string | undefined;
  let savedConfigHomes: Record<'XDG_CONFIG_HOME' | 'APPDATA', string | undefined>;

  /** Replaces the user configuration: under a guarded switch the runtime ignores the providers of the project file. */
  function writeConfig(config: object): void {
    writeFileSync(getConfigPaths(root).user, JSON.stringify(config));
  }

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), 'omc-state-profile-'));
    savedConfigHomes = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, APPDATA: process.env.APPDATA };
    process.env.XDG_CONFIG_HOME = join(root, 'config-home');
    process.env.APPDATA = join(root, 'config-home');
    mkdirSync(dirname(getConfigPaths(root).user), { recursive: true });
    writeConfig({ team: { roleRouting: { critic: { provider: 'gemini' }, executor: { provider: 'codex' } } } });
    savedSwitch = process.env.OMC_TEAM_WORKER_PERMISSIONS;
    process.env.OMC_TEAM_WORKER_PERMISSIONS = 'guarded';
  });

  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.OMC_TEAM_WORKER_PERMISSIONS;
    else process.env.OMC_TEAM_WORKER_PERMISSIONS = savedSwitch;
    for (const [name, value] of Object.entries(savedConfigHomes)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('gives a role routed to another provider its bypass, and a role on codex or on the default claude its guarded profile', () => {
    const omc = defaultOmcState(root);
    expect(omc.workerProfile('critic')).toBe('bypass');
    expect(omc.workerProfile('executor')).toBe('guarded');
    expect(omc.workerProfile('planner')).toBe('guarded');
  });

  it('reads an alias key through the runtime lookup, so reviewer routes code-reviewer', () => {
    writeConfig({ team: { roleRouting: { reviewer: { provider: 'gemini' } } } });
    const omc = defaultOmcState(root);
    expect(omc.roleRouting()['code-reviewer']).toBe('gemini');
    expect(omc.workerProfile('code-reviewer')).toBe('bypass');
  });

  it('gives a role without an entry the team default provider, and the orchestrator claude', () => {
    writeConfig({ team: { ops: { defaultAgentType: 'gemini' } } });
    const omc = defaultOmcState(root);
    expect(omc.roleRouting()).toMatchObject({ planner: 'gemini', orchestrator: 'claude' });
    expect(omc.workerProfile('planner')).toBe('bypass');
  });

  it('routes a role with no entry to the team default, and a role whose entry has no provider to claude', () => {
    writeConfig({
      team: {
        ops: { defaultAgentType: 'gemini' },
        roleRouting: { executor: { model: 'HIGH' }, critic: { provider: 'codex' } },
      },
    });
    const omc = defaultOmcState(root);
    expect(omc.roleRouting()).toMatchObject({ executor: 'claude', critic: 'codex', planner: 'gemini', orchestrator: 'claude' });
    expect(omc.workerProfile('executor')).toBe('guarded');
    expect(omc.workerProfile('planner')).toBe('bypass');
  });

  it('routes an alias entry like its canonical role, with or without a provider', () => {
    writeConfig({ team: { ops: { defaultAgentType: 'gemini' }, roleRouting: { reviewer: { model: 'HIGH' } } } });
    expect(defaultOmcState(root).roleRouting()['code-reviewer']).toBe('claude');
    writeConfig({ team: { ops: { defaultAgentType: 'gemini' }, roleRouting: { reviewer: { provider: 'codex' } } } });
    expect(defaultOmcState(root).roleRouting()['code-reviewer']).toBe('codex');
  });

  it('applies denyProviders to the provider each role is routed to, in both directions', () => {
    writeConfig({
      team: {
        ops: { defaultAgentType: 'gemini' },
        roleRouting: { executor: { model: 'HIGH' }, critic: { provider: 'codex' } },
      },
    });
    const omc = defaultOmcState(root);
    const deniedOf = (provider: string): string[] =>
      checkPolicy({ team: { roleRouting: { denyProviders: [provider] } } }, EMPTY_EVIDENCE, { security: () => SECURITY_OFF, omc })
        .map((finding) => finding.ocPath)
        .sort();
    expect(deniedOf('claude')).toEqual(['team.roleRouting.executor.provider']);
    expect(deniedOf('gemini')).toEqual(
      CHECKED_ROLES.filter((role) => role !== 'executor' && role !== 'critic')
        .map((role) => `team.roleRouting.${role}.provider`)
        .sort(),
    );
  });

  it('applies the team default provider in a team rule checked without a role', () => {
    writeConfig({ team: { ops: { defaultAgentType: 'gemini' } } });
    const findings = checkPolicy({ team: { roleRouting: { denyProviders: ['gemini'] } } }, EMPTY_EVIDENCE, {
      security: () => SECURITY_OFF,
      omc: defaultOmcState(root),
    });
    expect(findings.map((finding) => finding.ocPath).sort()).toEqual(
      CHECKED_ROLES.map((role) => `team.roleRouting.${role}.provider`).sort(),
    );
  });
});
