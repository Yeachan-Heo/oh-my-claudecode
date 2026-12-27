import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliAgentType } from '../team/model-contract.js';

const availability = vi.hoisted(() => ({
  claude: true,
  codex: false,
  gemini: false,
  cursor: false,
  grok: false,
  antigravity: false,
}));

vi.mock('../team/model-contract.js', () => ({
  isCliAvailable: (agentType: CliAgentType) => availability[agentType as keyof typeof availability],
}));

import {
  detectSkillRuntimeAvailability,
  maskInvocationScope,
  renderSkillRuntimeGuidance,
  selectSkillInvocationMode,
} from '../features/builtin-skills/runtime-guidance.js';

describe('runtime-guidance: invocation scope masking', () => {
  it('keeps explicit quality-mode flags after in-word apostrophes', () => {
    expect(selectSkillInvocationMode('ai-slop-cleaner', "don't alter behavior --comments")).toBe('comments');
    expect(selectSkillInvocationMode('ai-slop-cleaner', "won't touch docs --agent-docs")).toBe('agent-docs');
    expect(selectSkillInvocationMode('technical-writing', "it's fine as-is --unslop")).toBe('unslop');
    expect(maskInvocationScope("don't")).toBe("don't");
  });

  it('still treats quoted and escaped quality-mode flags as literal', () => {
    expect(selectSkillInvocationMode('ai-slop-cleaner', "'--comments'")).toBeUndefined();
    expect(selectSkillInvocationMode('ai-slop-cleaner', "don't alter '--comments'")).toBeUndefined();
    expect(selectSkillInvocationMode('ai-slop-cleaner', String.raw`don\'t \--agent-docs`)).toBeUndefined();
  });

  it('still rejects conflicting quality modes after contractions', () => {
    expect(() => selectSkillInvocationMode('ai-slop-cleaner', "don't --comments --agent-docs"))
      .toThrow(/Conflicting modes/);
  });
});

describe('runtime-guidance: ralplan/plan/ralph Codex availability', () => {
  beforeEach(() => {
    availability.claude = true;
    availability.codex = false;
    availability.gemini = false;
    availability.cursor = false;
  });

  describe('renderSkillRuntimeGuidance for plan-family skills', () => {
    const planSkills = ['ralplan', 'omc-plan', 'plan'] as const;

    it.each(planSkills)(
      'injects Codex availability guidance for "%s" when Codex is available',
      (skillName) => {
        availability.codex = true;
        const guidance = renderSkillRuntimeGuidance(skillName);
        expect(guidance).toContain('## Provider Runtime Availability');
        expect(guidance).toContain('Codex CLI is installed and available');
        expect(guidance).toContain('Do NOT report Codex as unavailable');
        expect(guidance).toContain('--architect codex');
        expect(guidance).toContain('--critic codex');
      },
    );

    it.each(planSkills)(
      'renders no Codex guidance for "%s" when Codex is unavailable',
      (skillName) => {
        availability.codex = false;
        const guidance = renderSkillRuntimeGuidance(skillName);
        expect(guidance).toBe('');
      },
    );
  });

  describe('renderSkillRuntimeGuidance for ralph', () => {
    it('injects critic-only guidance when Codex is available', () => {
      availability.codex = true;
      const guidance = renderSkillRuntimeGuidance('ralph');
      expect(guidance).toContain('## Provider Runtime Availability');
      expect(guidance).toContain('Codex CLI is installed and available');
      expect(guidance).toContain('--critic=codex');
      expect(guidance).not.toContain('--architect codex');
    });

    it('renders no guidance when Codex is unavailable', () => {
      availability.codex = false;
      expect(renderSkillRuntimeGuidance('ralph')).toBe('');
    });
  });

  describe('unrelated skills are not affected', () => {
    it('does not inject guidance for skills without Codex support', () => {
      availability.codex = true;
      expect(renderSkillRuntimeGuidance('autopilot')).toBe('');
      expect(renderSkillRuntimeGuidance('ultrawork')).toBe('');
      expect(renderSkillRuntimeGuidance('ccg')).toBe('');
    });
  });

  describe('detectSkillRuntimeAvailability safety', () => {
    it('returns false for a provider whose detector throws instead of crashing', () => {
      const throwingDetector = (agentType: CliAgentType) => {
        if (agentType === 'codex') {
          throw new Error(
            'External LLM provider "codex" is blocked by security policy (disableExternalLLM).',
          );
        }
        return agentType === 'claude';
      };

      const result = detectSkillRuntimeAvailability(throwingDetector);
      expect(result.claude).toBe(true);
      expect(result.codex).toBe(false);
      expect(result.gemini).toBe(false);
    });

    it('returns false for all providers when detector throws for every call', () => {
      const alwaysThrows = () => {
        throw new Error('everything is broken');
      };

      const result = detectSkillRuntimeAvailability(alwaysThrows);
      expect(result.claude).toBe(false);
      expect(result.codex).toBe(false);
      expect(result.gemini).toBe(false);
    });

    it('returns correct values when detector does not throw', () => {
      availability.codex = true;
      const result = detectSkillRuntimeAvailability();
      expect(result.claude).toBe(true);
      expect(result.codex).toBe(true);
      expect(result.gemini).toBe(false);
    });
  });
});
