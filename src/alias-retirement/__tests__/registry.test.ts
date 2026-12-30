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

  it('built-in loader exposes 201 entries (199 canonical + 2 aliases) after the 5.0.0 retirement', () => {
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
    // Raised 111 -> 120 canonical when compress-file, design-lineage, issues and
    // guard shipped as real skill directories; additions, not alias retirements.
    // Raised 115 -> 116 canonical when extragoal (external review gate) shipped
    // as a real skill directory; addition, not alias retirement.
    // Raised 116 -> 117 canonical when plan-attest shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 117 -> 118 canonical when curate-skills shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 118 -> 119 canonical when connectors shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 119 -> 122 canonical when aside, ui-design-qa and import-session
    // shipped as real skill directories; additions, not alias retirements.
    // Raised 123 -> 125 canonical when debate and hook-author shipped as real skill
    // Raised 160 -> 163 canonical with annotate; additions, not alias retirements.
    // directories; additions, not alias retirements.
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
    // Raised 154 -> 163 canonical when computer-use, repo-recap,
    // semantic-grep-install, stuck, mobile-qa and team-report shipped as real skill
    // directories; additions, not alias retirements.
    // Raised 163 -> 164 canonical when docs-audit shipped as a real skill
    // Raised by one canonical skill: knowledge-agent.
    // directory; an addition, not an alias retirement.
    // Raised 164 -> 165 canonical when figma shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 160 -> 161 canonical when instructions-promote shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 161 -> 162 canonical when the manual mcp-call skill shipped as a real
    // skill directory; an addition, not an alias retirement.
    // Raised 162 -> 164 canonical when eval-integrity and moonshot shipped as real
    // Raised 190 -> 191 canonical when tool-policy-draft shipped as a real skill.
    // Raised 191 -> 195 canonical when merge-gate shipped as a real skill.
    // skill directories; additions, not alias retirements.
    // Raised 162 -> 163 canonical when native-first shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 163 -> 164 canonical when design-extract shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 166 -> 167 canonical when instructions-promote shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 167 -> 168 canonical when code-wiki shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 168 -> 169 canonical when migrate-config shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 161 -> 162 canonical when instructions-promote shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 162 -> 163 canonical when the manual mcp-call skill shipped as a real
    // skill directory; an addition, not an alias retirement.
    // Raised 162 -> 163 canonical when tune shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 171 -> 172 canonical when council shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 172 -> 174 canonical when content-anatomy and owner-goals shipped as
    // real skill directories; additions, not alias retirements.
    // Raised 174 -> 175 canonical when graph-design shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 175 -> 176 canonical when streamdeck-cmux shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 176 -> 179 canonical when api-debug, attach-debugger and visual-qa shipped as real skill
    // directories; additions, not alias retirements.
    // Raised 179 -> 180 canonical when discipline shipped as a real skill directory;
    // an addition, not an alias retirement.
    // Raised 180 -> 182 canonical when manager and one-three-one shipped as real
    // skill directories; additions, not alias retirements.
    // Raised 182 -> 185 canonical when effort-estimate, issue-create and pr-reviewers shipped as real
    // skill directories; additions, not alias retirements.
    // Raised 185 -> 186 canonical when annotate shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 186 -> 187 canonical when test-failures shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 187 -> 188 canonical when mem-search shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 188 -> 189 canonical when project-journey shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 189 -> 190 canonical when brainstorm shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 192 -> 195 canonical when memory-review shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 195 -> 206 canonical when bash-stats shipped as a real skill.
    // Raised 192 -> 194 canonical when knowledge-agent and contribute-fix shipped as real skill
    // directories; an addition, not an alias retirement.
    // Raised 195 -> 196 canonical when undo shipped as a real skill directory; an addition, not an alias retirement.
    const all = createBuiltinSkills();
    // Raised 196 -> 196 canonical when contribute-fix shipped as a real skill
    // directory; this is an addition, not an alias retirement.
    // Raised 196 -> 196 canonical when memory-palace shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 196 -> 197 canonical when features shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 197 -> 198 canonical when provider-add shipped as a real skill
    // directory; an addition, not an alias retirement.
    // Raised 198 -> 199 canonical when skill-router shipped as a real skill
    // directory; an addition, not an alias retirement.
    expect(all).toHaveLength(201);
    const canonical = all.filter((s) => !s.aliasOf);
    const aliases = all.filter((s) => !!s.aliasOf);
    expect(canonical).toHaveLength(199);
    expect(aliases).toHaveLength(2);
    expect(aliases.map((s) => s.name).sort()).toEqual(['cancel-ralph', 'psm'].sort());
  });
});
