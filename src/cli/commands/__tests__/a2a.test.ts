import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { a2aCommand } from '../a2a.js';
import { TaskStore, tasksFileOf } from '../../../a2a/tasks.js';
import { sessionClaude } from '../../../a2a/__tests__/support.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';

describe('omc a2a command tree', () => {
  const cmd = a2aCommand();
  const agents = cmd.commands.find((c) => c.name() === 'agents');

  it('has the agents subcommands list, show, enable and disable', () => {
    expect(agents?.commands.map((c) => c.name()).sort()).toEqual(['disable', 'enable', 'list', 'show']);
  });

  it('has login with a name argument', () => {
    const login = cmd.commands.find((c) => c.name() === 'login');
    expect(login?.registeredArguments.map((a) => a.name())).toEqual(['name']);
  });

  it('has discover with an --add option and takes a URL argument', () => {
    const discover = cmd.commands.find((c) => c.name() === 'discover');
    expect(discover?.registeredArguments.map((a) => a.name())).toEqual(['url']);
    expect(discover?.options.map((o) => o.long)).toContain('--add');
  });

  it('has knock with an address argument', () => {
    const knock = cmd.commands.find((c) => c.name() === 'knock');
    expect(knock?.registeredArguments.map((a) => a.name())).toEqual(['address']);
  });
});

describe('omc a2a serve, knock and tasks through the command tree', () => {
  const saved = new Map<string, string | undefined>();
  let logs: string[];
  let errors: string[];

  /** Sets environment variables for one test; afterEach puts every changed one back. */
  function setEnv(vars: Record<string, string | undefined>): void {
    for (const [key, value] of Object.entries(vars)) {
      if (!saved.has(key)) saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  beforeEach(() => {
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      logs.push(String(line));
    });
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    process.exitCode = 0;
  });

  it('serve refuses without OMC_A2A_PEERS=1 and starts nothing', async () => {
    setEnv({ OMC_A2A: '1', OMC_A2A_PEERS: undefined });
    await a2aCommand().parseAsync(['serve'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('OMC_A2A_PEERS=1');
    expect(logs).toEqual([]);
  });

  it('knock refuses without OMC_A2A_PEERS=1 and sends nothing', async () => {
    setEnv({ OMC_A2A: '1', OMC_A2A_PEERS: undefined });
    await a2aCommand().parseAsync(['knock', 'https://example.com'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('OMC_A2A_PEERS=1');
  });

  it('tasks list refuses while OMC_A2A is off', async () => {
    setEnv({ OMC_A2A: undefined });
    await a2aCommand().parseAsync(['tasks', 'list'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('OMC_A2A=1');
  });

  it('tasks approve exits 1 when the run fails and keeps the held text, and a second approve runs it', async () => {
    const claude = sessionClaude();
    claude.setVerdict(JSON.stringify({ result: JSON.stringify({ verdict: 'allow' }) }));
    claude.setAnswer('not json');
    setEnv({ OMC_A2A: '1', PATH: `${claude.bin}:${process.env.PATH ?? ''}` });
    const file = tasksFileOf(getGlobalOmcStatePath('a2a'));
    const before = existsSync(file) ? readFileSync(file) : undefined;
    try {
      const store = new TaskStore(file);
      const { task } = store.open({ peer: 'alpha', messageId: randomUUID(), cwd: process.cwd() });
      store.update(task.taskId, { state: 'held', message: 'held text for the owner' });

      await a2aCommand().parseAsync(['tasks', 'approve', task.taskId], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(logs.join('\n')).toContain(`task ${task.taskId} is failed`);
      expect(errors.join('\n')).toContain('the run failed');
      expect(store.get(task.taskId)).toMatchObject({ state: 'failed', message: 'held text for the owner' });

      process.exitCode = 0;
      claude.setAnswer(JSON.stringify({ result: '42', is_error: false, permission_denials: [] }));
      await a2aCommand().parseAsync(['tasks', 'approve', task.taskId], { from: 'user' });
      expect(process.exitCode).toBeFalsy();
      expect(logs.join('\n')).toContain(`task ${task.taskId} is done`);
      expect(store.get(task.taskId)).toMatchObject({ state: 'done', reply: '42' });
    } finally {
      if (before === undefined) rmSync(file, { force: true });
      else writeFileSync(file, before);
    }
  });

  it('tasks list prints the text of a held message under its task', async () => {
    setEnv({ OMC_A2A: '1' });
    const file = tasksFileOf(getGlobalOmcStatePath('a2a'));
    const before = existsSync(file) ? readFileSync(file) : undefined;
    try {
      const store = new TaskStore(file);
      const { task } = store.open({ peer: 'alpha', messageId: randomUUID(), cwd: process.cwd() });
      store.update(task.taskId, { state: 'held', message: 'first held line\nsecond held line' });

      await a2aCommand().parseAsync(['tasks', 'list'], { from: 'user' });

      expect(process.exitCode).toBeFalsy();
      expect(logs.some((line) => line.startsWith(`${task.taskId} `) && line.includes(' held alpha '))).toBe(true);
      expect(logs.join('\n')).toContain('  first held line\n  second held line');
    } finally {
      if (before === undefined) rmSync(file, { force: true });
      else writeFileSync(file, before);
    }
  });

  it('tasks list shows control characters of a held message as visible escapes', async () => {
    setEnv({ OMC_A2A: '1' });
    const file = tasksFileOf(getGlobalOmcStatePath('a2a'));
    const before = existsSync(file) ? readFileSync(file) : undefined;
    try {
      const store = new TaskStore(file);
      const { task } = store.open({ peer: 'alpha', messageId: randomUUID(), cwd: process.cwd() });
      store.update(task.taskId, { state: 'held', message: 'ok\u001b[2Jdone\rX\u0007' });

      await a2aCommand().parseAsync(['tasks', 'list'], { from: 'user' });

      const shown = logs.join('\n');
      expect(shown).toContain('  ok\\x1b[2Jdone\\x0dX\\x07');
      expect(shown).not.toContain('\u001b');
      expect(shown).not.toContain('\r');
    } finally {
      if (before === undefined) rmSync(file, { force: true });
      else writeFileSync(file, before);
    }
  });

  it('tasks reject cancels a held message and drops its text', async () => {
    setEnv({ OMC_A2A: '1' });
    const file = tasksFileOf(getGlobalOmcStatePath('a2a'));
    const before = existsSync(file) ? readFileSync(file) : undefined;
    try {
      const store = new TaskStore(file);
      const { task } = store.open({ peer: 'alpha', messageId: randomUUID(), cwd: process.cwd() });
      store.update(task.taskId, { state: 'held', message: 'held text for the owner' });

      await a2aCommand().parseAsync(['tasks', 'reject', task.taskId], { from: 'user' });

      expect(process.exitCode).toBeFalsy();
      expect(logs.join('\n')).toContain(`task ${task.taskId} is cancelled`);
      expect(store.get(task.taskId)).toMatchObject({ state: 'cancelled' });
      expect(store.get(task.taskId)?.message).toBeUndefined();
    } finally {
      if (before === undefined) rmSync(file, { force: true });
      else writeFileSync(file, before);
    }
  });

  it('tasks approve refuses a held task with no recorded directory, exits 1 and keeps the text', async () => {
    setEnv({ OMC_A2A: '1' });
    const file = tasksFileOf(getGlobalOmcStatePath('a2a'));
    const before = existsSync(file) ? readFileSync(file) : undefined;
    try {
      const store = new TaskStore(file);
      const { task } = store.open({ peer: 'alpha', messageId: randomUUID(), cwd: process.cwd() });
      store.update(task.taskId, { state: 'held', message: 'held text for the owner' });
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { tasks: Array<Record<string, unknown>> };
      for (const entry of raw.tasks) if (entry.taskId === task.taskId) delete entry.cwd;
      writeFileSync(file, JSON.stringify(raw));

      await a2aCommand().parseAsync(['tasks', 'approve', task.taskId], { from: 'user' });

      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('no recorded working directory');
      expect(store.get(task.taskId)).toMatchObject({ state: 'held', message: 'held text for the owner' });
    } finally {
      if (before === undefined) rmSync(file, { force: true });
      else writeFileSync(file, before);
    }
  });

  /** Serves one body as the agent card at a local URL for the length of `run`. */
  async function withCardServer(body: string, run: (url: string) => Promise<void>): Promise<void> {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no port');
      await run(`http://127.0.0.1:${address.port}/card.json`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('discover prints an error that holds the peer text with ESC as a visible escape', async () => {
    setEnv({ OMC_A2A: '1' });
    await withCardServer('\u001b[2J not a card', async (url) => {
      await a2aCommand().parseAsync(['discover', url], { from: 'user' });
    });
    expect(process.exitCode).toBe(1);
    const shown = errors.join('\n');
    expect(shown).toContain('discover failed');
    expect(shown).toContain('\\x1b');
    expect(shown).not.toContain('\u001b');
  });

  it('discover prints the card name with a C1 control character as a visible escape', async () => {
    setEnv({ OMC_A2A: '1', OMC_A2A_TRUSTED_SIGNERS: undefined, OMC_A2A_REQUIRE_CARD_SIGNATURE: undefined });
    await withCardServer(JSON.stringify({ name: 'Partner\u009b[2J' }), async (url) => {
      await a2aCommand().parseAsync(['discover', url], { from: 'user' });
    });
    expect(process.exitCode).toBeFalsy();
    const shown = logs.join('\n');
    expect(shown).toContain('card name: "Partner\\x9b[2J"');
    expect(shown).not.toContain('\u009b');
  });
});
