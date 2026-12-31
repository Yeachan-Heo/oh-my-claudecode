import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_FILE = join(REPO_ROOT, 'skills', 'team', 'SKILL.md');
const TEAM_SERVER_FILE = join(REPO_ROOT, 'src', 'mcp', 'team-server.ts');

const CLI_WORKERS_HEADING = '#### CLI workers (`omc team`)';
const WAIT_SENTENCE = 'run `omc team wait <team-name>` with Bash `run_in_background: true`, then end your turn.';

/** The text under the CLI workers heading, up to the next heading of level four or higher. */
function cliWorkersSection(text: string): string | null {
  const start = text.indexOf(CLI_WORKERS_HEADING);
  if (start === -1) return null;
  const body = text.slice(start + CLI_WORKERS_HEADING.length);
  const next = body.search(/^#{1,4} /m);
  return next === -1 ? body : body.slice(0, next);
}

describe('team skill: waiting for CLI workers', () => {
  it('has a CLI workers section that starts a background wait and ends the turn', () => {
    const section = cliWorkersSection(readFileSync(SKILL_FILE, 'utf8'));

    expect(section).not.toBeNull();
    expect(section).toContain(WAIT_SENTENCE);
  });

  it('describes omc_run_team_wait as a wait with omc team wait', () => {
    const source = readFileSync(TEAM_SERVER_FILE, 'utf8');
    const description = /name: 'omc_run_team_wait',\s*description: '([^']*)'/.exec(source)?.[1];

    expect(description).toBeDefined();
    expect(description).toContain('omc team wait');
  });
});
