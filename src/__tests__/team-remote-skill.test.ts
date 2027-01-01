import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const skill = readFileSync(new URL('../../skills/team/SKILL.md', import.meta.url), 'utf8');
const reference = readFileSync(new URL('../../skills/team/reference.md', import.meta.url), 'utf8');

/** The first line of `text` that starts with `prefix`, or an empty string. */
function lineStartingWith(text: string, prefix: string): string {
  return text.split('\n').find((candidate) => candidate.startsWith(prefix)) ?? '';
}

describe('team skill: @host remote workers', () => {
  const parameter = lineStartingWith(skill, '- **@host[:/abs/repo]**');

  it('advertises @host in argument-hint', () => {
    expect(lineStartingWith(skill, 'argument-hint:')).toContain('[N:agent-type[@host]]');
  });

  it('says when to use @host and where the host comes from', () => {
    expect(parameter).toContain('Use it only when the user names that machine');
    expect(parameter).toContain('user ssh registry (`omc ssh add`)');
  });

  it('sends @host workers through omc team and never spawns them natively', () => {
    expect(parameter).toContain('Such workers are never native');
    expect(parameter).toContain('pass the spec to `omc team`');
    expect(skill).toContain('- Pass an `@host` spec to `omc team` unchanged; if omc refuses the host, report it and start no local replacement.');
  });

  it('points to the remote setup section of docs/TOOLS.md', () => {
    expect(parameter).toContain('docs/TOOLS.md, section Remote team workers');
  });

  it('shows a mixed local and remote spec in the examples', () => {
    expect(skill).toContain('/team 1:claude,1:codex@build "fix the login tests"');
  });

  it('keeps the @host syntax in reference.md next to the CLI worker syntax', () => {
    const line = lineStartingWith(reference, '- `@host` after an agent');
    expect(line).toContain('`2:codex@build`');
    expect(line).toContain('`2:codex@build:/srv/app`');
    expect(line).toContain('user ssh registry');
    expect(line).toContain('`docs/TOOLS.md`, section `Remote team workers`');
  });

  it('points the shutdown request in Phase 7 at Shutdown Protocol, Step 2, which still holds it', () => {
    expect(skill).toContain('the `shutdown_request` from Shutdown Protocol, Step 2');
    expect(skill).toContain('**Step 2: Request shutdown from each teammate**');
    expect(skill).toContain('"type": "shutdown_request"');
  });
});

describe('team skill: rules that must stay', () => {
  it.each([
    '**IMPORTANT:** Spawn all teammates in parallel',
    '**Pre-assign owners from the lead**',
    '## Agent Preamble',
    '### Resume Check (Before Initialization)',
    '### Verify/Fix Loop and Stop Conditions',
    'Continue `team-exec -> team-verify -> team-fix` until:',
    'run `omc team wait <team-name>` with Bash `run_in_background: true`, then end your turn.',
    '## State Cleanup',
  ])('keeps %j', (rule) => {
    expect(skill).toContain(rule);
  });
});
