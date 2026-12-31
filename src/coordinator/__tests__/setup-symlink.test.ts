import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CODEX_BEGIN, runSetup } from '../setup.js';

// `setup --write` replaces the coordinator block in config.toml. When config.toml is a link, for example into a dotfiles
// repository, the write must land in the file the link names, and the link must stay.
describe.skipIf(process.platform === 'win32')('session-coordinator setup --write through a symlinked config.toml', () => {
  let root: string;
  let fakeBundle: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'coordinator-setup-link-'));
    fakeBundle = join(root, 'session-coordinator-mcp.cjs');
    writeFileSync(fakeBundle, '// bundle\n');
    saved.OMC_HOME = process.env.OMC_HOME;
    saved.CODEX_HOME = process.env.CODEX_HOME;
    process.env.OMC_HOME = join(root, 'omc-home');
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('writes the table into the file the link names and keeps the link', async () => {
    const dotfiles = join(root, 'dotfiles', 'config.toml');
    mkdirSync(join(root, 'dotfiles'), { recursive: true });
    writeFileSync(dotfiles, '[model]\nname = "x"\n');
    const codexHome = join(root, 'codex-link');
    mkdirSync(codexHome, { recursive: true });
    const link = join(codexHome, 'config.toml');
    symlinkSync(dotfiles, link);
    process.env.CODEX_HOME = codexHome;

    const result = await runSetup({ client: 'codex', write: true }, process.env, fakeBundle);

    expect(result.exitCode).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(dotfiles);
    const text = readFileSync(dotfiles, 'utf8');
    expect(text.startsWith('[model]')).toBe(true);
    expect(text).toContain(CODEX_BEGIN);
    expect(text).toContain('[mcp_servers.omc_coordinator]');
  });

  it('creates the file a dangling link names, in its directory, and keeps the link', async () => {
    const target = join(root, 'dotfiles-missing', 'config.toml');
    const codexHome = join(root, 'codex-dangling');
    mkdirSync(codexHome, { recursive: true });
    const link = join(codexHome, 'config.toml');
    symlinkSync(target, link);
    process.env.CODEX_HOME = codexHome;

    const result = await runSetup({ client: 'codex', write: true }, process.env, fakeBundle);

    expect(result.exitCode).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    expect(readFileSync(target, 'utf8')).toContain('[mcp_servers.omc_coordinator]');
  });
});
