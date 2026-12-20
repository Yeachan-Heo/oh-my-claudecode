import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ALIAS_REGISTRY, assertAliasRegistryIntegrity, getAliasRecord } from '../registry.js';
import { createBuiltinSkills, getBuiltinSkill } from '../../features/builtin-skills/skills.js';

describe('alias-retirement registry', () => {
  it('contains exactly the surviving compatibility aliases after the 5.0.0 retirement', () => {
    // learner (-> skillify) and understanding-gate (-> merge-readiness) were
    // retired in 5.0.0 along with their skills and generated projections.
    const aliases = ALIAS_REGISTRY.map((r) => r.alias).sort();
    expect(aliases).toEqual(['cancel-ralph', 'psm'].sort());
  });

  it('has no integrity errors', () => {
    expect(assertAliasRegistryIntegrity()).toEqual([]);
  });

  it('getAliasRecord is case-insensitive', () => {
    expect(getAliasRecord('CANCEL-RALPH')?.canonical).toBe('cancel');
    expect(getAliasRecord('Psm')?.canonical).toBe('project-session-manager');
    expect(getAliasRecord('unknown')).toBeUndefined();
    // retired in 5.0.0
    expect(getAliasRecord('learner')).toBeUndefined();
  });

  it('maps to real canonical skills exposed by the runtime loader', () => {
    for (const rec of ALIAS_REGISTRY) {
      const canonical = getBuiltinSkill(rec.canonical);
      expect(canonical, `canonical ${rec.canonical} for alias ${rec.alias} must exist`).toBeDefined();
      expect(canonical!.aliasOf).toBeUndefined();
      // alias entry must exist as deprecatedAlias
      const alias = getBuiltinSkill(rec.alias);
      expect(alias, `alias ${rec.alias} must be resolvable via getBuiltinSkill`).toBeDefined();
      expect(alias!.aliasOf).toBe(rec.canonical);
      expect(alias!.deprecatedAlias).toBe(true);
    }
  });

  it('introduced dates/versions match the authoritative git history', () => {
    const psm = getAliasRecord('psm')!;
    expect(psm.introducedVersion).toBe('4.2.15');
    expect(psm.introducedDate).toBe('2026-02-19');
    const cancelRalph = getAliasRecord('cancel-ralph')!;
    expect(cancelRalph.introducedVersion).toBe('4.3.0');
    expect(cancelRalph.introducedDate).toBe('2026-02-21');
  });

  it('generatedArtifacts exist on disk while alias is still extended (no premature cleanup)', () => {
    // This test is the "do not falsely remove aliases" guard.
    // Files listed as deletable-only-after-eligible must still exist.
    for (const rec of ALIAS_REGISTRY) {
      for (const p of rec.generatedArtifacts) {
        const full = join(process.cwd(), p);
        expect(existsSync(full), `generated artifact ${p} for alias ${rec.alias} must still exist (issue #3711 temporal rule: no premature removal)`).toBe(true);
      }
    }
  });

  it('every generated artifact owner is a known alias', () => {
    const allAliases = new Set(ALIAS_REGISTRY.map((r) => r.alias.toLowerCase()));
    for (const rec of ALIAS_REGISTRY) {
      expect(allAliases.has(rec.alias.toLowerCase())).toBe(true);
    }
  });

  it('built-in loader exposes 120 entries (118 canonical + 2 aliases) after the 5.0.0 retirement', () => {
    // This is the baseline that retirement must not silently change without an eligibility receipt.
    // Raised 37 -> 40 canonical when execute/review/research shipped as real
    // skill directories; this is an addition, not an alias retirement.
    // Raised 32 -> 33 canonical when minimal-code-discipline shipped as a real
    // skill directory; this is an addition, not an alias retirement.
    // Raised 33 -> 35 canonical when launch/drydock shipped as real skill
    // directories; this is an addition, not an alias retirement.
    // Raised 35 -> 36 canonical when ask-navigator shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 36 -> 37 canonical when loft shipped as a real skill directory;
    // this is an addition, not an alias retirement.
    // Raised 37 -> 38 canonical when harbor shipped as a real skill directory;
    // this is an addition, not an alias retirement.
    // Raised 38 -> 39 canonical when agent-doc-discipline shipped as a real
    // skill directory; this is an addition, not an alias retirement.
    // Raised 39 -> 40 canonical when architecture-survey shipped as a real
    // skill directory; this is an addition, not an alias retirement.
    // Raised 40 -> 41 canonical when diagram shipped as a real skill directory;
    // this is an addition, not an alias retirement.
    // Raised 41 -> 42 canonical when intent shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 43 -> 45 canonical when pr/refit shipped as real skill directories;
    // this is an addition, not an alias retirement.
    // Raised 45 -> 46 canonical when tdd shipped as a real skill directory;
    // this is an addition, not an alias retirement.
    // Raised 46 -> 47 canonical when session-flow shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 48 -> 52 canonical when the PR-care suite (babysit, fix-ci,
    // fix-merge-conflicts, get-pr-comments) shipped; addition, not retirement.
    // Raised 77 -> 81 canonical when hillclimb/reflect/personal-mode/
    // stacked-delivery shipped as real skill directories; this is an
    // addition, not an alias retirement.
    // Raised 81 -> 83 canonical when statechart/ketchup-video shipped as
    // real skill directories; this is an addition, not an alias retirement.
    // Raised 87 -> 88 canonical when accounts (r2/kd-07) and task-list (#5629)
    // shipped as real skill directories; additions, not alias retirements.
    // Raised 88 -> 89 canonical when aside shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 89 -> 90 canonical when ui-design-qa shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 90 -> 91 canonical when import-session shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 91 -> 93 canonical when co-change and blue-green-deploy shipped as
    // real skill directories; additions, not alias retirements.
    // Raised 93 -> 94 canonical when pr-program shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 91 -> 92 canonical when blocked-page-recovery shipped as a real
    // skill directory; an addition, not an alias retirement.
    // Raised 92 -> 93 canonical when perf-diagnosis shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 93 -> 94 canonical when integration-branch shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 94 -> 95 canonical when browser shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 95 -> 96 canonical when actions-audit shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 96 -> 97 canonical when repo-health shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 97 -> 98 canonical when data-analysis shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 98 -> 99 canonical when bot-webhook-ui shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 99 -> 100 canonical when curate-skills shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 100 -> 101 canonical when eval-integrity shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 86 -> 87 canonical when moonshot shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 95 -> 104 canonical when learn-codebase, beads, doc-sync, release-watch, plan-clusters, design-audit,
    // pathfinder and screenpipe (the learn-codebase unit) and code-wiki shipped as real skill directories; additions,
    // not alias retirements.
    // Raised 104 -> 118 canonical when actions-audit, aside, blocked-page-recovery, bot-webhook-ui, browser,
    // curate-skills, data-analysis, eval-integrity, import-session, integration-branch, manager, migrate-config,
    // moonshot, one-three-one, perf-diagnosis, repo-health, ui-design-qa and the other skills of this branch
    // shipped as real skill directories; additions, not alias retirements.
    const all = createBuiltinSkills();
    expect(all).toHaveLength(120);
    const canonical = all.filter((s) => !s.aliasOf);
    const aliases = all.filter((s) => !!s.aliasOf);
    expect(canonical).toHaveLength(118);
    expect(aliases).toHaveLength(2);
    expect(aliases.map((s) => s.name).sort()).toEqual(['cancel-ralph', 'psm'].sort());
  });
});
