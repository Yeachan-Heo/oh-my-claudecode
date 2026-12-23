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

<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  it('built-in loader exposes 158 entries (156 canonical + 2 aliases) after the 5.0.0 retirement', () => {
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
  it('built-in loader exposes 124 entries (122 canonical + 2 aliases) after the 5.0.0 retirement', () => {
||||||||| 60fd103643
  it('built-in loader exposes 117 entries (115 canonical + 2 aliases) after the 5.0.0 retirement', () => {
=========
  it('built-in loader exposes 121 entries (119 canonical + 2 aliases) after the 5.0.0 retirement', () => {
>>>>>>>>> Temporary merge branch 2
=======
  it('built-in loader exposes 131 entries (129 canonical + 2 aliases) after the 5.0.0 retirement', () => {
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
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
    // Raised 88 -> 91 canonical when agent-topology, standup and video-pipeline
    // shipped as real skill directories; additions, not alias retirements.
    // Raised 91 -> 94 canonical when co-change, blue-green-deploy and pr-program
    // shipped as real skill directories; additions, not alias retirements.
    // Raised 94 -> 95 canonical when goal-draft shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 95 -> 97 canonical when agent-quality and actions-audit (manual
    // skills) shipped as real skill directories; additions, not alias retirements.
    // Raised 97 -> 100 canonical when repo-health, data-analysis and
    // bot-webhook-ui shipped as real skill directories; additions, not alias
    // retirements.
    // Raised 100 -> 111 canonical when km, doc-delivery, whats-new,
    // learn-codebase, beads, doc-sync, release-watch, plan-clusters,
    // design-audit, pathfinder and screenpipe shipped as real skill
    // directories; additions, not alias retirements.
    // Raised 111 -> 115 canonical when compress-file, design-lineage, issues and
    // guard shipped as real skill directories; additions, not alias retirements.
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    // Raised 115 -> 116 canonical when extragoal (external review gate) shipped
    // as a real skill directory; addition, not alias retirement.
    // Raised 116 -> 117 canonical when plan-attest shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 117 -> 118 canonical when webchat shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 118 -> 119 canonical when curate-skills shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 119 -> 120 canonical when connectors shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 120 -> 123 canonical when aside, ui-design-qa and import-session
    // shipped as real skill directories; additions, not alias retirements.
    // Raised 123 -> 125 canonical when debate and hook-author shipped as real skill
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
    // Raised 115 -> 122 canonical when blocked-page-recovery, browser, curate-skills, eval-integrity, integration-branch, moonshot, perf-diagnosis shipped as real skill
=======
    // Raised 129 -> 122 canonical when blocked-page-recovery, browser, curate-skills, eval-integrity, integration-branch, moonshot, perf-diagnosis shipped as real skill
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    // directories; additions, not alias retirements.
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    // Raised 125 -> 126 canonical when healthcheck shipped as a real skill
    // directory; addition, not alias retirement.
    // Raised 126 -> 127 canonical when session-audit shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 127 -> 131 canonical when blocked-page-recovery, browser,
    // integration-branch and perf-diagnosis shipped as real skill directories;
    // additions, not alias retirements.
    // Raised 131 -> 134 canonical when refine, api-design and string-review
    // shipped as real skill directories; additions, not alias retirements.
    // Raised 134 -> 146 canonical when the eleven retired-name stubs and
    // adversarial-qa shipped as real skill directories; this is an addition,
    // not an alias retirement.
    // Raised 146 -> 149 canonical when tech-debt-audit, find-simplifications and
    // repo-hygiene shipped as real skill directories; this is an addition, not an
    // alias retirement.
    // Raised 149 -> 150 canonical when test-audit shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 150 -> 151 canonical when refactor shipped as a real skill directory;
    // this is an addition, not an alias retirement.
    // Raised 151 -> 152 canonical when prompt-craft shipped as a real skill directory;
    // this is an addition, not an alias retirement.
    // Raised 152 -> 154 canonical when agent-reproduce-align and
    // agent-reproduce-feature shipped as real skill directories; this is an addition,
    // not an alias retirement.
    // Raised 154 -> 156 canonical when eval-integrity and moonshot shipped as real
    // skill directories; additions, not alias retirements.
||||||| merged common ancestors
||||||||| 60fd103643
=========
    // Raised 115 -> 119 canonical when aside, import-session, session-audit,
    // ui-design-qa shipped as real skill directories; additions, not alias
    // retirements.
>>>>>>>>> Temporary merge branch 2
=======
    // Raised 115 -> 129 canonical when api-debug, aside, attach-debugger,
    // import-session, session-audit, ui-design-qa, visual-qa shipped as real
    // skill directories; additions, not alias retirements.
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    const all = createBuiltinSkills();
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    expect(all).toHaveLength(158);
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
    expect(all).toHaveLength(124);
||||||||| 60fd103643
    expect(all).toHaveLength(117);
=========
    expect(all).toHaveLength(121);
>>>>>>>>> Temporary merge branch 2
=======
    expect(all).toHaveLength(131);
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    const canonical = all.filter((s) => !s.aliasOf);
    const aliases = all.filter((s) => !!s.aliasOf);
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    expect(canonical).toHaveLength(156);
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
    expect(canonical).toHaveLength(122);
||||||||| 60fd103643
    expect(canonical).toHaveLength(115);
=========
    expect(canonical).toHaveLength(119);
>>>>>>>>> Temporary merge branch 2
=======
    expect(canonical).toHaveLength(129);
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    expect(aliases).toHaveLength(2);
    expect(aliases.map((s) => s.name).sort()).toEqual(['cancel-ralph', 'psm'].sort());
  });
});
