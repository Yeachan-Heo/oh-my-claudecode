// Repro for the export branch of the profile command (src/cli/commands/profile.ts, redactSettings).
// The export promises to drop credentials; these env values are credentials that the current
// SECRET_KEY_PATTERN and hasCredentials do not match.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { profileCommand } from '../../cli/commands/profile.js';

describe('[D03245] omc profile export drops webhook, DSN, PAT and cookie env values', () => {
  let work: string;
  let savedRoot: string | undefined;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 's5964-n2-profile-'));
    savedRoot = process.env.OMC_PROFILES_DIR;
    process.env.OMC_PROFILES_DIR = join(work, 'profiles');
  });

  afterEach(() => {
    if (savedRoot === undefined) delete process.env.OMC_PROFILES_DIR;
    else process.env.OMC_PROFILES_DIR = savedRoot;
    rmSync(work, { recursive: true, force: true });
  });

  it.each([
    ['SLACK_WEBHOOK_URL', 'https://hooks.example/services/T000/B000/SECRET-WEBHOOK-VALUE'],
    ['SENTRY_DSN', 'https://pub-key@o1.ingest.example/1'],
    ['GITHUB_PAT', 'ghp_SECRET-PAT-VALUE'],
    ['SESSION_COOKIE', 'COOKIE-SECRET-VALUE'],
  ])('[D03245] removes %s with its value from the exported settings.json', async (key, value) => {
    const profile = join(work, 'profiles', 'alpha');
    mkdirSync(profile, { recursive: true });
    writeFileSync(
      join(profile, 'settings.json'),
      JSON.stringify({ env: { [key]: value, MAX_OUTPUT_TOKENS: '4000' } }),
    );
    const archive = join(work, 'alpha.tgz');

    await profileCommand({ runSetup: () => 0 }).parseAsync(['export', 'alpha', archive], { from: 'user' });

    const unpacked = join(work, 'unpacked');
    mkdirSync(unpacked);
    execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
    const settings = readFileSync(join(unpacked, 'alpha', 'settings.json'), 'utf8');
    expect(settings).not.toContain(value);
    expect(settings).not.toContain(key);
    // Control: a non-secret env value survives the export.
    expect(settings).toContain('MAX_OUTPUT_TOKENS');
  });
});

describe('[D03245] omc profile export drops secrets from hook commands', () => {
  let work: string;
  let savedRoot: string | undefined;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 's5964-n2-profile-hooks-'));
    savedRoot = process.env.OMC_PROFILES_DIR;
    process.env.OMC_PROFILES_DIR = join(work, 'profiles');
  });

  afterEach(() => {
    if (savedRoot === undefined) delete process.env.OMC_PROFILES_DIR;
    else process.env.OMC_PROFILES_DIR = savedRoot;
    rmSync(work, { recursive: true, force: true });
  });

  it.each([
    [
      'bearer token in a curl header',
      'curl -sS -H "Authorization: Bearer HOOK-SECRET-BEARER-VALUE" https://hooks.example/notify',
      'HOOK-SECRET-BEARER-VALUE',
    ],
    [
      'webhook URL assigned inline',
      'SLACK_WEBHOOK_URL=https://hooks.example/services/HOOK-SECRET-WEBHOOK-VALUE ./notify.sh',
      'HOOK-SECRET-WEBHOOK-VALUE',
    ],
  ])('[D03245] removes the secret of a hook command (%s) from the exported settings.json', async (_label, command, secret) => {
    const profile = join(work, 'profiles', 'alpha');
    mkdirSync(profile, { recursive: true });
    writeFileSync(
      join(profile, 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }),
    );
    const archive = join(work, 'alpha.tgz');

    await profileCommand({ runSetup: () => 0 }).parseAsync(['export', 'alpha', archive], { from: 'user' });

    const unpacked = join(work, 'unpacked');
    mkdirSync(unpacked);
    execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
    const settings = readFileSync(join(unpacked, 'alpha', 'settings.json'), 'utf8');
    expect(settings).not.toContain(secret);
  });
});
