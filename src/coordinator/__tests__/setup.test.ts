import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runSetup } from '../setup.js';

// `omc session-coordinator setup` and its --check: they print the registration line for a client and, for Codex, write the
// table into config.toml between the coordinator's own markers. The Claude registry (~/.claude.json) is never touched.
const FAKE_OLD = `#!/usr/bin/env node
if (process.argv[2] === '--version') { process.stdout.write('2.1.300 (Claude Code)\\n'); }
else if (process.argv[2] === 'agents') { process.stdout.write('[]'); }
else { process.exit(2); }
`;
const FAKE_NO_AGENTS = `#!/usr/bin/env node
if (process.argv[2] === '--version') { process.stdout.write('2.1.300 (Claude Code)\\n'); }
else { process.exit(2); }
`;

let root: string;
let codexHome: string;
let starterOk: string;
let starterBad: string;
let fakeBundle: string;
const saved: Record<string, string | undefined> = {};

// The registration names the bundle, so setup refuses a bundle path that does not exist: tests pass a file that does.
const setup = (options: Parameters<typeof runSetup>[0], bundle?: string) => runSetup(options, process.env, bundle ?? fakeBundle);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-setup-'));
  codexHome = join(root, 'codex');
  mkdirSync(codexHome, { recursive: true });
  fakeBundle = join(root, 'session-coordinator-mcp.cjs');
  writeFileSync(fakeBundle, '// bundle\n');
  starterOk = join(root, 'claude-ok');
  starterBad = join(root, 'claude-bad');
  writeFileSync(starterOk, FAKE_OLD);
  writeFileSync(starterBad, FAKE_NO_AGENTS);
  chmodSync(starterOk, 0o755);
  chmodSync(starterBad, 0o755);
  for (const [key, value] of Object.entries({ OMC_HOME: join(root, 'omc-home'), CODEX_HOME: codexHome, OMC_JEV_SESSION_STARTER: starterOk })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

beforeEach(() => {
  writeFileSync(join(codexHome, 'config.toml'), '[model]\nname = "x"\n');
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('session-coordinator setup', () => {
  it('for claude it prints the registration line with the bundle path and exits 0', async () => {
    const result = await setup({ client: 'claude' });
    expect(result.exitCode).toBe(0);
    expect(result.lines.some((line) => line.startsWith('claude mcp add --scope user omc_coordinator -- '))).toBe(true);
  });

  it('a registration whose bundle is not on disk exits 1, prints no registration and writes no config', async () => {
    const missing = join(root, 'missing', 'session-coordinator-mcp.cjs');
    const claude = await setup({ client: 'claude' }, missing);
    expect(claude.exitCode).toBe(1);
    expect(claude.lines.join('\n')).toContain('bundle_missing: bridge/session-coordinator-mcp.cjs is missing');
    expect(claude.lines.join('\n')).toContain('npm run build');
    expect(claude.lines.some((line) => line.startsWith('claude mcp add'))).toBe(false);
    const printed = await setup({ client: 'codex' }, missing);
    expect(printed.exitCode).toBe(1);
    expect(printed.lines.join('\n')).not.toContain('[mcp_servers.omc_coordinator]');
    const codex = await setup({ client: 'codex', write: true }, missing);
    expect(codex.exitCode).toBe(1);
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe('[model]\nname = "x"\n');
  });

  it('for codex without --write it prints the table and leaves config.toml unchanged', async () => {
    const result = await setup({ client: 'codex' });
    expect(result.exitCode).toBe(0);
    expect(result.lines.join('\n')).toContain('[mcp_servers.omc_coordinator]');
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe('[model]\nname = "x"\n');
  });

  it('codex --write adds one table between the coordinator markers; a second --write replaces it and keeps one table', async () => {
    await setup({ client: 'codex', write: true });
    await setup({ client: 'codex', write: true });
    const text = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    expect(text.split('[mcp_servers.omc_coordinator]').length - 1).toBe(1);
    expect(text).toContain('# BEGIN OMC SESSION COORDINATOR');
    expect(text).toContain('# END OMC SESSION COORDINATOR');
    expect(text.startsWith('[model]')).toBe(true);
  });

  it('--check with a claude that has no agents subcommand exits 1 and names the missing capability', async () => {
    process.env.OMC_JEV_SESSION_STARTER = starterBad;
    try {
      const result = await setup({ client: 'claude', check: true });
      expect(result.exitCode).toBe(1);
      expect(result.lines.join('\n')).toContain('agents --json');
    } finally {
      process.env.OMC_JEV_SESSION_STARTER = starterOk;
    }
  });

  it('--check with a working claude reports the host version and exits 0', async () => {
    const result = await setup({ client: 'claude', check: true });
    expect(result.exitCode).toBe(0);
    expect(result.lines.join('\n')).toContain('2.1.300');
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe('[model]\nname = "x"\n');
  });
});
