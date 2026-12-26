/* global process */
// Audit position P02384 on scripts/lib/progress-draft.mjs: the tool-argument mask lets a password through when it is
// given with a space after -p, or as a quoted KEY=value whose value holds a space. Each row goes to the session's
// progress.jsonl, the file the chat draft is built from. The control writes a row with no secret, so the red result
// comes from the secret masking, not from a row that never reached the file.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOmcRoot } from '../../../dist/lib/worktree-paths.js';
import { recordChannelStreamRow } from '../../../scripts/lib/progress-draft.mjs';

const ENV = { OMC_CHANNEL_STREAM: 'progress' };

let base;
let savedHome;
let project;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'r2-progress-draft-'));
  savedHome = process.env.HOME;
  process.env.HOME = join(base, 'home');
  mkdirSync(process.env.HOME);
  project = join(base, 'project');
  mkdirSync(project);
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

function progressFile(sessionId) {
  return join(getOmcRoot(project), 'state', 'sessions', sessionId, 'progress.jsonl');
}

function recordBash(sessionId, command) {
  const written = recordChannelStreamRow(
    'PostToolUse',
    { session_id: sessionId, tool_name: 'Bash', tool_input: { command } },
    project,
    ENV,
  );
  return { written, rows: readFileSync(progressFile(sessionId), 'utf8') };
}

describe('the tool-argument mask of the channel stream', () => {
  it('[P02384] control: a plain Bash command gets a row into progress.jsonl', () => {
    const { written, rows } = recordBash('ses-r2-control', 'npm run build');
    expect(written).toBe(true);
    expect(rows).toContain('npm run build');
  });

  it('[P02384] a password after -p with a space is masked in the row', () => {
    const { written, rows } = recordBash('ses-r2-dash-p', 'docker login -p hasloTest42 registry.example.invalid');
    expect(written).toBe(true);
    expect(rows).not.toContain('hasloTest42');
  });

  it('[P02384] a KEY=value password in double quotes with a space is masked in full', () => {
    const { written, rows } = recordBash('ses-r2-quoted', 'PGPASSWORD="dwa slowa" psql -h db.example.invalid');
    expect(written).toBe(true);
    expect(rows).not.toContain('slowa');
  });
});
