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

  it('says most keys are instructions for you, the model, and names the one the Stop hook enforces', () => {
    expect(SKILL).toContain('Most keys below are instructions for you, the model. They are not a hard block');
    expect(SKILL).toContain('The exception is `maxIterations`, which the plugin\'s Stop hook enforces');
  });

  it('says what the Stop hook counts for maxIterations and where the count shows', () => {
    expect(SKILL).toContain('A resumption is each time the hook blocks a Stop');
    expect(SKILL).toContain('`reinforcement_count` in the autopilot state file');
    expect(SKILL).toContain('that message also carries `Iteration k of N`');
    expect(SKILL).toContain('After N resumptions the hook stops blocking for autopilot');
    expect(SKILL).toContain('get their usual say, and if none blocks, the Stop is released');
    expect(SKILL).toContain('You do not count iterations; the hook does.');
    expect(SKILL).not.toContain('Count iterations yourself');
    expect(SKILL).toContain('A value of 20 or more leaves the built-in cap of 20 in place');
    expect(SKILL).toContain('`--workflow` runs do not use this key');
    expect(SKILL).toContain('A Stop that arrives with `stop_hook_active` true is a re-entry of a continuation');
    expect(SKILL).toContain('names itself as the last one before the cap');
    expect(SKILL).toContain('Raising the key works while the autopilot state is current');
    expect(SKILL).toContain('older than 2 hours, and `/autopilot` then starts a new run (see Resume)');
    expect(SKILL).toContain('A value the hook does not take (0, a negative number, a fraction, a string) sets nothing');
    expect(SKILL).toContain('a bad project value gives the user file its say');
    expect(SKILL).toContain('`/oh-my-claudecode:cancel` ends the resumptions');
  });

  it('says what resumes, and how a new run takes up the saved files', () => {
    const resume = SKILL.slice(SKILL.indexOf('## Resume'), SKILL.indexOf('## Best Practices for Input'));
    expect(resume).toContain('resumes when the same workflow name is given again in the same session');
    expect(resume).toContain('Any other run does not resume');
    expect(resume).toContain('the plan (`planOutput`, or `.omc/plans/ralplan-*.md` of a consensus run)');
    expect(resume).toContain('check that they belong to it and are complete');
    expect(resume).toContain('continue with the first phase whose output is missing or fails that check; leave out the phases that the Config keys turn off');
    expect(resume).toContain('goes through the Critic again');
    expect(SKILL.match(/plan exists and passes the check in Resume/g)).toHaveLength(2);
    expect(resume).toContain('ask the user to confirm the spec or the plan before you go past that pause');
    expect(resume).toContain('write `phase` and `current_phase`');
    expect(resume).toContain('both again at each later phase change');
    expect(resume).toContain('`/autopilot --workflow <name> <the same task text>`');
  });

  it('says who counts verification.maxIterations and what a pass is', () => {
    expect(SKILL).not.toContain('count its passes yourself');
    expect(SKILL).toContain('No plugin hook counts it; you do.');
    expect(SKILL).toContain('A pass is one re-run of the verification reviewers after a fix');
  });

  it('keeps maxIterations out of the Advanced example, which would turn the limit on', () => {
    expect(SKILL).not.toContain('"maxIterations": 10');
    expect(SKILL).toContain('`maxIterations` is not in this example');
  });

  it('never reads NEEDS_FIX as an approval and always spends a re-validation round on it', () => {
    expect(SKILL).toContain('`NEEDS_FIX` is never an approval: it uses a re-validation round, as a rejection does');
    expect(SKILL).not.toContain('does not use a re-validation round');
    expect(SKILL).not.toContain('Unset, `NEEDS_FIX` does not count');
  });

  it('records skipped phases and ignored keys in the completion report', () => {
    expect(SKILL).toContain('every skipped phase, pause and ignored key goes into the completion report');
    expect(SKILL).toContain('name the skip in the completion report');
  });

  it('finds the user config under XDG_CONFIG_HOME before the home default in Phase 0', () => {
    expect(SKILL).toContain('`$XDG_CONFIG_HOME/claude-omc/config.jsonc`, or `~/.config/claude-omc/config.jsonc` when `XDG_CONFIG_HOME` is unset');
  });

  it('says --workflow keys neither add nor remove stages', () => {
    expect(SKILL).toContain('these keys do not add or remove stages;');
  });
});
