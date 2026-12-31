#!/usr/bin/env node
// PostToolUse hook of video_generate and music_generate, registered with asyncRewake in hooks/hooks.json. The host keeps the
// hook running and wakes the idle session when it exits with code 2; the stderr text is what the session receives.
// A generate call waits here for its job to finish. status and list return at once.

import { TERMINAL_STATES, readJob, updateJob } from './lib/media-jobs.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const POLL_MS = 2000;
// The host ends an asyncRewake hook at its declared timeout (900 s). Stop a little earlier; SessionStart reports the job later.
const WAIT_BUDGET_MS = 880_000;
const NO_WAIT_ACTIONS = ['status', 'list'];

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      text += chunk;
    });
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', () => resolve(text));
  });
}

/**
 * The job_id of the tool response: a JSON text, an MCP content list whose text is JSON, or an object. The host passes an MCP
 * result as a bare list of content blocks; an object with a content list is accepted as well.
 */
function jobIdOf(response) {
  let value = typeof response === 'string' ? parseJson(response) : response;
  const blocks = Array.isArray(value) ? value : Array.isArray(value?.content) ? value.content : null;
  if (blocks) {
    const text = blocks.find((part) => part?.type === 'text')?.text;
    value = typeof text === 'string' ? parseJson(text) : undefined;
  }
  return typeof value?.job_id === 'string' ? value.job_id : null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The state root that holds the job: the one of the calling directory, else the one of CLAUDE_PROJECT_DIR. The server writes the job
 * under the project of its own working directory, which differs from the calling directory when the call comes from another worktree.
 * null when neither root holds it.
 */
async function jobRootOf(jobId, cwd) {
  const cwdRoot = await resolveOmcStateRoot(cwd);
  if (readJob(cwdRoot, jobId)) return cwdRoot;
  if (!process.env.CLAUDE_PROJECT_DIR) return null;
  const projectRoot = await resolveOmcStateRoot(process.env.CLAUDE_PROJECT_DIR);
  return readJob(projectRoot, jobId) ? projectRoot : null;
}

async function main() {
  const input = parseJson(await readStdin()) ?? {};
  if (NO_WAIT_ACTIONS.includes(input.tool_input?.action)) return 0;
  const jobId = jobIdOf(input.tool_response);
  if (!jobId) return 0;

  const stateRoot = await jobRootOf(jobId, input.cwd || process.cwd());
  if (!stateRoot) return 0;
  const deadline = Date.now() + WAIT_BUDGET_MS;
  for (;;) {
    const job = readJob(stateRoot, jobId);
    if (!job) return 0;
    if (TERMINAL_STATES.includes(job.status)) {
      updateJob(stateRoot, jobId, { delivered: true });
      process.stderr.write(
        job.status === 'succeeded'
          ? `media job ${jobId} succeeded: ${job.outputPath}\n`
          : `media job ${jobId} failed: ${job.error}\n`,
      );
      return 2;
    }
    if (Date.now() >= deadline) return 0;
    await sleep(POLL_MS);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 0;
  },
);
