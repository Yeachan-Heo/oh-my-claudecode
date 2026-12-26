import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../hooks/autopilot/types.js';

const SKILL = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'autopilot', 'SKILL.md'),
  'utf8',
);

const CONFIG_KEYS = [
  'maxIterations',
  'planning',
  'execution',
  'team.agentTypes',
  'verification',
  'qa',
  'skipQa',
  'maxQaCycles',
  'skipValidation',
  'maxValidationRounds',
  'pauseAfterExpansion',
  'pauseAfterPlanning',
];

describe('autopilot skill config keys', () => {
  it('names every config key the skill applies', () => {
    for (const key of CONFIG_KEYS) {
      expect(SKILL, key).toContain(`\`${key}\``);
    }
  });

  it('names the user and project config files and the NEEDS_FIX environment switch', () => {
    expect(SKILL).toContain('~/.config/claude-omc/config.jsonc');
    expect(SKILL).toContain('.claude/omc.jsonc');
    expect(SKILL).toContain('OMC_AUTOPILOT_NEEDS_FIX_FAILS=1');
  });

  it('states the defaults that match DEFAULT_CONFIG', () => {
    expect(SKILL).toContain(`\`maxIterations\` (number, default ${DEFAULT_CONFIG.maxIterations})`);
    expect(SKILL).toContain(`\`maxQaCycles\` (number, default ${DEFAULT_CONFIG.maxQaCycles})`);
    expect(SKILL).toContain(`\`maxValidationRounds\` (number, default ${DEFAULT_CONFIG.maxValidationRounds})`);
  });

  it('keeps the legacy QA and validation caps when no key is set', () => {
    expect(SKILL).toContain('Repeat up to `maxQaCycles` cycles (default 5)');
    expect(SKILL).toContain('`maxValidationRounds` (default 3)');
  });

  it('says the keys are instructions for the model, not a hard block', () => {
    expect(SKILL).toContain('These keys are instructions for you, the model. They are not a hard block');
  });

  it('records skipped phases and ignored keys in the completion report', () => {
    expect(SKILL).toContain('Every skipped phase and every ignored key goes into the completion report');
    expect(SKILL).toContain('name the skip in the completion report');
  });
});
