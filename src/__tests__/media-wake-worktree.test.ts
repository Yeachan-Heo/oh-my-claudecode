/**
 * The wake hook of a background media job when the generate call comes from another directory than the project the server runs in.
 * The server writes the job under the state root of its project (CLAUDE_PROJECT_DIR); the hook finds it there, marks it delivered and
 * wakes the session. Each project here is its own git repository, so the two state roots differ.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJob, readJob, updateJob } from '../../scripts/lib/media-jobs.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const WAKE = fileURLToPath(new URL('../../scripts/media-wake.mjs', import.meta.url));
const TRACKED_ENV = ['HOME', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PROJECT_DIR'] as const;

describe('media wake hook from another worktree', { timeout: 20_000 }, () => {
  let savedEnv: Record<string, string | undefined> = {};
  let root = '';
  let projectDir = '';
  let otherDir = '';

  beforeEach(() => {
    savedEnv = Object.fromEntries(TRACKED_ENV.map((key) => [key, process.env[key]]));
    root = mkdtempSync(join(tmpdir(), 'omc-wake-wt-'));
    const home = join(root, 'home');
    projectDir = join(root, 'project');
    otherDir = join(root, 'other');
    for (const dir of [home, projectDir, otherDir]) mkdirSync(dir, { recursive: true });
    for (const dir of [projectDir, otherDir]) execFileSync('git', ['init', '-q'], { cwd: dir });
    // The hook and this process resolve state roots from the same temporary HOME, with no OMC_STATE_DIR and no plugin dist.
    process.env.HOME = home;
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    delete process.env.OMC_STATE_DIR;
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  afterEach(() => {
    for (const key of TRACKED_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  /** Runs the wake hook with a PostToolUse input on stdin and resolves with its exit code and stderr. */
  function runWake(input: unknown): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [WAKE], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.once('exit', (code) => resolve({ code, stderr }));
      child.stdin.end(JSON.stringify(input));
    });
  }

  /** A generate call from `cwd`: the tool response names the job, as the MCP server returns it. */
  function generateInput(jobId: string, cwd: string) {
    return {
      session_id: 'test-session',
      cwd,
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__plugin_oh-my-claudecode_t__video_generate',
      tool_input: { action: 'generate', prompt: 'x' },
      tool_response: [{ type: 'text', text: JSON.stringify({ job_id: jobId, status: 'queued' }) }],
    };
  }

  it('finds a finished job in the project state root and wakes the session from another worktree', async () => {
    const projectRoot = await resolveOmcStateRoot(projectDir);
    const otherRoot = await resolveOmcStateRoot(otherDir);
    const job = createJob(projectRoot, { kind: 'video', prompt: 'done', candidates: [] });
    updateJob(projectRoot, job.id, { status: 'succeeded', outputPath: '/out/clip.mp4', finishedAt: Date.now() });

    const result = await runWake(generateInput(job.id, otherDir));

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`media job ${job.id} succeeded: /out/clip.mp4`);
    expect(readJob(projectRoot, job.id)?.delivered).toBe(true);
    expect(readJob(otherRoot, job.id)).toBeNull();
  });

  it('waits for a job in the project state root and wakes the session when its worker finishes', async () => {
    const projectRoot = await resolveOmcStateRoot(projectDir);
    const job = createJob(projectRoot, { kind: 'music', prompt: 'slow', candidates: [] });
    setTimeout(() => updateJob(projectRoot, job.id, { status: 'failed', error: 'timeout', finishedAt: Date.now() }), 1200);

    const result = await runWake(generateInput(job.id, otherDir));

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`media job ${job.id} failed: timeout`);
  });

  it('still wakes the session for a job in the state root of the calling directory', async () => {
    const otherRoot = await resolveOmcStateRoot(otherDir);
    const job = createJob(otherRoot, { kind: 'video', prompt: 'local', candidates: [] });
    updateJob(otherRoot, job.id, { status: 'succeeded', outputPath: '/out/local.mp4', finishedAt: Date.now() });

    const result = await runWake(generateInput(job.id, otherDir));

    expect(result.code).toBe(2);
    expect(readJob(otherRoot, job.id)?.delivered).toBe(true);
  });
});
