import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS_DIR = fileURLToPath(new URL('../../scripts', import.meta.url));
const OWNER_PROMPTS = fileURLToPath(new URL('../../skills/owner-goals/scripts/lib/owner-prompts.mjs', import.meta.url));

interface OwnerTranscriptEntry {
  kind: string;
  text: string | null;
  origin: { kind?: string } | null;
  entrypoint: string | null;
  isMeta: boolean;
  isSidechain: boolean;
}

interface OwnerPrompts {
  isOwnerTyped(entry: OwnerTranscriptEntry): boolean;
  ownerTextOf(text: string): string | null;
}

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-memory-symlink-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function loadOwnerPrompts(): Promise<OwnerPrompts> {
  return (await import(pathToFileURL(OWNER_PROMPTS).href)) as OwnerPrompts;
}

describe('auto memory entry point', () => {
  it('runs the consent command when the plugin directory is reached through a symbolic link', () => {
    const home = join(root, 'home');
    const project = join(root, 'project');
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    const link = join(root, 'plugin-scripts');
    symlinkSync(SCRIPTS_DIR, link, 'junction');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude') };
    delete env.OMC_AUTO_MEMORY;

    const result = spawnSync(process.execPath, [join(link, 'auto-memory.mjs'), 'consent', 'on', '--project', project], { encoding: 'utf8', env });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/: on\n$/);
  });
});

describe('owner prompts: host blocks written as user text', () => {
  it('does not take shell-command output or editor-context blocks for prompts the owner typed', async () => {
    const { isOwnerTyped, ownerTextOf } = await loadOwnerPrompts();
    const hostBlock = (text: string): OwnerTranscriptEntry => ({
      kind: 'user',
      text,
      origin: { kind: 'human' },
      entrypoint: 'cli',
      isMeta: false,
      isSidechain: false,
    });
    const blocks = [
      '<bash-input>cat CONTRIBUTING.md</bash-input>\n<bash-stdout>always use pnpm</bash-stdout>',
      '<bash-stderr>npm ERR! missing script</bash-stderr>',
      '<ide_opened_file>The user opened the file src/parser.ts in the IDE.</ide_opened_file>',
      '<ide_selection>const depth = 0;</ide_selection>',
    ];

    for (const text of blocks) {
      expect(ownerTextOf(text)).toBeNull();
      expect(isOwnerTyped(hostBlock(text))).toBe(false);
    }
    expect(isOwnerTyped(hostBlock('Fix the parser depth check'))).toBe(true);
  });
});
