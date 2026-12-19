import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { channelInboxDir, deliverToChannelInbox } from '../channel-inbox.js';
import { deliverToTmuxPane, startAiCommentWatch } from '../watch.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the watcher');
    await sleep(25);
  }
}

describe('startAiCommentWatch with a tmux sink', () => {
  let dir: string;
  let repo: string;
  let omcRoot: string;
  let tmuxLog: string;
  let previousPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-ai-comments-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    tmuxLog = join(dir, 'tmux.log');
    writeFileSync(join(bin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${tmuxLog}"\n`);
    chmodSync(join(bin, 'tmux'), 0o755);
    previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    repo = join(dir, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    omcRoot = join(dir, 'omc');
  });

  afterEach(() => {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  });

  const sentLines = () => (existsSync(tmuxLog) ? readFileSync(tmuxLog, 'utf8').trim().split('\n') : []);

  it('sends an action comment once and keeps the sent record', async () => {
    const watch = startAiCommentWatch({
      root: repo,
      omcRoot,
      debounceMs: 50,
      deliver: ({ prompt }) => deliverToTmuxPane('%9', prompt),
    });
    try {
      writeFileSync(join(repo, 'a.py'), '# add retry AI!\n');
      await waitFor(() => sentLines().some((line) => line.endsWith('send-keys -t %9 Enter')));

      const [literal, enter] = sentLines();
      expect(literal).toMatch(/send-keys -t %9 -l .*█# add retry AI!/);
      expect(enter).toMatch(/send-keys -t %9 Enter$/);
      expect(sentLines()).toHaveLength(2);
      expect(existsSync(join(omcRoot, 'state', 'watch', 'sent.json'))).toBe(true);

      writeFileSync(join(repo, 'a.py'), '# add retry AI!\n');
      await sleep(400);
      expect(sentLines()).toHaveLength(2);
    } finally {
      watch.close();
    }
  });

  it('does not send a delivered comment again when lines are inserted above it', async () => {
    const watch = startAiCommentWatch({
      root: repo,
      omcRoot,
      debounceMs: 50,
      deliver: ({ prompt }) => deliverToTmuxPane('%9', prompt),
    });
    try {
      writeFileSync(join(repo, 'a.py'), '# add retry AI!\n');
      await waitFor(() => sentLines().length === 2);

      writeFileSync(join(repo, 'a.py'), 'import os\n\n# add retry AI!\n');
      await sleep(400);
      expect(sentLines()).toHaveLength(2);
    } finally {
      watch.close();
    }
  });

  it('sends a comment again once it has left the file and is written again', async () => {
    const watch = startAiCommentWatch({
      root: repo,
      omcRoot,
      debounceMs: 50,
      deliver: ({ prompt }) => deliverToTmuxPane('%9', prompt),
    });
    try {
      writeFileSync(join(repo, 'a.py'), '# add retry AI!\n');
      await waitFor(() => sentLines().length === 2);

      writeFileSync(join(repo, 'a.py'), 'done = True\n');
      await sleep(400);
      writeFileSync(join(repo, 'a.py'), '# add retry AI!\n');
      await waitFor(() => sentLines().length === 4);
    } finally {
      watch.close();
    }
  });

  it('skips comments in git-ignored files', async () => {
    writeFileSync(join(repo, '.gitignore'), 'ignored.py\n');
    const watch = startAiCommentWatch({
      root: repo,
      omcRoot,
      debounceMs: 50,
      deliver: ({ prompt }) => deliverToTmuxPane('%9', prompt),
    });
    try {
      writeFileSync(join(repo, 'ignored.py'), '# ignored note AI!\n');
      writeFileSync(join(repo, 'b.py'), '# add b AI!\n');
      await waitFor(() => sentLines().some((line) => line.endsWith('send-keys -t %9 Enter')));
      const literals = sentLines().filter((line) => line.includes('send-keys -t %9 -l'));
      expect(literals).toHaveLength(1);
      expect(literals[0]).toContain('add b');
      expect(literals[0]).not.toContain('ignored note');
    } finally {
      watch.close();
    }
  });
});

describe('startAiCommentWatch when a delivery fails', () => {
  it('reports the failed delivery, keeps the comment unsent, and does not stop the watch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-ai-comments-fail-'));
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const omcRoot = join(dir, 'omc');
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    const watch = startAiCommentWatch({
      root: repo,
      omcRoot,
      debounceMs: 50,
      deliver: () => false,
    });
    try {
      writeFileSync(join(repo, 'a.py'), '# add retry AI!\n');
      await waitFor(() => errors.some((line) => line.includes('delivery of a.py failed')));

      expect(errors.join('\n')).toContain('retried on the next change of the file');
      expect(existsSync(join(omcRoot, 'state', 'watch', 'sent.json'))).toBe(false);
    } finally {
      watch.close();
      console.error = originalError;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('startAiCommentWatch with the channel sink and the state root inside the repository', () => {
  it('sends an action comment once and does not read its own inbox files', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-ai-comments-inbox-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      // The command puts the state root at <repo>/.omc, so the inbox and sent.json are inside the watched tree.
      const omcRoot = join(repo, '.omc');
      const inbox = () => (existsSync(channelInboxDir(omcRoot)) ? readdirSync(channelInboxDir(omcRoot)).filter((n) => n.endsWith('.json')) : []);
      const watch = startAiCommentWatch({
        root: repo,
        omcRoot,
        debounceMs: 50,
        deliver: (delivery) => deliverToChannelInbox(omcRoot, delivery),
      });
      try {
        writeFileSync(join(repo, 'a.py'), '# AI! do x\n');
        await waitFor(() => inbox().length === 1);
        await sleep(500);

        expect(inbox()).toHaveLength(1);
        expect(existsSync(join(omcRoot, 'state', 'watch', 'sent.json'))).toBe(true);
      } finally {
        watch.close();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not send an unquoted AI comment written into its own state directory', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-ai-comments-state-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const omcRoot = join(repo, '.omc');
      mkdirSync(omcRoot, { recursive: true });
      const inbox = () => (existsSync(channelInboxDir(omcRoot)) ? readdirSync(channelInboxDir(omcRoot)).filter((n) => n.endsWith('.json')) : []);
      const watch = startAiCommentWatch({
        root: repo,
        omcRoot,
        debounceMs: 50,
        deliver: (delivery) => deliverToChannelInbox(omcRoot, delivery),
      });
      try {
        // A state file in a format the comment detector would read: only the state guard keeps it from being sent.
        writeFileSync(join(omcRoot, 'notes.py'), '# AI! do x\n');
        await sleep(800);

        expect(inbox()).toHaveLength(0);
      } finally {
        watch.close();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
