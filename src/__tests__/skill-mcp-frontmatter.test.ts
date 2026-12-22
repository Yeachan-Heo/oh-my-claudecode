import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadSkillFromFile } from '../features/builtin-skills/skills.js';

describe('mcp-servers frontmatter of a skill', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-frontmatter-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function writeSkill(extraFrontmatter: string): string {
    const dir = join(root, 'fx');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'SKILL.md');
    writeFileSync(path, `---\nname: fx\ndescription: Test skill\n${extraFrontmatter}---\n\nBody of fx.\n`);
    return path;
  }

  it('turns the one-line JSON value into mcpConfig, on every entry of the skill', () => {
    const path = writeSkill(`aliases: [fx-old, fx-older]\nmcp-servers: '{"docs":{"command":"npx","args":["-y","x"]}}'\n`);
    const entries = loadSkillFromFile(path, 'fx');
    expect(entries).toHaveLength(3);
    for (const entry of entries) {
      expect(entry.mcpConfig).toEqual({ docs: { type: 'stdio', command: 'npx', args: ['-y', 'x'] } });
    }
  });

  it('keeps the skill loaded when the JSON is broken: mcpConfig is empty and a warning is logged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const path = writeSkill(`mcp-servers: '{"docs":{"command":'\n`);
    const entries = loadSkillFromFile(path, 'fx');
    expect(entries).toHaveLength(1);
    expect(entries[0].mcpConfig ?? {}).toEqual({});
    expect(warn).toHaveBeenCalled();
  });

  it('reads the sse type as an sse server, not as a streamable HTTP server', () => {
    const path = writeSkill(`mcp-servers: '{"web":{"type":"sse","url":"http://127.0.0.1:9/mcp"}}'\n`);
    const [entry] = loadSkillFromFile(path, 'fx');
    expect(entry.mcpConfig).toEqual({ web: { type: 'sse', url: 'http://127.0.0.1:9/mcp' } });
  });

  it('drops a stdio server without a command, and keeps the valid servers next to it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const path = writeSkill(`mcp-servers: '{"bad":{"args":["x"]},"good":{"command":"node"}}'\n`);
    const [entry] = loadSkillFromFile(path, 'fx');
    expect(entry.mcpConfig).toEqual({ good: { type: 'stdio', command: 'node' } });
  });

  it('leaves mcpConfig out when the skill declares no servers', () => {
    const path = writeSkill('');
    const [entry] = loadSkillFromFile(path, 'fx');
    expect(entry.mcpConfig).toBeUndefined();
  });
});
