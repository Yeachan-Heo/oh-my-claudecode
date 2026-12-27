import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { consentGrantCommand, consentListCommand, consentRevokeCommand, type ConsentIo } from '../consent.js';
import { consentSubject, consentsLogPath, consumeConsent, listConsents, projectRootOf } from '../../../lib/standing-consents.js';

const NOW = new Date('2026-12-18T10:00:00.000Z');
const LATER = new Date('2026-12-18T11:00:00.000Z');
const COMMAND = 'git push origin dev';

let tmp = '';
let project = '';
let previousConfigDir: string | undefined;
let previousClaudeCode: string | undefined;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'consent-cli-')));
  project = join(tmp, 'project');
  mkdirSync(project, { recursive: true });
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
  previousClaudeCode = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  if (previousClaudeCode === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = previousClaudeCode;
  rmSync(tmp, { recursive: true, force: true });
});

function makeIo(overrides: Partial<ConsentIo> = {}): { io: ConsentIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: ConsentIo = {
    cwd: project,
    now: NOW,
    stdinIsTTY: true,
    confirm: async () => 'yes',
    print: (line) => out.push(line),
    printError: (line) => err.push(line),
    ...overrides,
  };
  return { io, out, err };
}

describe('omc consent grant', () => {
  it('refuses without a terminal and records nothing', async () => {
    const { io, err } = makeIo({ stdinIsTTY: false });

    const code = await consentGrantCommand({ bash: COMMAND }, io);

    expect(code).toBe(2);
    expect(err.join('\n')).toContain('terminal');
    expect(existsSync(consentsLogPath())).toBe(false);
  });

  it('refuses inside a Claude Code session (CLAUDECODE set) and records nothing, with the switch on', async () => {
    const previous = process.env.CLAUDECODE;
    const previousSwitch = process.env.OMC_STANDING_CONSENTS;
    process.env.CLAUDECODE = '1';
    process.env.OMC_STANDING_CONSENTS = '1';
    try {
      const { io, err } = makeIo();

      const code = await consentGrantCommand({ bash: COMMAND }, io);

      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Claude Code');
      expect(err.join('\n')).toContain('open a terminal yourself');
      expect(existsSync(consentsLogPath())).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = previous;
      if (previousSwitch === undefined) delete process.env.OMC_STANDING_CONSENTS;
      else process.env.OMC_STANDING_CONSENTS = previousSwitch;
    }
  });

  it('records a grant inside a Claude Code session while the switch is off, as before', async () => {
    const previous = process.env.CLAUDECODE;
    const previousSwitch = process.env.OMC_STANDING_CONSENTS;
    process.env.CLAUDECODE = '1';
    delete process.env.OMC_STANDING_CONSENTS;
    try {
      const { io } = makeIo();

      const code = await consentGrantCommand({ bash: COMMAND }, io);

      expect(code).toBe(0);
      expect(existsSync(consentsLogPath())).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = previous;
      if (previousSwitch === undefined) delete process.env.OMC_STANDING_CONSENTS;
      else process.env.OMC_STANDING_CONSENTS = previousSwitch;
    }
  });

  it('binds a grant made in a subdirectory of a git repository to the repository root', async () => {
    execFileSync('git', ['init', '--quiet', project], { stdio: 'pipe' });
    const sub = join(project, 'src');
    mkdirSync(sub);
    const { io, out } = makeIo({ cwd: sub });

    const code = await consentGrantCommand({ bash: COMMAND }, io);

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('granted');
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectRootOf(project), now: NOW })).not.toBeNull();
  });

  it('records a grant after the user types yes', async () => {
    const { io, out } = makeIo();

    const code = await consentGrantCommand({ bash: COMMAND }, io);

    expect(code).toBe(0);
    const [entry] = listConsents(NOW);
    expect(entry.status).toBe('active');
    expect(entry.grant.max_uses).toBe(1);
    expect(entry.grant.granularity).toBe('project');
    expect(out.join('\n')).toContain(entry.grant.id);
  });

  it('records nothing when the user answers anything but yes', async () => {
    const { io } = makeIo({ confirm: async () => 'y' });

    const code = await consentGrantCommand({ bash: COMMAND }, io);

    expect(code).toBe(1);
    expect(existsSync(consentsLogPath())).toBe(false);
  });

  it('sets max_uses, the term and the global scope', async () => {
    const { io } = makeIo();

    const code = await consentGrantCommand({ bash: COMMAND, maxUses: '3', ttl: '2h', global: true }, io);

    expect(code).toBe(0);
    const [entry] = listConsents(NOW);
    expect(entry.grant.max_uses).toBe(3);
    expect(entry.grant.granularity).toBe('global');
    expect(entry.grant.expires_at).toBe(new Date(NOW.getTime() + 2 * 3600_000).toISOString());
  });

  it.each([
    ['no subject', {}],
    ['an empty command', { bash: '' }],
    ['a zero max-uses', { bash: COMMAND, maxUses: '0' }],
    ['a non-number max-uses', { bash: COMMAND, maxUses: 'many' }],
    ['a ttl without a unit', { bash: COMMAND, ttl: '2' }],
    ['a zero ttl', { bash: COMMAND, ttl: '0h' }],
  ])('rejects %s with exit code 2 and records nothing', async (_label, options) => {
    const { io, err } = makeIo();

    const code = await consentGrantCommand(options, io);

    expect(code).toBe(2);
    expect(err.length).toBeGreaterThan(0);
    expect(existsSync(consentsLogPath())).toBe(false);
  });
});

describe('omc consent grant for edits and WebFetch', () => {
  it('grants an edit of one path inside the project', async () => {
    const { io } = makeIo();

    expect(await consentGrantCommand({ edit: 'src/a.ts' }, io)).toBe(0);
    const [entry] = listConsents(NOW);
    expect(entry.grant.kind).toBe('edit');
    expect(consentSubject(entry.grant)).toBe(join(project, 'src', 'a.ts'));
  });

  it('grants a WebFetch host, lower-cased', async () => {
    const { io } = makeIo();

    expect(await consentGrantCommand({ webfetch: 'Example.com' }, io)).toBe(0);
    const [entry] = listConsents(NOW);
    expect(entry.grant.kind).toBe('webfetch');
    expect(consentSubject(entry.grant)).toBe('example.com');
  });

  it.each([
    ['two subjects', { bash: COMMAND, edit: 'a.ts' }],
    ['a host with a path', { webfetch: 'example.com/docs' }],
    ['an empty host', { webfetch: '' }],
  ])('rejects %s with exit code 2', async (_label, options) => {
    const { io } = makeIo();

    expect(await consentGrantCommand(options, io)).toBe(2);
    expect(existsSync(consentsLogPath())).toBe(false);
  });
});

describe('omc consent list and revoke', () => {
  it('lists the grants with their status', async () => {
    await consentGrantCommand({ bash: COMMAND }, makeIo().io);
    const { io, out } = makeIo();

    expect(await consentListCommand(io)).toBe(0);
    expect(out.join('\n')).toContain(COMMAND);
    expect(out.join('\n')).toContain('active');
  });

  it('says so when there are no consents', async () => {
    const { io, out } = makeIo();

    expect(await consentListCommand(io)).toBe(0);
    expect(out.join('\n')).toContain('no standing consents');
  });

  it('revokes a grant by id and fails for an unknown id', async () => {
    const { io } = makeIo();
    await consentGrantCommand({ bash: COMMAND }, io);
    const [entry] = listConsents(NOW);

    // A revoke at the grant's own timestamp is a conflict by design, so the revoke comes later.
    expect(await consentRevokeCommand(entry.grant.id, makeIo({ now: LATER }).io)).toBe(0);
    expect(listConsents(LATER)[0].status).toBe('revoked');
    expect(await consentRevokeCommand('00000000-0000-0000-0000-000000000000', io)).toBe(1);
  });
});
