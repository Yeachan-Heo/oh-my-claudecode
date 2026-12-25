/**
 * CLI adapter tests for `omc graph run` (worker-8).
 *
 * Drives the commander Command object directly — never spawns the full bin.
 * The runner module is mocked so this suite isolates the CLI's own contract:
 * descriptor load/seal, fresh-vs-resume identity check, and exit-code wiring.
 */

import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealGraphDescriptor } from '../../descriptor.js';
import type { SealedGraphDescriptor } from '../../types.js';
import { EXIT_CODES } from '../../runtime/types.js';
import type { HumanAskRequest, RunResult, RunOptions } from '../../runtime/types.js';
import { sha256Hex } from '../../runtime/human-ask-files.js';
import { createHumanAskPrompter, writeHumanAnswer } from '../../runtime/remote-approval.js';
import { graphCommand } from '../../../cli/graph.js';

const mocks = vi.hoisted(() => ({
  runGraph: vi.fn(),
  notify: vi.fn(async () => null),
  rollbackToCheckpoint: vi.fn(),
}));

vi.mock('../../runtime/runner.js', () => ({ runGraph: mocks.runGraph }));
vi.mock('../../../notifications/index.js', () => ({ notify: mocks.notify }));
vi.mock('../../../features/checkpoint/index.js', () => ({ rollbackToCheckpoint: mocks.rollbackToCheckpoint }));

function commandNode(id: string) {
  return {
    id,
    kind: 'command' as const,
    title: `Node ${id}`,
    timeout_ms: 60_000,
    max_attempts: 3,
    effect_policy: { policy: 'side_effect_free' as const },
    command: `echo ${id}`,
  };
}

function descriptorInput(runId: string, goal: string) {
  return {
    descriptor_version: 1,
    run_id: runId,
    revision_id: 'rev-cli',
    goal,
    nodes: [commandNode('start'), commandNode('term')],
    edges: [{ id: 'e-start-term', kind: 'fixed' as const, from: 'start', to: 'term' }],
    entry_node_ids: ['start'],
    concurrency_limit: 1,
    terminal_verification_node_id: 'term',
  };
}

function askRequest(
  runId: string,
  fields: HumanAskRequest['fields'] = [{ name: 'env', type: 'enum', required: true, values: ['staging', 'prod'] }],
  publish: string[] = [],
): HumanAskRequest {
  return { run_id: runId, node_id: 'ask', activation_id: 'ask-act0', prompt_text: 'Deploy now?', fields, publish, timeout_ms: 60_000 };
}

/** Runs `action` with console.log silenced and returns what it printed. */
async function printedBy(action: () => Promise<void>): Promise<string> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await action();
    return log.mock.calls.map((args) => args.join(' ')).join('\n');
  } finally {
    log.mockRestore();
  }
}

describe('graphCommand approvals decide --rollback', () => {
  let tempRoot: string;
  let runsRoot: string;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(realpathSync(tmpdir()), 'omc-cli-approvals-'));
    runsRoot = join(tempRoot, '.omc', 'graph-runs');
    mkdirSync(join(runsRoot, 'run-1'), { recursive: true });
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.rollbackToCheckpoint.mockReset();
  });

  afterEach(() => {
    vi.mocked(console.error).mockRestore();
    vi.mocked(console.log).mockRestore();
    process.exitCode = previousExitCode;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  async function decide(decision: string, ...extra: string[]): Promise<void> {
    await graphCommand().parseAsync(
      ['approvals', 'decide', 'run-1', 'act-1', decision, '--runs-root', runsRoot, ...extra],
      { from: 'user' },
    );
  }
  const recordedDecision = (): string =>
    (JSON.parse(readFileSync(join(runsRoot, 'run-1', 'approvals', 'decisions', 'act-1.json'), 'utf8')) as { decision: string }).decision;

  it('rolls back after the first recorded denial', async () => {
    await decide('denied', '--rollback', 'ckpt-1');

    expect(recordedDecision()).toBe('denied');
    expect(mocks.rollbackToCheckpoint).toHaveBeenCalledTimes(1);
    expect(mocks.rollbackToCheckpoint).toHaveBeenCalledWith(process.cwd(), 'ckpt-1', false);
    expect(process.exitCode).toBeUndefined();
  });

  it('retries the rollback with --force after a failed rollback left the denial recorded', async () => {
    mocks.rollbackToCheckpoint.mockImplementationOnce(() => {
      throw new Error('working tree has uncommitted changes. Re-run with --force');
    });
    await decide('denied', '--rollback', 'ckpt-1');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await decide('denied', '--rollback', 'ckpt-1', '--force');

    expect(mocks.rollbackToCheckpoint).toHaveBeenLastCalledWith(process.cwd(), 'ckpt-1', true);
    expect(process.exitCode).toBeUndefined();
    expect(recordedDecision()).toBe('denied');
  });

  it('refuses a denial that differs from the recorded approval and runs no rollback', async () => {
    await decide('approved');
    await decide('denied', '--rollback', 'ckpt-1');

    expect(mocks.rollbackToCheckpoint).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('already decided'));
    expect(recordedDecision()).toBe('approved');
  });

  it('still refuses a repeated denial that asks for no rollback', async () => {
    await decide('denied');
    await decide('denied');

    expect(mocks.rollbackToCheckpoint).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('already decided'));
  });
});

describe('graphCommand run subcommand', () => {
  const createConsoleErrorSpy = () =>
    vi.spyOn(console, 'error').mockImplementation(() => {});
  let workDir: string;
  let previousExitCode: typeof process.exitCode;
  let errorSpy: ReturnType<typeof createConsoleErrorSpy>;

  beforeEach(() => {
    workDir = join(mkdtempSync(join(realpathSync(tmpdir()), 'omc-cli-graph-')), 'repo');
    mkdirSync(workDir, { recursive: true });
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    errorSpy = createConsoleErrorSpy();
    mocks.runGraph.mockReset();
    mocks.runGraph.mockImplementation(async (sealed: SealedGraphDescriptor): Promise<RunResult> => ({
      terminal: 'succeeded',
      run_id: sealed.run_id,
      descriptor_hash: sealed.descriptor_hash,
      epoch: 1,
      exit_code: EXIT_CODES.OK,
    }));
  });

  afterEach(() => {
    errorSpy.mockRestore();
    process.exitCode = previousExitCode;
    rmSync(workDir, { recursive: true, force: true });
  });

  async function parseCli(argv: readonly string[]): Promise<void> {
    await graphCommand().parseAsync([...argv], { from: 'user' });
  }

  it('runs a fresh descriptor end to end with exit code 0', async () => {
    // Arrange
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-happy', 'CLI happy path')));

    // Act
    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    // Assert
    expect(process.exitCode).toBe(EXIT_CODES.OK);
    expect(mocks.runGraph).toHaveBeenCalledTimes(1);
    const [sealedArg, optionsArg] = mocks.runGraph.mock.calls[0] as [
      SealedGraphDescriptor,
      RunOptions,
    ];
    expect(sealedArg.run_id).toBe('run-cli-happy');
    expect(sealedArg.descriptor_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(optionsArg.runsRoot).toBe(runsRoot);
    expect(optionsArg.executors).toHaveLength(2);
    expect(typeof optionsArg.prompter.prompt).toBe('function');
    expect(typeof optionsArg.reporter?.onEvent).toBe('function');
  });

  it('accepts resume when stored descriptor matches the requested revision', async () => {
    // Arrange
    const input = descriptorInput('run-cli-resume', 'resume identity');
    const sealed = sealGraphDescriptor(input);
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const storedPath = join(runsRoot, input.run_id, 'descriptor.json');
    mkdirSync(join(runsRoot, input.run_id), { recursive: true });
    writeFileSync(storedPath, JSON.stringify(sealed));
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(input));

    // Act
    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    // Assert
    expect(process.exitCode).toBe(EXIT_CODES.OK);
    const [sealedArg] = mocks.runGraph.mock.calls[0] as [SealedGraphDescriptor];
    expect(sealedArg.descriptor_hash).toBe(sealed.descriptor_hash);
  });

  it('resumes a stored run whose descriptor uses when after OMC_GRAPH_WHEN is unset', async () => {
    // Arrange: the run was started with the switch on
    const input = {
      ...descriptorInput('run-cli-when-resume', 'resume with when'),
      nodes: [commandNode('start'), { ...commandNode('mid'), when: 'products.start.hasEvidence == 0' }, commandNode('term')],
      edges: [
        { id: 'e-start-mid', kind: 'fixed' as const, from: 'start', to: 'mid' },
        { id: 'e-mid-term', kind: 'fixed' as const, from: 'mid', to: 'term' },
      ],
    };
    process.env.OMC_GRAPH_WHEN = '1';
    let sealed: SealedGraphDescriptor;
    try {
      sealed = sealGraphDescriptor(input);
    } finally {
      delete process.env.OMC_GRAPH_WHEN;
    }
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    mkdirSync(join(runsRoot, input.run_id), { recursive: true });
    writeFileSync(join(runsRoot, input.run_id, 'descriptor.json'), JSON.stringify(sealed));
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(input));

    // Act: a new shell, the switch is unset
    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    // Assert
    expect(process.exitCode).toBe(EXIT_CODES.OK);
    expect(mocks.runGraph).toHaveBeenCalledTimes(1);
  });

  it('refuses a new run that uses when while OMC_GRAPH_WHEN is unset', async () => {
    const input = {
      ...descriptorInput('run-cli-when-new', 'new when run'),
      nodes: [commandNode('start'), { ...commandNode('mid'), when: 'products.start.hasEvidence == 0' }, commandNode('term')],
      edges: [
        { id: 'e-start-mid', kind: 'fixed' as const, from: 'start', to: 'mid' },
        { id: 'e-mid-term', kind: 'fixed' as const, from: 'mid', to: 'term' },
      ],
    };
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(input));
    delete process.env.OMC_GRAPH_WHEN;

    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.map((args) => args.join(' ')).join('\n')).toMatch(/OMC_GRAPH_WHEN=1/);
    expect(mocks.runGraph).not.toHaveBeenCalled();
  });

  it('fails with exit code 21 when stored revision differs from the user file', async () => {
    // Arrange
    const input = descriptorInput('run-cli-mismatch', 'first revision');
    const tampered = { ...input, goal: 'second revision' };
    const sealedStored = sealGraphDescriptor(input);
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const storedPath = join(runsRoot, input.run_id, 'descriptor.json');
    mkdirSync(join(runsRoot, input.run_id), { recursive: true });
    writeFileSync(storedPath, JSON.stringify(sealedStored));
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(tampered));

    // Act
    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    // Assert
    expect(process.exitCode).toBe(EXIT_CODES.DESCRIPTOR_MISMATCH);
    expect(errorSpy.mock.calls.map((args) => args.join(' ')).join('\n')).toMatch(
      /different revision/,
    );
    expect(mocks.runGraph).not.toHaveBeenCalled();
  });

  it('maps unmapped runtime crashes to exit code 70 with a [crash] message', async () => {
    // Arrange
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-crash', 'crash mapping')));
    mocks.runGraph.mockRejectedValueOnce(new Error('scheduler contract violated'));

    // Act
    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    // Assert
    expect(process.exitCode).toBe(70);
    const stderr = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(stderr).toContain('[crash]');
    expect(stderr).toContain('scheduler contract violated');
  });

  it('sends a human-ask question as its own human-ask event, with no approval correlation', async () => {
    // Arrange
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-ask', 'human-ask notify')));
    const fields = [{ name: 'env', type: 'enum' as const, required: true, values: ['staging', 'prod'] }];
    mocks.runGraph.mockImplementationOnce(async (sealed: SealedGraphDescriptor, options: RunOptions): Promise<RunResult> => {
      mkdirSync(join(runsRoot, sealed.run_id), { recursive: true });
      options.askPrompter?.open(
        {
          run_id: sealed.run_id,
          node_id: 'ask',
          activation_id: 'ask-act0',
          prompt_text: 'Deploy now?',
          fields,
          publish: [],
          timeout_ms: 60_000,
        },
        Date.now(),
      );
      await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
      return { terminal: 'succeeded', run_id: sealed.run_id, descriptor_hash: sealed.descriptor_hash, epoch: 1, exit_code: EXIT_CODES.OK };
    });

    // Act
    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    // Assert: a reply to an approval-request is recorded as an approval decision, so a question must not use that event.
    const [event, payload] = mocks.notify.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(event).toBe('human-ask');
    expect(payload).toMatchObject({ question: 'Deploy now?' });
    expect(payload).not.toHaveProperty('approval');
  });

  it('reports a clean nonzero failure for a missing descriptor file', async () => {
    // Arrange
    const missingPath = join(workDir, 'nope.json');

    // Act
    await parseCli(['run', missingPath]);

    // Assert
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.map((args) => args.join(' ')).join('\n')).toContain(
      missingPath,
    );
    expect(mocks.runGraph).not.toHaveBeenCalled();
  });

  it('passes --suspend-when-blocked to the runner and exits 22 when the run suspends', async () => {
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-suspend', 'suspend flag')));
    mocks.runGraph.mockImplementationOnce(async (sealed: SealedGraphDescriptor): Promise<RunResult> => ({
      terminal: 'suspended',
      run_id: sealed.run_id,
      descriptor_hash: sealed.descriptor_hash,
      epoch: 1,
      exit_code: 22,
    }));

    await parseCli(['run', fixturePath, '--runs-root', runsRoot, '--suspend-when-blocked']);

    expect(process.exitCode).toBe(22);
    const [, optionsArg] = mocks.runGraph.mock.calls[0] as [SealedGraphDescriptor, RunOptions];
    expect(optionsArg.suspendWhenBlocked).toBe(true);
  });

  it('sends a question with fenced prompt and fields, and no tmux pane, so a chat reply cannot reach a shell', async () => {
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-fence', 'question markdown')));
    const fields = [{ name: 'env_x', type: 'enum' as const, required: true, values: ['staging_a', 'prod*b'] }];
    mocks.notify.mockClear();
    mocks.runGraph.mockImplementationOnce(async (sealed: SealedGraphDescriptor, options: RunOptions): Promise<RunResult> => {
      mkdirSync(join(runsRoot, sealed.run_id), { recursive: true });
      options.askPrompter?.open(
        { ...askRequest(sealed.run_id, fields), prompt_text: 'Deploy_now *soon* ```x``` [y]' },
        Date.now(),
      );
      await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
      return { terminal: 'succeeded', run_id: sealed.run_id, descriptor_hash: sealed.descriptor_hash, epoch: 1, exit_code: EXIT_CODES.OK };
    });

    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    const [, payload] = mocks.notify.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(payload).toMatchObject({ tmuxPaneId: '', tmuxSession: '' });
    const message = payload.message as string;
    expect(message).toContain("```\nDeploy_now *soon* '''x''' [y]\n```");
    expect(message).toContain("```\n- env_x (enum, required: staging_a | prod*b)\n```");
    const answerCommand = `omc graph approvals answer run-cli-fence ask-act0 --runs-root ${runsRoot} --input answer.json`;
    expect(message).toContain(`Answer: \`${answerCommand}\``);
  });

  it('keeps both fences closed when the prompt is longer than the message budget', async () => {
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-long', 'long question')));
    mocks.notify.mockClear();
    mocks.runGraph.mockImplementationOnce(async (sealed: SealedGraphDescriptor, options: RunOptions): Promise<RunResult> => {
      mkdirSync(join(runsRoot, sealed.run_id), { recursive: true });
      options.askPrompter?.open({ ...askRequest(sealed.run_id), prompt_text: 'é'.repeat(4000) }, Date.now());
      await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
      return { terminal: 'succeeded', run_id: sealed.run_id, descriptor_hash: sealed.descriptor_hash, epoch: 1, exit_code: EXIT_CODES.OK };
    });

    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    const [, payload] = mocks.notify.mock.calls[0] as unknown as [string, Record<string, unknown>];
    const message = payload.message as string;
    expect(message.match(/```/g)).toHaveLength(4);
    expect(Buffer.byteLength(message, 'utf8')).toBeLessThan(2000);
  });

  it('records an answer from a JSON file with approvals answer, and refuses a file that is not JSON', async () => {
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    mkdirSync(join(runsRoot, 'run-cli-answer'), { recursive: true });
    const prompter = createHumanAskPrompter({ runsRoot, runId: 'run-cli-answer', projectRoot: workDir });
    prompter.open(askRequest('run-cli-answer'), Date.now());
    const answerPath = join(workDir, 'answer.json');
    writeFileSync(answerPath, JSON.stringify({ env: 'staging' }));
    const printed = await printedBy(() =>
      parseCli(['approvals', 'answer', 'run-cli-answer', 'ask-act0', '--input', answerPath, '--runs-root', runsRoot]),
    );
    expect(process.exitCode).toBeUndefined();
    expect(printed).toMatch(/Recorded answer for .*ask-act0.* \(run run-cli-answer\)/);
    expect(prompter.poll(askRequest('run-cli-answer'))).toEqual({ env: 'staging' });

    const badPath = join(workDir, 'bad.json');
    writeFileSync(badPath, '{not json');
    await parseCli(['approvals', 'answer', 'run-cli-answer', 'ask-act0', '--input', badPath, '--runs-root', runsRoot]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.map((args) => args.join(' ')).join('\n')).toContain('cannot read answer file');
  });

  it('lists the answer command for a pending question in approvals list', async () => {
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    mkdirSync(join(runsRoot, 'run-cli-list'), { recursive: true });
    createHumanAskPrompter({ runsRoot, runId: 'run-cli-list', projectRoot: workDir }).open(askRequest('run-cli-list'), Date.now());
    const printed = await printedBy(() => parseCli(['approvals', 'list', '--runs-root', runsRoot]));
    expect(printed).toContain(
      `  answer: omc graph approvals answer run-cli-list ask-act0 --runs-root ${runsRoot} --input answer.json`,
    );
  });

  it('copies published artifacts with artifacts --to and refuses to overwrite a file at the destination', async () => {
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    mkdirSync(join(runsRoot, 'run-cli-artifacts'), { recursive: true });
    createHumanAskPrompter({ runsRoot, runId: 'run-cli-artifacts', projectRoot: workDir }).open(
      askRequest('run-cli-artifacts', [{ name: 'report', type: 'filepath', required: true }], ['report']),
      Date.now(),
    );
    writeFileSync(join(workDir, 'report.txt'), 'published body');
    writeHumanAnswer({
      runsRoot,
      runId: 'run-cli-artifacts',
      activationId: 'ask-act0',
      input: { report: 'report.txt' },
      projectRoot: workDir,
    });
    const dest = join(workDir, 'copies');
    const printed = await printedBy(() => parseCli(['artifacts', 'run-cli-artifacts', '--runs-root', runsRoot, '--to', dest]));
    expect(process.exitCode).toBeUndefined();
    expect(printed).toContain(
      sha256Hex(Buffer.from('published body')),
    );
    const [copied] = readdirSync(dest);
    expect(readFileSync(join(dest, copied), 'utf8')).toBe('published body');

    writeFileSync(join(dest, copied), 'edited by the user');
    await parseCli(['artifacts', 'run-cli-artifacts', '--runs-root', runsRoot, '--to', dest]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dest, copied), 'utf8')).toBe('edited by the user');
  });

  it.runIf(process.platform === 'darwin')('accepts the actual Darwin backend as a supported confined runtime platform', async () => {
    const runsRoot = join(workDir, '.omc', 'graph-runs');
    const fixturePath = join(workDir, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-darwin', 'darwin support')));
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');

    try {
      await parseCli(['run', fixturePath, '--runs-root', runsRoot]);
    } finally {
      platform.mockRestore();
    }

    expect(process.exitCode).toBe(EXIT_CODES.OK);
    expect(mocks.runGraph).toHaveBeenCalledOnce();
    expect(existsSync(runsRoot)).toBe(true);
  });
});

describe('graphCommand target wiring', () => {
  let base: string;
  let repo: string;
  let previousExitCode: typeof process.exitCode;
  let previousSwitch: string | undefined;

  beforeEach(() => {
    base = mkdtempSync(join(realpathSync(homedir()), 'omc-cli-graph-target-'));
    repo = join(base, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'hello.txt'), 'committed\n');
    execFileSync('git', ['add', 'hello.txt'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], {
      cwd: repo,
    });
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    previousSwitch = process.env.OMC_GRAPH_TARGETS;
    process.env.OMC_GRAPH_TARGETS = '1';
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    mocks.runGraph.mockReset();
    mocks.runGraph.mockImplementation(async (sealed: SealedGraphDescriptor): Promise<RunResult> => ({
      terminal: 'succeeded',
      run_id: sealed.run_id,
      descriptor_hash: sealed.descriptor_hash,
      epoch: 1,
      exit_code: EXIT_CODES.OK,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = previousExitCode;
    if (previousSwitch === undefined) delete process.env.OMC_GRAPH_TARGETS;
    else process.env.OMC_GRAPH_TARGETS = previousSwitch;
    rmSync(base, { recursive: true, force: true });
  });

  async function parseCli(argv: readonly string[]): Promise<void> {
    await graphCommand().parseAsync([...argv], { from: 'user' });
  }

  it('refuses the target commands without OMC_GRAPH_TARGETS=1', async () => {
    delete process.env.OMC_GRAPH_TARGETS;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await parseCli(['target', 'list']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.join(' ')).toContain('OMC_GRAPH_TARGETS=1');
  });

  it('runs a descriptor with --target on the committed revision, binding both executors to its workspace', async () => {
    await parseCli(['target', 'add', 'box', '--kind', 'docker', '--image', 'img:1']);
    const runsRoot = join(repo, '.omc', 'graph-runs');
    const fixturePath = join(base, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-target', 'CLI target')));

    await parseCli(['run', fixturePath, '--runs-root', runsRoot, '--target', 'box']);

    expect(process.exitCode).toBe(EXIT_CODES.OK);
    expect(mocks.runGraph).toHaveBeenCalledTimes(1);
    const [, optionsArg] = mocks.runGraph.mock.calls[0] as [SealedGraphDescriptor, RunOptions];
    const [commandExecutor, agentExecutor] = optionsArg.executors as unknown as Array<Record<string, unknown>>;
    const revision = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const workspace = join(runsRoot, 'run-cli-target', `workspace-${revision}`);
    expect(existsSync(join(workspace, 'hello.txt'))).toBe(true);
    expect((commandExecutor!.target as { name: string }).name).toBe('box');
    expect(agentExecutor!.cwd).toBe(workspace);
  });

  it('refuses a run with --target without OMC_GRAPH_TARGETS=1 and starts nothing', async () => {
    await parseCli(['target', 'add', 'box', '--kind', 'docker', '--image', 'img:1']);
    delete process.env.OMC_GRAPH_TARGETS;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixturePath = join(base, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-off', 'CLI off')));

    await parseCli(['run', fixturePath, '--runs-root', join(repo, '.omc', 'graph-runs'), '--target', 'box']);

    expect(process.exitCode).toBe(1);
    expect(mocks.runGraph).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.join(' ')).toContain('OMC_GRAPH_TARGETS=1');
  });

  it('refuses to resume a run started on a target when --target is left out', async () => {
    await parseCli(['target', 'add', 'box', '--kind', 'docker', '--image', 'img:1']);
    const runsRoot = join(repo, '.omc', 'graph-runs');
    const fixturePath = join(base, 'descriptor.json');
    writeFileSync(fixturePath, JSON.stringify(descriptorInput('run-cli-resume', 'CLI resume')));
    await parseCli(['run', fixturePath, '--runs-root', runsRoot, '--target', 'box']);
    expect(mocks.runGraph).toHaveBeenCalledTimes(1);
    process.exitCode = undefined;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await parseCli(['run', fixturePath, '--runs-root', runsRoot]);

    expect(process.exitCode).toBe(1);
    expect(mocks.runGraph).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls.join(' ')).toContain('was started on graph target "box"');
  });
});
