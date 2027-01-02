import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from '../../../__tests__/helpers/remove-tree.js';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';

// A fake `claude`: it records its arguments and prompt, then answers with FAKE_ANSWER_FILE, or fails with a provider limit
// error when FAKE_MODE is "quota". The real claude is never started.
const FAKE_CLAUDE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
let prompt = '';
try { prompt = fs.readFileSync(0, 'utf8'); } catch { prompt = ''; }
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), prompt }) + '\\n');
if (process.env.FAKE_EDIT_PATH) fs.writeFileSync(process.env.FAKE_EDIT_PATH, process.env.FAKE_EDIT_TEXT);
if (process.env.FAKE_REMOVE_PATH) fs.rmSync(process.env.FAKE_REMOVE_PATH, { force: true });
if (process.env.FAKE_MODE === 'subscription') {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached' }) + '\\n');
  process.exit(1);
}
if (process.env.FAKE_MODE === 'quota') {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Credit balance is too low' }) + '\\n');
  process.exit(1);
}
const answer = fs.readFileSync(process.env.FAKE_ANSWER_FILE, 'utf8');
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: answer, total_cost_usd: 0 }) + '\\n');
`;

export interface Sandbox {
  root: string;
  project: string;
  config: string;
  log: string;
  answerFile: string;
  env: Record<string, string>;
}

export interface Message {
  role: 'user' | 'assistant';
  text: string;
  ts: string;
  /** Extra top-level fields of the record, such as isSidechain. */
  extra?: Record<string, unknown>;
}

export const HOUR = 60 * 60 * 1000;

// A temporary project without git, a Claude config directory, the state roots and the fake claude. Every variable is
// set on process.env for the test and restored by `restore`.
export function sandbox(): Sandbox & { restore: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'tuner-'));
  const bin = join(root, 'claude-fake.cjs');
  writeFileSync(bin, FAKE_CLAUDE);
  chmodSync(bin, 0o755);
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  const env: Record<string, string> = {
    OMC_STATE_DIR: join(root, 'state'),
    OMC_HOME: join(root, 'home'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    OMC_CLAUDE_CHILD_BIN: bin,
    FAKE_LOG: join(root, 'calls.jsonl'),
    FAKE_ANSWER_FILE: join(root, 'answer.txt'),
    FAKE_MODE: '',
    OMC_TUNER_DAILY_CALLS: '',
    FAKE_EDIT_PATH: '',
    FAKE_EDIT_TEXT: '',
    FAKE_REMOVE_PATH: '',
  };
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  const box: Sandbox & { restore: () => void } = {
    root,
    project: realpathSync(project),
    config: env.CLAUDE_CONFIG_DIR,
    log: env.FAKE_LOG,
    answerFile: env.FAKE_ANSWER_FILE,
    env,
    restore: () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeTree(root);
    },
  };
  return box;
}

export function setAnswer(box: Sandbox, text: string): void {
  writeFileSync(box.answerFile, text);
}

export function readCalls(box: Sandbox): Array<{ argv: string[]; prompt: string }> {
  if (!existsSync(box.log)) return [];
  return readFileSync(box.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function transcriptText(sessionId: string, messages: Message[], cwd?: string): string {
  return messages.map((message) => JSON.stringify({
    type: message.role,
    sessionId,
    timestamp: message.ts,
    ...(cwd === undefined ? {} : { cwd }),
    message: { role: message.role, content: message.text },
    ...message.extra,
  })).join('\n') + '\n';
}

// The Claude Code transcript of a session of the project: <config>/projects/<encoded project>/<session>.jsonl.
export function writeTranscript(box: Sandbox, sessionId: string, messages: Message[]): string {
  const dir = join(box.config, 'projects', encodeProjectPath(box.project));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, transcriptText(sessionId, messages));
  return file;
}

// A session started in `cwd`, as Claude Code writes it: <config>/projects/<encoded cwd>/<session>.jsonl, every record with the cwd.
export function writeSessionIn(box: Sandbox, cwd: string, sessionId: string, messages: Message[]): string {
  const dir = join(box.config, 'projects', encodeProjectPath(cwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, transcriptText(sessionId, messages, cwd));
  return file;
}

// A subagent transcript of a session: <config>/projects/<encoded project>/<session>/subagents/agent-<id>.jsonl.
export function writeSubagentTranscript(box: Sandbox, sessionId: string, agentId: string, messages: Message[]): string {
  const dir = join(box.config, 'projects', encodeProjectPath(box.project), sessionId, 'subagents');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `agent-${agentId}.jsonl`);
  writeFileSync(file, transcriptText(sessionId, messages));
  return file;
}

export function skillText(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${name} skill\ntriggers:\n  - ${name}\n---\n\n${body}\n`;
}
