/* global process */
// Subagent transcripts in the transcript reader: which files listTranscripts lists with includeSubagents, that links and folder
// loops cannot hang the listing, and that the owner-prompt export still counts only the owner's own prompts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const READER = join(REPO, 'scripts', 'lib', 'transcript-reader.mjs');
const EXPORT = join(REPO, 'skills', 'owner-goals', 'scripts', 'export-owner-prompts.mjs');
// A directory link: a junction on Windows (no privilege needed), a symbolic link elsewhere.
const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';

let root;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-transcript-subagents-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function loadReader() {
  return import(pathToFileURL(READER).href);
}

function writeJsonl(file, records) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return file;
}

function userRecord(text, extra = {}) {
  return {
    type: 'user',
    timestamp: new Date().toISOString(),
    sessionId: 'session-1',
    cwd: '/work/app',
    entrypoint: 'cli',
    origin: { kind: 'human' },
    message: { role: 'user', content: text },
    ...extra,
  };
}

describe('listTranscripts with includeSubagents', () => {
  it('lists agent transcripts at any depth under subagents/, and not other files there', async () => {
    const reader = await loadReader();
    const claudeDir = join(root, 'depth', 'claude');
    const subagents = join(claudeDir, 'projects', 'app', 'main', 'subagents');
    const main = writeJsonl(join(claudeDir, 'projects', 'app', 'main.jsonl'), [userRecord('main')]);
    const top = writeJsonl(join(subagents, 'agent-top.jsonl'), [userRecord('top')]);
    const deep = writeJsonl(join(subagents, 'x', 'y', 'agent-1.jsonl'), [userRecord('deep')]);
    const notes = writeJsonl(join(subagents, 'x', 'notes.jsonl'), [userRecord('notes')]);

    const plain = await reader.listTranscripts({ days: 31, claudeDir, codexDir: null });
    expect(plain.map((item) => item.file)).toEqual([main]);

    const withAgents = await reader.listTranscripts({ days: 31, claudeDir, codexDir: null, includeSubagents: true });
    const listed = withAgents.map((item) => item.file).sort();
    expect(listed).toEqual([main, top, deep].sort());
    expect(listed).not.toContain(notes);
  });

  it('does not follow a link or a folder loop, and lists each agent transcript once', async () => {
    const reader = await loadReader();
    const claudeDir = join(root, 'loop', 'claude');
    const session = join(claudeDir, 'projects', 'app', 'main');
    const subagents = join(session, 'subagents');
    const agent = writeJsonl(join(subagents, 'x', 'agent-1.jsonl'), [userRecord('sub')]);
    // A link back to the subagents folder and one to the session folder, both inside the tree.
    symlinkSync(subagents, join(subagents, 'x', 'back'), DIR_LINK);
    symlinkSync(session, join(subagents, 'x', 'session-link'), DIR_LINK);

    const listed = await reader.listTranscripts({ days: 31, claudeDir, codexDir: null, includeSubagents: true });

    expect(listed.map((item) => item.file)).toEqual([agent]);
  });
});

describe('owner prompt export over subagent transcripts', () => {
  it('counts only the owner prompt of the main session, not the subagent prompt or the notes file', () => {
    const home = join(root, 'export');
    const claudeDir = join(home, 'claude');
    const session = join(claudeDir, 'projects', 'app', 'main');
    writeJsonl(join(claudeDir, 'projects', 'app', 'main.jsonl'), [userRecord('Please add the export test')]);
    writeJsonl(join(session, 'subagents', 'x', 'agent-1.jsonl'), [userRecord('Check the export output', { isSidechain: true, sessionId: 'agent-1' })]);
    // A file beside the agent transcript: if it were read, its record would count as an owner prompt.
    writeJsonl(join(session, 'subagents', 'x', 'notes.jsonl'), [userRecord('A note that is not an agent transcript')]);
    const out = join(home, 'out');

    const stdout = execFileSync(process.execPath, [EXPORT, '--out', out, '--days', '1'], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: join(home, 'codex') },
    });

    expect(JSON.parse(stdout).owner_prompts).toBe(1);
    const owned = readFileSync(join(out, 'owner-prompts.md'), 'utf8');
    expect(owned).toContain('Please add the export test');
    expect(owned).not.toContain('A note that is not an agent transcript');
    expect(owned).not.toContain('Check the export output');
  });
});
