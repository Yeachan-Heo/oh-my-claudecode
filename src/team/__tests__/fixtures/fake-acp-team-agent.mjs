/* global process */
// Stand-in ACP agent for a team worker launched with OMC_TEAM_ACP. It speaks
// NDJSON JSON-RPC over stdio, and stdout carries only JSON-RPC. No model and
// no network. A trigger prompt claims and completes the task named in the
// inbox, then the agent waits for a shutdown request and acks it.
// Argv: --trace FILE appends one entry per step. --ask-permission asks the host for permission after the task is claimed and before
// it is completed, and the completion goes ahead only on an allow answer. Other arguments are ignored.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { currentStrictProcessStartIdentity } from '../../team-owner-epoch.ts';
import { commandAt } from './team-command.mjs';

const SHUTDOWN_POLL_MS = 100;
const SESSION_ID = 'fake-acp-team-session';

const traceIndex = process.argv.indexOf('--trace');
const tracePath = traceIndex >= 0 ? process.argv[traceIndex + 1] : undefined;
const ASK_PERMISSION = process.argv.includes('--ask-permission');
// Answers to the requests this agent sent, by JSON-RPC id.
const pendingAnswers = new Map();
let nextRequestId = 1000;
// Lets test cleanup signal this process only while its PID still names it.
const processStartedAt = currentStrictProcessStartIdentity();

function trace(step) {
  if (!tracePath) return;
  const entry = { step, pid: process.pid, process_started_at: processStartedAt, at: new Date().toISOString() };
  appendFileSync(tracePath, `${JSON.stringify(entry)}\n`);
}

trace('start');

function finish() {
  trace('exit');
  process.exit(0);
}

function expandStateRoot(path) {
  return path.replace(/^\$OMC_TEAM_STATE_ROOT/, process.env.OMC_TEAM_STATE_ROOT ?? '');
}

function runTeamApi(command) {
  let stdout;
  try {
    stdout = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw new Error(`team_api_exit:${error.status}:${String(error.stdout ?? '').trim()}:${String(error.stderr ?? '').trim()}`);
  }
  const envelope = JSON.parse(stdout.trim().split('\n').at(-1));
  if (envelope.ok !== true || envelope.data?.ok !== true) throw new Error(`team_api_rejected:${stdout.trim()}`);
  return envelope.data;
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function update(sessionId, text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
}

function lifecycleCommands(inboxPath) {
  const lines = readFileSync(inboxPath, 'utf8').split('\n');
  const commands = [];
  for (let index = 0; index < lines.length; index++) {
    if (!/\bteam api \S/.test(lines[index])) continue;
    const command = commandAt(lines, index);
    commands.push(command);
    index += command.split('\n').length - 1;
  }
  const claimCommand = commands.find(command => /\bteam api claim-task\b/.test(command));
  const completeCommand = commands.find(command => /\bteam api transition-task-status\b/.test(command) && command.includes('"to":"completed"'));
  if (!claimCommand || !completeCommand) throw new Error('inbox_lifecycle_commands_missing');
  return { claimCommand, completeCommand };
}

async function awaitShutdownRequest(inboxPath) {
  for (;;) {
    const inbox = readFileSync(inboxPath, 'utf8');
    const ackTarget = /^Write your ack to: (\S+)$/m.exec(inbox);
    if (inbox.startsWith('# Shutdown Request') && ackTarget) {
      writeFileSync(expandStateRoot(ackTarget[1]), JSON.stringify({ status: 'accept', reason: 'ok', updated_at: new Date().toISOString() }));
      trace('write-shutdown-ack');
      finish();
      return;
    }
    await sleep(SHUTDOWN_POLL_MS);
  }
}

// Sends session/request_permission and resolves with the host's answer.
function requestPermission(sessionId) {
  const id = nextRequestId++;
  const answered = new Promise(resolve => pendingAnswers.set(id, resolve));
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 'smoke-task', kind: 'execute', title: 'Complete the smoke task' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  trace('request-permission');
  return answered;
}

async function prompt(params) {
  const text = (params.prompt ?? []).map(block => block.text ?? '').join('');
  const trigger = /Read (\S+\/inbox\.md), execute now/.exec(text);
  if (!trigger) return { stopReason: 'end_turn' };
  const inboxPath = expandStateRoot(trigger[1]);
  const { claimCommand, completeCommand } = lifecycleCommands(inboxPath);
  // The claim comes first: the worker start takes it as its startup evidence, and the question is asked while the task is in progress.
  const { claimToken } = runTeamApi(claimCommand);
  trace('claim-task');
  if (ASK_PERMISSION) {
    const answer = await requestPermission(params.sessionId);
    if (answer.result?.outcome?.outcome !== 'selected' || answer.result.outcome.optionId !== 'allow') {
      throw new Error('permission_not_granted');
    }
    trace('permission-granted');
  }
  runTeamApi(completeCommand.replaceAll('<claim_token>', claimToken));
  trace('complete-task');
  update(params.sessionId, 'Task completed.');
  // Start watching only after the task is done, so a shutdown cannot overtake it.
  void awaitShutdownRequest(inboxPath);
  return { stopReason: 'end_turn' };
}

function handleRequest(message) {
  const { id, method, params } = message;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => send({ jsonrpc: '2.0', id, error: { code, message: text } });
  switch (method) {
    case 'initialize':
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: false } });
      return;
    case 'session/new':
      reply({ sessionId: SESSION_ID });
      return;
    case 'session/prompt':
      prompt(params).then(reply, error => fail(-32000, error instanceof Error ? error.message : String(error)));
      return;
    default:
      fail(-32601, `method not found: ${method}`);
  }
}

// Answers to requests this agent sent resolve their pending promise. Notifications, such as session/cancel, need no answer here.
function handleMessage(message) {
  if (message.id !== undefined && message.method) handleRequest(message);
  else if (pendingAnswers.has(message.id)) {
    const resolve = pendingAnswers.get(message.id);
    pendingAnswers.delete(message.id);
    resolve(message);
  }
}

const stdin = createInterface({ input: process.stdin });
stdin.on('line', line => {
  if (line.trim()) handleMessage(JSON.parse(line));
});
process.stdin.on('end', finish);
