/**
 * The rules that read OMC state (team role routing, team worker profiles, reply ingress) and the policy sections that
 * name them. The OMC state comes from an injected source, so no file of the machine is read.
 */

import { describe, expect, it } from 'vitest';
import type { SecurityConfig } from '../../lib/security-config.js';
import { checkPolicy } from '../check.js';
import type { PolicyEvidence } from '../evidence.js';
import type { OmcStateSource, ReplyState } from '../omc-state.js';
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

interface FakeState {
  routing?: Record<string, string>;
  throwRouting?: boolean;
  profile?: WorkerProfile;
  reply?: ReplyState | null;
}

function fakeOmc(state: FakeState = {}): OmcStateSource {
  return {
    roleRouting: () => {
      if (state.throwRouting) throw new Error('the configuration cannot be read');
      return state.routing ?? {};
    },
    workerProfile: () => state.profile ?? 'bypass',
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
    expect(run(policy, fakeOmc())).toEqual([]);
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

  it('checks every canonical role without a role, so a global profile rule is enforced by a plain check', () => {
    const policy: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['guarded'] } } };
    const findings = run(policy, fakeOmc({ profile: 'bypass' }));
    expect(ids(findings)).toEqual(CANONICAL_TEAM_ROLES.map(() => 'policy/team-worker-profile-disallowed'));
    expect(findings.map((finding) => finding.message)).toEqual(
      CANONICAL_TEAM_ROLES.map((role) => expect.stringContaining(`the ${role} worker runs`)),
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
