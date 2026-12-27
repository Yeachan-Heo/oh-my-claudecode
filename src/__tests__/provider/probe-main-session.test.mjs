/* global process */
// Owner probe of a translated main session (scripts/provider/probe-main-session-tools.cjs). It runs in a sandbox of its own: the
// owner's state directory is never touched, a profile without a translated wire format is refused with exit 2, and a profile
// it cannot load is refused with exit 2 and no stack trace. Nothing here reaches a provider; the session is a fake claude.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { makeTmp, fakeClaude, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const probe = require('../../../scripts/provider/probe-main-session-tools.cjs');

const TRANSLATED = {
  opus: { id: 'acme-large', wireApi: 'chat-completions' },
  sonnet: { id: 'acme-large', wireApi: 'chat-completions' },
  haiku: { id: 'acme-small', wireApi: 'chat-completions' },
  default: 'sonnet',
};

describe.skipIf(process.platform === 'win32')('owner probe of the translated main session', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('probe-main-session-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // The probe's environment: the profiles file and the profile name, and the fake claude that stands for the Claude Code install.
  const probeEnv = (dir, { file, claude = fakeClaude(dir) } = {}) => ({
    PATH: process.env.PATH,
    OMC_PROVIDER_PROFILES_FILE: file,
    OMC_PROVIDER_PROFILE: 'acme',
    OMC_PROVIDER_CLAUDE_BIN: claude,
  });

  it('a profile without a translated wire format is refused with exit 2 before any proxy starts', () => {
    const dir = join(tmp.dir, 'plain');
    mkdirSync(dir, { recursive: true });
    const { env } = writeProfile(dir);
    expect(probe.main(probeEnv(dir, { file: env.OMC_PROVIDER_PROFILES_FILE }))).toBe(2);
    expect(existsSync(join(dir, 'state')) ? readdirSync(join(dir, 'state')) : []).toEqual([]);
  });

  it('a profile the loader refuses is refused with exit 2 and the probe does not throw', () => {
    const dir = join(tmp.dir, 'broken');
    mkdirSync(dir, { recursive: true });
    const { env } = writeProfile(dir, { baseUrl: 'ftp://127.0.0.1:9/', models: TRANSLATED });
    let code;
    expect(() => { code = probe.main(probeEnv(dir, { file: env.OMC_PROVIDER_PROFILES_FILE })); }).not.toThrow();
    expect(code).toBe(2);
  });

  it('an explicit stateDir of the owner is not used: the sandbox proxy writes its state elsewhere and the owner directory stays empty', () => {
    const dir = join(tmp.dir, 'owner');
    const owner = join(dir, 'owner-state');
    mkdirSync(owner, { recursive: true });
    const { env } = writeProfile(dir, { baseUrl: 'http://127.0.0.1:9', stateDir: owner, models: TRANSLATED });
    probe.main(probeEnv(dir, { file: env.OMC_PROVIDER_PROFILES_FILE }));
    expect(readdirSync(owner)).toEqual([]);
  });
});
