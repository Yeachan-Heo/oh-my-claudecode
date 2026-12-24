import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { loadA2aRegistry, projectAgentsFile, resolveSecret, userAgentsFile } from '../registry.js';

let root: string;
let cwd: string;
let userDir: string;

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), 'utf8');
}

function load() {
  return loadA2aRegistry({ cwd, userConfigDir: userDir });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'a2a-registry-'));
  cwd = join(root, 'project');
  userDir = join(root, 'user');
  mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('a2a registry files', () => {
  it('reads the project file under the OMC root and the user file under the config dir', () => {
    expect(projectAgentsFile(cwd)).toBe(join(cwd, '.omc', 'a2a-agents.json'));
    expect(userAgentsFile(userDir)).toBe(join(userDir, 'a2a-agents.json'));
  });

  it('reads the project file at the worktree root when the run starts in a subdirectory', () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(cwd, 'src'), { recursive: true });
    expect(projectAgentsFile(join(cwd, 'src'))).toBe(join(realpathSync(root), '.omc', 'a2a-agents.json'));
  });

  it('keeps the project file in the worktree when OMC_STATE_DIR moves the state dir, from a subdirectory', () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(cwd, 'src'), { recursive: true });
    const saved = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(root, 'central-state');
    try {
      expect(projectAgentsFile(join(cwd, 'src'))).toBe(join(realpathSync(root), '.omc', 'a2a-agents.json'));
    } finally {
      if (saved === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = saved;
    }
  });

  it('loads entries from both files and tags each with its source', () => {
    writeJson(projectAgentsFile(cwd), [{ name: 'proj-agent', agent_card_url: 'https://a.example/card.json' }]);
    writeJson(userAgentsFile(userDir), [{ name: 'user-agent', agent_card_url: 'https://b.example/card.json' }]);
    const registry = load();
    expect(registry.diagnostics).toEqual([]);
    expect(registry.agents.map((a) => [a.name, a.source])).toEqual([
      ['proj-agent', 'project'],
      ['user-agent', 'user'],
    ]);
  });

  it('reports an invalid JSON file as a diagnostic and loads no entries from it', () => {
    mkdirSync(join(cwd, '.omc'), { recursive: true });
    writeFileSync(projectAgentsFile(cwd), '{ not json', 'utf8');
    writeJson(userAgentsFile(userDir), [{ name: 'keep', agent_card_url: 'https://a.example/c.json' }]);
    const registry = load();
    expect(registry.agents.map((a) => a.name)).toEqual(['keep']);
    expect(registry.diagnostics.join('\n')).toContain('a2a-agents.json');
  });

  it('rejects a name outside the slug alphabet', () => {
    writeJson(userAgentsFile(userDir), [{ name: 'Ping Agent', agent_card_url: 'https://a.example/c.json' }]);
    const registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics.join('\n')).toContain('Ping Agent');
  });

  it('rejects an entry with auth whose agent_card_url is plain http off loopback, and keeps the loopback one', () => {
    writeJson(userAgentsFile(userDir), [
      { name: 'remote', agent_card_url: 'http://example.com/c.json', auth: { type: 'apiKey', key: 'k' } },
      { name: 'local', agent_card_url: 'http://127.0.0.1:8080/c.json', auth: { type: 'apiKey', key: 'k' } },
      { name: 'open', agent_card_url: 'http://example.com/c.json' },
    ]);
    const registry = load();
    expect(registry.agents.map((a) => a.name)).toEqual(['local', 'open']);
    expect(registry.diagnostics.join('\n')).toContain('an entry with auth needs an agent_card_url on https or loopback');
  });

  it('drops both copies of a name defined in both files and says so', () => {
    writeJson(projectAgentsFile(cwd), [{ name: 'ping', agent_card_url: 'https://a.example/c.json' }]);
    writeJson(userAgentsFile(userDir), [{ name: 'ping', agent_card_url: 'https://b.example/c.json' }]);
    const registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics.join('\n')).toContain('defined in both');
  });

  it('says so when the user file defines one name twice, and drops both copies', () => {
    writeJson(userAgentsFile(userDir), [
      { name: 'ping', agent_card_url: 'https://a.example/c.json' },
      { name: 'ping', agent_card_url: 'https://b.example/c.json' },
      { name: 'keep', agent_card_url: 'https://c.example/c.json' },
    ]);
    const registry = load();
    expect(registry.agents.map((a) => a.name)).toEqual(['keep']);
    expect(registry.diagnostics.join('\n')).toContain(`defined 2 times in ${userAgentsFile(userDir)}`);
  });

  it('rejects an oauth auth block in the project file, whatever the auth type', () => {
    writeJson(projectAgentsFile(cwd), [
      { name: 'ci', agent_card_url: 'https://a.example/c.json', auth: { type: 'oauth', client_id: 'omc' } },
    ]);
    const registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics.join('\n')).toContain('an auth block is not allowed in the project file');
  });

  it('requires exactly one of agent_card_url and agent_card_json', () => {
    writeJson(userAgentsFile(userDir), [
      { name: 'neither' },
      { name: 'both', agent_card_url: 'https://a.example/c.json', agent_card_json: { name: 'x' } },
    ]);
    const registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics).toHaveLength(2);
  });
});

describe('a2a registry secret values', () => {
  it('rejects a !command value in the project file and keeps the same entry from the user file', () => {
    const entry = {
      name: 'ping',
      agent_card_url: 'https://a.example/c.json',
      auth: { type: 'http', scheme: 'Bearer', token: '!echo x' },
    };
    writeJson(projectAgentsFile(cwd), [entry]);
    let registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics.join('\n')).toMatch(/project file.*!command|!command.*project file/);

    rmSync(projectAgentsFile(cwd));
    writeJson(userAgentsFile(userDir), [entry]);
    registry = load();
    expect(registry.diagnostics).toEqual([]);
    expect(registry.agents.map((a) => a.name)).toEqual(['ping']);
  });

  it('does not read $VAR from the environment for the project source, even when the variable is set', async () => {
    await expect(resolveSecret('$A2A_TOK', 'project', { A2A_TOK: 'abc' })).rejects.toThrow('project file');
  });

  it('resolves $VAR from the environment for the user source', async () => {
    expect(await resolveSecret('$A2A_TOK', 'user', { A2A_TOK: 'abc' })).toBe('abc');
  });

  it('rejects an auth block in the project file and keeps the same entry from the user file', () => {
    const entry = {
      name: 'ping',
      agent_card_url: 'https://a.example/c.json',
      auth: { type: 'apiKey', key: '$AWS_SECRET_ACCESS_KEY' },
    };
    writeJson(projectAgentsFile(cwd), [entry]);
    let registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics.join('\n')).toMatch(/project file.*auth|auth.*project file/);

    rmSync(projectAgentsFile(cwd));
    writeJson(userAgentsFile(userDir), [entry]);
    registry = load();
    expect(registry.diagnostics).toEqual([]);
    expect(registry.agents.map((a) => a.name)).toEqual(['ping']);
  });

  it('rejects a google-credentials auth block in the project file', () => {
    writeJson(projectAgentsFile(cwd), [
      { name: 'cloud', agent_card_url: 'https://svc-1.run.app/card.json', auth: { type: 'google-credentials' } },
    ]);
    const registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics.join('\n')).toMatch(/project file.*auth|auth.*project file/);
  });

  it('fails when a referenced $VAR is not set, and names the variable', async () => {
    await expect(resolveSecret('$A2A_MISSING', 'user', {})).rejects.toThrow('A2A_MISSING');
  });

  it('turns $$ and !! into literal prefixes', async () => {
    expect(await resolveSecret('$$FOO', 'project', {})).toBe('$FOO');
    expect(await resolveSecret('!!bang', 'user', {})).toBe('!bang');
  });

  it('refuses a !command in the project file at resolveSecret, the second barrier', async () => {
    await expect(resolveSecret('!echo x', 'project', {})).rejects.toThrow('project file');
  });

  it('does not put the text or output of a failed !command into its error', async () => {
    const error = await resolveSecret('!exit 3 # sk-tajne', 'user', {}).then(
      () => undefined,
      (caught: Error) => caught,
    );
    expect(error?.message).toContain('exit 3');
    expect(error?.message).not.toContain('sk-tajne');
  });

  it('keeps a plain literal as it is', async () => {
    expect(await resolveSecret('sk-abc123', 'project', {})).toBe('sk-abc123');
  });

  it('runs a !command in the user file and uses its trimmed output', async () => {
    expect(await resolveSecret('!echo  tok  ', 'user', {})).toBe('tok');
  });

  it('accepts an oauth entry with the client id and optional endpoints', () => {
    writeJson(userAgentsFile(userDir), [
      {
        name: 'oauth-agent',
        agent_card_url: 'https://a.example/card.json',
        auth: { type: 'oauth', client_id: 'omc', scopes: ['tasks'] },
      },
    ]);
    const registry = load();
    expect(registry.diagnostics).toEqual([]);
    expect(registry.agents[0].auth).toEqual({ type: 'oauth', client_id: 'omc', scopes: ['tasks'] });
  });

  it('rejects a !command client_secret in the project file, as it rejects every !command there', () => {
    writeJson(projectAgentsFile(cwd), [
      {
        name: 'oauth-agent',
        agent_card_url: 'https://a.example/card.json',
        auth: { type: 'oauth', client_id: 'omc', client_secret: '!echo x' },
      },
    ]);
    const registry = load();
    expect(registry.agents).toEqual([]);
    expect(registry.diagnostics.join('\n')).toContain('client_secret');
  });
});
