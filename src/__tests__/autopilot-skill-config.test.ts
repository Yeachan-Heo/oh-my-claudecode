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

  it('names the user and project config files', () => {
    expect(SKILL).toContain('~/.config/claude-omc/config.jsonc');
    expect(SKILL).toContain('.claude/omc.jsonc');
  });

  it('does not advertise the NEEDS_FIX environment switch', () => {
    expect(SKILL).not.toContain('OMC_AUTOPILOT_NEEDS_FIX_FAILS');
  });

  it('states the defaults that match DEFAULT_CONFIG for the capped keys', () => {
    expect(SKILL).toContain(`\`maxQaCycles\` (number, default ${DEFAULT_CONFIG.maxQaCycles})`);
    expect(SKILL).toContain(`\`maxValidationRounds\` (number, default ${DEFAULT_CONFIG.maxValidationRounds})`);
  });

  it('gives maxIterations and verification.maxIterations no default cap', () => {
    expect(SKILL).not.toContain('`maxIterations` (number, default');
    expect(SKILL).not.toContain('default `maxIterations` 100');
    expect(SKILL).toContain('no default, so with the key unset there is no cap');
    expect(SKILL).toContain('With the key unset, set no cap.');
  });

  it('keeps the legacy QA and validation caps when no key is set', () => {
    expect(SKILL).toContain('Repeat up to `maxQaCycles` cycles (default 5)');
    expect(SKILL).toContain('`maxValidationRounds` (default 3)');
  });

  it('says the keys are instructions for the model, not a hard block', () => {
    expect(SKILL).toContain('These keys are instructions for you, the model. They are not a hard block');
  });

  it('does not promise a hard iteration cap the plugin does not enforce', () => {
    expect(SKILL).not.toContain('the state file enforces');
    expect(SKILL).not.toContain('caps the Ralph loop');
    expect(SKILL).toContain('Count iterations yourself');
    expect(SKILL).toContain('count its passes yourself');
  });

  it('never reads NEEDS_FIX as an approval and always spends a re-validation round on it', () => {
    expect(SKILL).toContain('`NEEDS_FIX` is never an approval: it uses a re-validation round, as a rejection does');
    expect(SKILL).not.toContain('does not use a re-validation round');
    expect(SKILL).not.toContain('Unset, `NEEDS_FIX` does not count');
  });

  it('records skipped phases and ignored keys in the completion report', () => {
    expect(SKILL).toContain('Every skipped phase and every ignored key goes into the completion report');
    expect(SKILL).toContain('name the skip in the completion report');
  });
});
