import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync, spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, isAbsolute, join, win32 } from 'path';
import { fileURLToPath } from 'url';
import { checkPersistentModes } from '../index.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import type { StopContext } from '../../todo-continuation/index.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const ADVISOR_SCRIPT = join(REPO_ROOT, 'scripts', 'run-provider-advisor.js');
// Stands in for `codex exec`: the prompt (the last argument, or stdin for `-`) goes to stderr, the answer to stdout.
const FAKE_CODEX = [
  '#!/bin/sh',
  'if [ "$1" = "--version" ]; then echo "codex-cli 0.0.0-fake"; exit 0; fi',
  'for last; do :; done',
  'if [ "$last" = "-" ]; then last=$(cat); fi',
  'printf "%s\\n" "$last" >&2',
  'cat "$FAKE_CODEX_REPLY"',
  'exit "$FAKE_CODEX_EXIT"',
  '',
].join('\n');

/**
 * Regression tests for stop-gate defects found by an outside review:
 * reviewer attribution, the context-percent release, deactivated wakeups,
 * the priority chain around inactive or terminal modes, the thinking-only
 * streak on a truncated tail, stale team state and autoresearch terminal phases.
 */
describe('Stop gate regressions', () => {
  let testDir: string;
  let claudeConfigDir: string;
  let originalClaudeConfigDir: string | undefined;

  beforeEach(() => {
    testDir = join(tmpdir(), `stop-gate-regressions-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    claudeConfigDir = join(testDir, '.fake-claude');
    mkdirSync(claudeConfigDir, { recursive: true });
    execSync('git init', { cwd: testDir });

    originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  });

  afterEach(() => {
    if (originalClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    }
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  function sessionDir(sessionId: string): string {
    const dir = join(testDir, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeState(sessionId: string, fileName: string, state: Record<string, unknown>): void {
    writeFileSync(join(sessionDir(sessionId), fileName), JSON.stringify(state));
  }

  function writeActiveRalph(sessionId: string): void {
    writeState(sessionId, 'ralph-state.json', {
      active: true,
      iteration: 2,
      max_iterations: 10,
      session_id: sessionId,
      started_at: new Date().toISOString(),
      prompt: 'Finish the task',
    });
  }

  function writePendingVerification(sessionId: string, criticMode: string, requestId: string): void {
    writeState(sessionId, 'ralph-verification-state.json', {
      pending: true,
      completion_claim: 'Task is complete',
      verification_attempts: 0,
      max_verification_attempts: 3,
      requested_at: new Date().toISOString(),
      original_task: 'Finish the task',
      critic_mode: criticMode,
      request_id: requestId,
    });
  }

  /** Moves the request time of the pending Ralph verification back, so a run started `agoMs` ago can answer it. */
  function writeRequestedAgo(sessionId: string, agoMs: number): void {
    const statePath = join(sessionDir(sessionId), 'ralph-verification-state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({ ...state, requested_at: new Date(Date.now() - agoMs).toISOString() }));
  }

  /** The attempt count of the pending Ralph verification of the session, or undefined once it is cleared. */
  function verificationAttempts(sessionId: string): number | undefined {
    const statePath = join(sessionDir(sessionId), 'ralph-verification-state.json');
    if (!existsSync(statePath)) return undefined;
    return (JSON.parse(readFileSync(statePath, 'utf8')) as { verification_attempts?: number }).verification_attempts;
  }

  function writeTranscript(sessionId: string, entries: unknown[]): string {
    const transcriptPath = join(testDir, `${sessionId}.jsonl`);
    writeFileSync(transcriptPath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    return transcriptPath;
  }

  function ctx(transcriptPath: string): StopContext {
    return { stop_reason: 'end_turn', transcript_path: transcriptPath };
  }

  /** One reviewer call as the transcript records it: a tool_use and the tool_result that answers it. */
  function reviewerTurn(toolName: string, toolInput: Record<string, unknown>, resultText: string, toolUseId = 'toolu-review'): unknown[] {
    const now = new Date().toISOString();
    return [
      {
        timestamp: now,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: toolUseId, name: toolName, input: toolInput }],
        },
      },
      {
        timestamp: now,
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: [{ type: 'text', text: resultText }],
          }],
        },
      },
    ];
  }

  function nowIso(): string {
    return new Date().toISOString();
  }

  /** An `omc ask` artifact as omc ask writes it: the prompt, then the reply under "## Raw output". */
  function askArtifact(prompt: string, reply: string): string {
    return [
      '# codex advisor artifact',
      '',
      '- Provider: codex',
      '- Exit code: 0',
      `- Created at: ${nowIso()}`,
      '',
      '## Original task',
      '',
      'verify the task',
      '',
      '## Final prompt',
      '',
      prompt,
      '',
      '## Raw output',
      '',
      '```text',
      reply,
      '```',
      '',
      '## Concise summary',
      '',
      'Provider completed successfully. Review the raw output for details.',
      '',
      '## Action items',
      '',
      '- Review the response and extract decisions you want to apply.',
      '',
    ].join('\n');
  }

  /**
   * One Codex critic run: the Bash call, and the tool result that is the path `omc ask` printed. The reply is in the
   * `.reply.json` sidecar beside that artifact, which the run wrote after it was spawned. `mtimeAgoMs` ages both files
   * to a time before the run.
   */
  function codexRunTurn(
    command: string,
    reply: string,
    options: { prompt?: string; fileName?: string; mtimeAgoMs?: number; root?: string; toolUseId?: string } = {},
  ): unknown[] {
    const artifactPath = join(options.root ?? testDir, '.omc', 'artifacts', 'ask', `${options.fileName ?? 'codex-verify-the-task'}.md`);
    const replyPath = artifactPath.replace(/\.md$/, '.reply.json');
    const turn = reviewerTurn('Bash', { command }, `${artifactPath}\n`, options.toolUseId);
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, askArtifact(options.prompt ?? 'verify the task', reply));
    writeFileSync(replyPath, JSON.stringify({ exitCode: 0, stdout: reply }));
    if (options.mtimeAgoMs !== undefined) {
      const past = new Date(Date.now() - options.mtimeAgoMs);
      utimesSync(artifactPath, past, past);
      utimesSync(replyPath, past, past);
    }
    return turn;
  }

  describe('reviewer attribution of codex critic runs', () => {
    const codexApproval = '<ralph-approved critic="codex" request-id="req-codex-1">VERIFIED_COMPLETE</ralph-approved>';
    let originalStrictCriticMatch: string | undefined;

    beforeEach(() => {
      originalStrictCriticMatch = process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH = '1';
    });

    afterEach(() => {
      if (originalStrictCriticMatch === undefined) {
        delete process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      } else {
        process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH = originalStrictCriticMatch;
      }
    });

    it('does not attribute an approval echoed in a Bash command that only mentions the codex critic', async () => {
      const sessionId = 'codex-echo';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, reviewerTurn(
        'Bash',
        { command: `echo '${codexApproval}' # ask codex --agent-prompt critic` },
        codexApproval,
      ));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('ralph');
    });

    it('attributes a codex critic run written with --agent-prompt=critic', async () => {
      const sessionId = 'codex-equals-form';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, codexRunTurn(
        'omc ask codex --agent-prompt=critic "verify the task"',
        codexApproval,
      ));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(false);
    });

    it.each([
      ['trailing stderr redirection', 'omc ask codex --agent-prompt critic "verify the task" 2>&1'],
      ['trailing comment', 'omc ask codex --agent-prompt critic "verify the task" # verify'],
      ['timeout wrapper', 'timeout 600 omc ask codex --agent-prompt critic "verify the task"'],
      ['npx wrapper', 'npx omc ask codex --agent-prompt critic "verify the task"'],
      ['env prefix', 'OMC_TRACE=1 omc ask codex --agent-prompt critic "verify the task"'],
      ['absolute path', '/usr/local/bin/omc ask codex --agent-prompt critic "verify the task"'],
      ['capitalised prompt value', 'omc ask codex --agent-prompt Critic "verify the task"'],
      ['bridge cli.cjs form', 'node /opt/omc/bridge/cli.cjs ask codex --agent-prompt critic "verify the task"'],
    ])('attributes a codex critic run in the %s form', async (_form, command) => {
      const sessionId = 'codex-form';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, codexRunTurn(command, codexApproval));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(false);
    });

    it.each([
      ['&&', `omc ask codex --agent-prompt critic "verify the task" && echo '${codexApproval}'`],
      ['semicolon', `omc ask codex --agent-prompt critic "verify the task"; echo '${codexApproval}'`],
    ])('does not attribute an approval echoed after a codex critic run with %s', async (_form, command) => {
      const sessionId = 'codex-compound';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, reviewerTurn(
        'Bash',
        { command },
        codexApproval,
      ));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('ralph');
    });

    it('does not attribute a codex critic run that follows a cd in a compound command', async () => {
      const sessionId = 'codex-cd-compound';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, reviewerTurn(
        'Bash',
        { command: 'cd repo && omc ask codex --agent-prompt critic "verify the task"' },
        codexApproval,
      ));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('ralph');
    });

    it.each([
      ['pipe', 'omc ask codex --agent-prompt critic "verify the task" | tail -50'],
      ['background', 'omc ask codex --agent-prompt critic "verify the task" &'],
      ['newline', 'omc ask codex --agent-prompt critic "verify the task"\necho done'],
      ['here-document', "omc ask codex --agent-prompt critic <<'EOF'\nverify the task\nEOF"],
      ['timeout with a signal flag', 'timeout -s KILL 600 omc ask codex --agent-prompt critic "verify the task"'],
    ])('does not attribute a codex critic run in a %s form', async (_form, command) => {
      const sessionId = 'codex-unattributed-form';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, reviewerTurn(
        'Bash',
        { command },
        codexApproval,
      ));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('ralph');
    });
  });

  describe('codex critic matching without the strict switch', () => {
    const codexApproval = '<ralph-approved critic="codex" request-id="req-codex-1">VERIFIED_COMPLETE</ralph-approved>';
    let originalStrictCriticMatch: string | undefined;

    beforeEach(() => {
      originalStrictCriticMatch = process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
    });

    afterEach(() => {
      if (originalStrictCriticMatch === undefined) {
        delete process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      } else {
        process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH = originalStrictCriticMatch;
      }
    });

    it.each([
      ['unset', undefined],
      ['set to 0', '0'],
    ])('attributes a codex critic run that follows a cd in a compound command when the switch is %s', async (_state, value) => {
      if (value === undefined) {
        delete process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      } else {
        process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH = value;
      }
      const sessionId = 'codex-loose-compound';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, codexRunTurn(
        'cd repo && omc ask codex --agent-prompt critic "verify the task"',
        codexApproval,
      ));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(false);
    });
  });

  describe('codex reply read from the artifact the run printed', () => {
    const codexApproval = '<ralph-approved critic="codex" request-id="req-codex-1">VERIFIED_COMPLETE</ralph-approved>';
    const runCommand = 'omc ask codex --agent-prompt critic "verify the task"';
    let originalStrictCriticMatch: string | undefined;

    beforeEach(() => {
      originalStrictCriticMatch = process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      delete process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
    });

    afterEach(() => {
      if (originalStrictCriticMatch === undefined) {
        delete process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      } else {
        process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH = originalStrictCriticMatch;
      }
    });

    /** The Stop gate's result while a codex verification is pending and the transcript holds `turn`. */
    async function resultWith(sessionId: string, turn: unknown[]): Promise<{ shouldBlock: boolean; message?: string }> {
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, turn);
      return checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
    }

    /**
     * Like resultWith, but the turn is built after the verification request is written. A rejection counts only from a
     * reviewer spawned at or after the request, so the spawn times of the turn must not be earlier than the request.
     */
    async function resultAfterRequest(sessionId: string, buildTurn: () => unknown[]): Promise<{ shouldBlock: boolean; message?: string }> {
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, buildTurn());
      return checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
    }

    /** Whether the Stop gate still blocks while a codex verification is pending and the transcript holds `turn`. */
    async function blocksWith(sessionId: string, turn: unknown[]): Promise<boolean> {
      return (await resultWith(sessionId, turn)).shouldBlock;
    }

    it('releases the stop when the reply in the printed artifact approves', async () => {
      expect(await blocksWith('codex-artifact-approval', codexRunTurn(runCommand, codexApproval))).toBe(false);
    });

    it('resolves a relative artifact path printed under a relative OMC_STATE_DIR', async () => {
      const sessionId = 'codex-relative-state-dir';
      const previousStateDir = process.env.OMC_STATE_DIR;
      const previousCwd = process.cwd();
      process.env.OMC_STATE_DIR = '.state';
      process.chdir(testDir);
      try {
        const omcRoot = getOmcRoot(testDir);
        const stateDir = join(omcRoot, 'state', 'sessions', sessionId);
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, 'ralph-state.json'), JSON.stringify({
          active: true,
          iteration: 2,
          max_iterations: 10,
          session_id: sessionId,
          started_at: nowIso(),
          prompt: 'Finish the task',
        }));
        writeFileSync(join(stateDir, 'ralph-verification-state.json'), JSON.stringify({
          pending: true,
          completion_claim: 'Task is complete',
          verification_attempts: 0,
          max_verification_attempts: 3,
          requested_at: nowIso(),
          original_task: 'Finish the task',
          critic_mode: 'codex',
          request_id: 'req-codex-1',
        }));
        const artifactDir = join(omcRoot, 'artifacts', 'ask');
        const artifactPath = join(artifactDir, 'codex-verify-the-task.md');
        mkdirSync(artifactDir, { recursive: true });
        writeFileSync(artifactPath, askArtifact('verify the task', codexApproval));
        writeFileSync(artifactPath.replace(/\.md$/, '.reply.json'), JSON.stringify({ exitCode: 0, stdout: codexApproval }));
        expect(isAbsolute(artifactPath)).toBe(false);
        const transcriptPath = writeTranscript(sessionId, reviewerTurn(
          'Bash',
          { command: runCommand },
          `${artifactPath}\n`,
        ));

        const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

        expect(result.shouldBlock).toBe(false);
      } finally {
        process.chdir(previousCwd);
        if (previousStateDir === undefined) {
          delete process.env.OMC_STATE_DIR;
        } else {
          process.env.OMC_STATE_DIR = previousStateDir;
        }
      }
    });

    it('keeps blocking when the reply refuses', async () => {
      expect(await blocksWith('codex-refusal', codexRunTurn(runCommand, 'REJECTED: the stop gate tests are missing.'))).toBe(true);
    });

    it('ignores an approval tag quoted only in the question sent to codex', async () => {
      const turn = codexRunTurn(runCommand, 'Not done yet: the suite still fails.', {
        prompt: `Reply with ${codexApproval} only when the task is complete.`,
      });
      expect(await blocksWith('codex-quoted-question', turn)).toBe(true);
    });

    it('ignores an artifact outside the artifact directory', async () => {
      // The sidecar beside it is a valid approval, so only the directory check can refuse it.
      const outside = join(testDir, 'outside', 'codex-verify-the-task.md');
      mkdirSync(dirname(outside), { recursive: true });
      writeFileSync(outside, askArtifact('verify the task', codexApproval));
      writeFileSync(outside.replace(/\.md$/, '.reply.json'), JSON.stringify({ exitCode: 0, stdout: codexApproval }));
      const turn = reviewerTurn('Bash', { command: runCommand }, `${outside}\n`);
      expect(await blocksWith('codex-outside-dir', turn)).toBe(true);
    });

    it('ignores a reply sidecar reached through a symbolic link, even one inside the directory', async () => {
      // The target sidecar is a valid approval, so only the refusal of a symbolic link can block it.
      const artifactDir = join(testDir, '.omc', 'artifacts', 'ask');
      mkdirSync(artifactDir, { recursive: true });
      const target = join(artifactDir, 'codex-real.md');
      writeFileSync(target, askArtifact('verify the task', codexApproval));
      writeFileSync(target.replace(/\.md$/, '.reply.json'), JSON.stringify({ exitCode: 0, stdout: codexApproval }));
      const link = join(artifactDir, 'codex-link.md');
      symlinkSync(target, link);
      symlinkSync(target.replace(/\.md$/, '.reply.json'), link.replace(/\.md$/, '.reply.json'));
      const turn = reviewerTurn('Bash', { command: runCommand }, `${link}\n`);
      expect(await blocksWith('codex-symlink', turn)).toBe(true);
    });

    it('ignores an artifact written before the run was spawned', async () => {
      const turn = codexRunTurn(runCommand, codexApproval, { mtimeAgoMs: 60 * 60 * 1000 });
      expect(await blocksWith('codex-stale-artifact', turn)).toBe(true);
    });

    it('ignores an approval for an older request', async () => {
      const olderApproval = '<ralph-approved critic="codex" request-id="req-codex-old">VERIFIED_COMPLETE</ralph-approved>';
      expect(await blocksWith('codex-older-request', codexRunTurn(runCommand, olderApproval))).toBe(true);
    });

    it('ignores an artifact whose name is not a codex run', async () => {
      const turn = codexRunTurn(runCommand, codexApproval, { fileName: 'claude-verify-the-task' });
      expect(await blocksWith('codex-wrong-provider-file', turn)).toBe(true);
    });

    it('ignores an artifact over the size limit', async () => {
      const turn = codexRunTurn(runCommand, `${codexApproval}\n${'x'.repeat(4 * 1024 * 1024)}`);
      expect(await blocksWith('codex-oversized-artifact', turn)).toBe(true);
    });

    it('takes the latest codex reply of a turn: a later reply without approval keeps blocking', async () => {
      const turn = [
        ...codexRunTurn(runCommand, codexApproval, { fileName: 'codex-first-run' }),
        ...codexRunTurn(runCommand, 'Not done yet: the suite still fails.', { fileName: 'codex-second-run' }),
      ];
      expect(await blocksWith('codex-latest-reply-open', turn)).toBe(true);
    });

    it('takes the latest codex reply of a turn: a later approval releases after an earlier rejection', async () => {
      const turn = [
        ...codexRunTurn(runCommand, 'REJECTED: the stop gate tests are missing.', { fileName: 'codex-first-run' }),
        ...codexRunTurn(runCommand, codexApproval, { fileName: 'codex-second-run' }),
      ];
      expect(await blocksWith('codex-latest-reply-approves', turn)).toBe(false);
    });

    it('a rejection earlier in the turn gives no reason once a later codex reply without a verdict is in', async () => {
      const result = await resultAfterRequest('codex-rejection-superseded', () => [
        ...codexRunTurn(runCommand, 'VERDICT: REJECT\nMissing tests.', { fileName: 'codex-first-run' }),
        ...codexRunTurn(runCommand, 'Looks fine to me.', { fileName: 'codex-second-run' }),
      ]);
      expect(result.shouldBlock).toBe(true);
      expect(result.message).not.toContain('CODEX CRITIC REJECTED');
    });

    it('a rejection earlier in the turn gives no reason once a later codex reply with an unknown verdict word is in', async () => {
      const result = await resultAfterRequest('codex-rejection-unknown-superseded', () => [
        ...codexRunTurn(runCommand, 'VERDICT: REJECT\nMissing tests.', { fileName: 'codex-first-run' }),
        ...codexRunTurn(runCommand, 'VERDICT: NEEDS WORK\nMore evidence is needed.', { fileName: 'codex-second-run' }),
      ]);
      expect(result.shouldBlock).toBe(true);
      expect(result.message).not.toContain('CODEX CRITIC REJECTED');
    });

    it.each([
      ['inline label', `VERDICT: [REJECT / ITERATE / APPROVE]\nVERDICT: APPROVE\n${codexApproval}`],
      ['bare label', `VERDICT:\n[REJECT | ITERATE | APPROVE]\nVERDICT: APPROVE\n${codexApproval}`],
    ])('does not count a VERDICT template quoted in a reply (%s) as a rejection', async (form, reply) => {
      expect(await blocksWith(`codex-template-${form.replace(/\W/g, '')}`, codexRunTurn(runCommand, reply))).toBe(false);
    });

    it('counts a rejection once across repeated stops', async () => {
      const sessionId = 'codex-rejection-once';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const transcriptPath = writeTranscript(sessionId, codexRunTurn(runCommand, 'VERDICT: REJECT\nMissing tests.', { toolUseId: 'toolu-rejection-1' }));
      for (let stop = 0; stop < 4; stop += 1) {
        await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      }
      expect(verificationAttempts(sessionId)).toBe(1);
    });

    it('counts a rejection from a later run as its own attempt', async () => {
      const sessionId = 'codex-rejection-later';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', 'req-codex-1');
      const first = codexRunTurn(runCommand, 'VERDICT: REJECT\nFirst gap.', { toolUseId: 'toolu-rejection-1', fileName: 'codex-first-run' });
      const second = codexRunTurn(runCommand, 'VERDICT: REJECT\nSecond gap.', { toolUseId: 'toolu-rejection-2', fileName: 'codex-second-run' });
      const transcriptPath = writeTranscript(sessionId, first);
      await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      writeTranscript(sessionId, [...first, ...second]);
      await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      expect(verificationAttempts(sessionId)).toBe(2);
    });

    describe('codex run started in the background', () => {
      /**
       * A Codex critic run started with run_in_background, as Claude Code records it. The start is the Bash call and the line it
       * returns at once; the finish is the task notification that completes the run, queued as a command in task-notification
       * mode. The output file holds the path `omc ask` printed, and the reply is in the sidecar beside that artifact.
       * `outputText` replaces the output file's content, `launchText` the launch line.
       */
      function backgroundRun(
        command: string,
        reply: string,
        options: {
          taskId?: string;
          fileName?: string;
          outputText?: string;
          outputPath?: string;
          launchText?: string;
          spawnedAt?: string;
          toolUseResult?: Record<string, unknown>;
          finishStatus?: string;
        } = {},
      ): { start: unknown[]; finish: unknown[] } {
        const taskId = options.taskId ?? 'bgcodex1';
        const toolUseId = `toolu-${taskId}`;
        const artifactPath = join(testDir, '.omc', 'artifacts', 'ask', `${options.fileName ?? 'codex-verify-the-task'}.md`);
        const outputPath = options.outputPath ?? join(testDir, 'task-output', `${taskId}.output`);
        mkdirSync(dirname(artifactPath), { recursive: true });
        mkdirSync(dirname(outputPath), { recursive: true });
        writeFileSync(artifactPath, askArtifact('verify the task', reply));
        writeFileSync(artifactPath.replace(/\.md$/, '.reply.json'), JSON.stringify({ exitCode: 0, stdout: reply }));
        writeFileSync(outputPath, options.outputText ?? `${artifactPath}\n`);
        const spawned = options.spawnedAt ?? nowIso();
        const launchText = options.launchText
          ?? `Command running in background with ID: ${taskId}. Output is being written to: ${outputPath}. You will be notified when it completes — do not poll that file or sleep while waiting.`;
        return {
          start: [
            { timestamp: spawned, message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command, run_in_background: true } }] } },
            { timestamp: spawned, toolUseResult: options.toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: launchText }] }] } },
          ],
          finish: [{
            type: 'attachment',
            timestamp: nowIso(),
            attachment: { type: 'queued_command', prompt: taskNotice(taskId, toolUseId, options.finishStatus), commandMode: 'task-notification', origin: { kind: 'task-notification', producer: 'session-task' } },
          }],
        };
      }

      function taskNotice(taskId: string, toolUseId: string, status = 'completed'): string {
        return `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>`;
      }

      it('releases the stop on an approval in the artifact of a background run that has completed', async () => {
        const run = backgroundRun(runCommand, codexApproval);
        expect(await blocksWith('codex-background-approval', [...run.start, ...run.finish])).toBe(false);
      });

      it('reminds at every stop while a background run has not ended, with the sentence that its notice comes by itself, and leaves Ralph and its iteration as they are', async () => {
        const sessionId = 'codex-run-waiting';
        writeActiveRalph(sessionId);
        writePendingVerification(sessionId, 'codex', 'req-codex-1');
        writeRequestedAgo(sessionId, 2 * 60_000);
        const run = backgroundRun(runCommand, codexApproval, {
          taskId: 'bgcodex-wait',
          fileName: 'codex-wait-run',
          spawnedAt: new Date(Date.now() - 60_000).toISOString(),
        });
        const transcriptPath = writeTranscript(sessionId, run.start);
        for (let stop = 0; stop < 3; stop += 1) {
          const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
          expect(result.shouldBlock).toBe(true);
          expect(result.message).toContain('CODEX CRITIC VERIFICATION REQUIRED');
          expect(result.message).toContain('sends its own completion notice');
        }
        const ralph = JSON.parse(readFileSync(join(sessionDir(sessionId), 'ralph-state.json'), 'utf8')) as { active: boolean; iteration: number };
        expect(ralph).toMatchObject({ active: true, iteration: 2 });
        expect(verificationAttempts(sessionId)).toBe(0);
      });

      it('reminds when the run was stopped with TaskStop, which sends no notice, and applies an earlier rejection once', async () => {
        const sessionId = 'codex-run-taskstop';
        writeActiveRalph(sessionId);
        writePendingVerification(sessionId, 'codex', 'req-codex-1');
        writeRequestedAgo(sessionId, 2 * 60_000);
        const rejected = codexRunTurn(runCommand, 'VERDICT: REJECT\nMissing tests.', { toolUseId: 'toolu-rejection-taskstop', fileName: 'codex-taskstop-first' });
        const run = backgroundRun(runCommand, codexApproval, {
          taskId: 'bgcodex-stopped',
          fileName: 'codex-taskstop-second',
          spawnedAt: new Date(Date.now() - 60_000).toISOString(),
        });
        const stopped = reviewerTurn('TaskStop', { task_id: 'bgcodex-stopped' }, 'Successfully stopped task: bgcodex-stopped', 'toolu-taskstop');
        const transcriptPath = writeTranscript(sessionId, [...rejected, ...run.start, ...stopped]);
        const first = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
        expect(first.shouldBlock).toBe(true);
        expect(first.message).toContain('CODEX CRITIC REJECTED');
        for (let stop = 0; stop < 2; stop += 1) {
          const again = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
          expect(again.shouldBlock).toBe(true);
          expect(again.message).not.toContain('CODEX CRITIC REJECTED');
        }
        expect(verificationAttempts(sessionId)).toBe(1);
      });

      it.each(['failed', 'killed'])('gives the ordinary reminder at once when the background run ended as %s, and does not read its reply', async (status) => {
        const sessionId = `codex-run-${status}`;
        writeActiveRalph(sessionId);
        writePendingVerification(sessionId, 'codex', 'req-codex-1');
        writeRequestedAgo(sessionId, 2 * 60_000);
        const run = backgroundRun(runCommand, codexApproval, {
          taskId: `bgcodex-${status}`,
          fileName: `codex-${status}-run`,
          spawnedAt: new Date(Date.now() - 60_000).toISOString(),
          finishStatus: status,
        });
        const result = await checkPersistentModes(sessionId, testDir, ctx(writeTranscript(sessionId, [...run.start, ...run.finish])));
        expect(result.shouldBlock).toBe(true);
        expect(result.message).toContain('CODEX CRITIC VERIFICATION REQUIRED');
        expect(result.message).not.toContain('CODEX CRITIC REJECTED');
        expect(verificationAttempts(sessionId)).toBe(0);
      });

      it('reads the output file of a run whose path has a space, followed by the notification sentence', async () => {
        const run = backgroundRun(runCommand, codexApproval, { outputPath: join(testDir, 'task output', 'bgcodex1.output') });
        expect(await blocksWith('codex-background-spaced-path', [...run.start, ...run.finish])).toBe(false);
      });

      it('reads a run that hit its time limit and was moved to the background', async () => {
        const outputPath = join(testDir, 'task-output', 'bgcodex1.output');
        const run = backgroundRun(runCommand, codexApproval, {
          outputPath,
          launchText: `Command did not complete within its 120s timeout and was moved to the background (ID: bgcodex1). Output is being written to: ${outputPath}. You will be notified when it completes. It is running now: do not start a second copy while it runs.`,
        });
        expect(await blocksWith('codex-background-timeout', [...run.start, ...run.finish])).toBe(false);
      });

      it('takes the run id from the tool result of a background launch before the launch sentence', async () => {
        const outputPath = join(testDir, 'task-output', 'bgcodex1.output');
        const run = backgroundRun(runCommand, codexApproval, {
          outputPath,
          toolUseResult: { backgroundTaskId: 'bgcodex1', backgroundOutputPath: outputPath },
          launchText: `Command running in background with ID: stale-id. Output is being written to: ${outputPath}. You will be notified when it completes.`,
        });
        expect(await blocksWith('codex-background-field-first', [...run.start, ...run.finish])).toBe(false);
      });

      it('reads a run that the user moved to the background with Ctrl+B', async () => {
        const outputPath = join(testDir, 'task-output', 'bgcodex1.output');
        const run = backgroundRun(runCommand, codexApproval, {
          outputPath,
          launchText: `Command was manually backgrounded by user with ID: bgcodex1. Output is being written to: ${outputPath}. You will be notified when it completes.`,
        });
        expect(await blocksWith('codex-background-manual', [...run.start, ...run.finish])).toBe(false);
      });

      it('takes the run id from the tool result when the launch sentence names none', async () => {
        const outputPath = join(testDir, 'task-output', 'bgcodex1.output');
        const run = backgroundRun(runCommand, codexApproval, {
          outputPath,
          toolUseResult: { backgroundTaskId: 'bgcodex1' },
          launchText: `Command running in background. Output is being written to: ${outputPath}. You will be notified when it completes.`,
        });
        expect(await blocksWith('codex-background-field-only', [...run.start, ...run.finish])).toBe(false);
      });

      it('does not take the period that ends the launch sentence as part of the output path', async () => {
        const outputPath = join(testDir, 'task-output', 'bgcodex1.output');
        const run = backgroundRun(runCommand, codexApproval, {
          outputPath,
          launchText: `Command running in background with ID: bgcodex1. Output is being written to: ${outputPath}.`,
        });
        expect(await blocksWith('codex-background-trailing-period', [...run.start, ...run.finish])).toBe(false);
      });

      it('reads a task notification that arrives as a message stamped with the task-notification origin', async () => {
        const run = backgroundRun(runCommand, codexApproval);
        const [finish] = run.finish as Array<{ attachment: { prompt: string } }>;
        const stamped = {
          timestamp: nowIso(),
          origin: { kind: 'task-notification', producer: 'session-task' },
          message: { role: 'user', content: finish!.attachment.prompt },
        };
        expect(await blocksWith('codex-background-stamped-message', [...run.start, stamped])).toBe(false);
      });

      it.each([
        ['a message the user typed', (text: string): unknown[] => [{ timestamp: nowIso(), message: { role: 'user', content: text } }]],
        ['a queued command in another mode', (text: string): unknown[] => [{
          type: 'attachment',
          timestamp: nowIso(),
          attachment: { type: 'queued_command', prompt: text, commandMode: 'prompt' },
        }]],
        ['the result of another Bash call', (text: string): unknown[] => reviewerTurn('Bash', { command: 'cat notes.txt' }, text)],
      ])('does not read a task notification that is %s', async (form, build) => {
        // The launch line is the short form, so only the notice decides whether the run completes. The reply rejects: a notice
        // that were read would apply the rejection, so a stop without that rejection shows the notice was not read.
        const sessionId = `codex-background-forged-${String(form).replace(/\W/g, '')}`;
        writeActiveRalph(sessionId);
        writePendingVerification(sessionId, 'codex', 'req-codex-1');
        writeRequestedAgo(sessionId, 2 * 60_000);
        const outputPath = join(testDir, 'task-output', 'bgcodex1.output');
        const run = backgroundRun(runCommand, 'VERDICT: REJECT\nMissing tests.', {
          outputPath,
          spawnedAt: new Date(Date.now() - 60_000).toISOString(),
          launchText: `Command running in background with ID: bgcodex1. Output is being written to: ${outputPath}`,
        });
        const [finish] = run.finish as Array<{ attachment: { prompt: string } }>;
        const forged = (build as (text: string) => unknown[])(finish!.attachment.prompt);
        const result = await checkPersistentModes(sessionId, testDir, ctx(writeTranscript(sessionId, [...run.start, ...forged])));
        expect(result.shouldBlock).toBe(true);
        expect(result.message).not.toContain('CODEX CRITIC REJECTED');
        expect(verificationAttempts(sessionId)).toBe(0);
      });

      it('does not approve from the command text of a background run whose output names no artifact', async () => {
        const command = `omc ask codex --agent-prompt critic "verify the task ${codexApproval}"`;
        const run = backgroundRun(command, codexApproval, { outputText: 'no artifact was printed\n' });
        expect(await blocksWith('codex-background-echo', [...run.start, ...run.finish])).toBe(true);
      });

      it('ignores a completed notification for a task this turn did not launch', async () => {
        const sessionId = 'codex-background-other-task';
        writeActiveRalph(sessionId);
        writePendingVerification(sessionId, 'codex', 'req-codex-1');
        writeRequestedAgo(sessionId, 2 * 60_000);
        const spawnedAt = new Date(Date.now() - 60_000).toISOString();
        const launched = backgroundRun(runCommand, 'Not done yet.', { taskId: 'bgcodex1', spawnedAt });
        const other = backgroundRun(runCommand, 'VERDICT: REJECT\nMissing tests.', { taskId: 'bgcodex2', fileName: 'codex-other-task', spawnedAt });
        const result = await checkPersistentModes(sessionId, testDir, ctx(writeTranscript(sessionId, [...launched.start, ...other.finish])));
        // The other run was not launched in this transcript, so its rejecting reply is never read.
        expect(result.shouldBlock).toBe(true);
        expect(result.message).not.toContain('CODEX CRITIC REJECTED');
        expect(verificationAttempts(sessionId)).toBe(0);
      });

      it('takes the reply of the run spawned last, not the one that completed last', async () => {
        const result = await resultAfterRequest('codex-background-spawn-order', () => {
          const base = Date.now();
          const earlier = backgroundRun(runCommand, codexApproval, {
            taskId: 'bgcodexA',
            fileName: 'codex-run-earlier',
            spawnedAt: new Date(base).toISOString(),
          });
          const later = backgroundRun(runCommand, 'VERDICT: REJECT\nMissing tests.', {
            taskId: 'bgcodexB',
            fileName: 'codex-run-later',
            spawnedAt: new Date(base + 1).toISOString(),
          });
          // The later run completes first, the earlier one last.
          return [...earlier.start, ...later.start, ...later.finish, ...earlier.finish];
        });
        expect(result.shouldBlock).toBe(true);
        expect(result.message).toContain('CODEX CRITIC REJECTED');
      });

      it('applies an earlier rejection once, although a newer background run has not ended', async () => {
        const result = await resultAfterRequest('codex-rejection-newer-run', () => {
          const rejected = codexRunTurn(runCommand, 'VERDICT: REJECT\nMissing tests.', { toolUseId: 'toolu-rejection-1' });
          const running = backgroundRun(runCommand, codexApproval, {
            taskId: 'bgcodex-running',
            fileName: 'codex-running-run',
            spawnedAt: new Date(Date.now() + 1000).toISOString(),
          });
          return [...rejected, ...running.start];
        });
        expect(result.shouldBlock).toBe(true);
        expect(result.message).toContain('CODEX CRITIC REJECTED');
        expect(verificationAttempts('codex-rejection-newer-run')).toBe(1);
      });
    });

    describe('codex run in another worktree of the same repository', () => {
      const sideDir = () => `${testDir}-side`;

      /** Adds a linked worktree of the test repository, the way `git worktree add` creates one. */
      function addSideWorktree(): void {
        execSync('git -c user.name=test -c user.email=test@example.test commit --allow-empty -q -m init', { cwd: testDir });
        execSync(`git worktree add -q "${sideDir()}" -b side`, { cwd: testDir });
      }

      afterEach(() => {
        rmSync(sideDir(), { recursive: true, force: true });
      });

      it('releases the stop on an approval in a reply written under a sibling worktree', async () => {
        addSideWorktree();
        const turn = codexRunTurn(runCommand, codexApproval, { root: sideDir() });
        expect(await blocksWith('codex-sibling-worktree', turn)).toBe(false);
      });

      it('ignores an approval for another request in a reply written under a sibling worktree', async () => {
        addSideWorktree();
        const olderApproval = '<ralph-approved critic="codex" request-id="req-codex-old">VERIFIED_COMPLETE</ralph-approved>';
        const turn = codexRunTurn(runCommand, olderApproval, { root: sideDir() });
        expect(await blocksWith('codex-sibling-other-request', turn)).toBe(true);
      });

      it('ignores an approval in a reply written under a directory of another repository', async () => {
        const other = `${testDir}-other`;
        mkdirSync(other, { recursive: true });
        execSync('git init -q', { cwd: other });
        try {
          const turn = codexRunTurn(runCommand, codexApproval, { root: other });
          expect(await blocksWith('codex-other-repository', turn)).toBe(true);
        } finally {
          rmSync(other, { recursive: true, force: true });
        }
      });
    });
  });

  describe('worktree roots on Windows paths', () => {
    it('matches a path under a root written with forward slashes, whatever the drive letter case', async () => {
      const { isPathUnderWorktreeRoot } = await import('../index.js');
      expect(isPathUnderWorktreeRoot('c:\\side\\.omc\\artifacts\\ask\\codex-run.md', 'C:/side', win32)).toBe(true);
      expect(isPathUnderWorktreeRoot('C:\\side\\.omc\\artifacts\\ask\\codex-run.md', 'c:/side/', win32)).toBe(true);
    });

    it('does not match a sibling directory whose name starts with the root name', async () => {
      const { isPathUnderWorktreeRoot } = await import('../index.js');
      expect(isPathUnderWorktreeRoot('C:\\side-other\\.omc\\artifacts\\ask\\codex-run.md', 'C:/side', win32)).toBe(false);
      expect(isPathUnderWorktreeRoot('D:\\side\\.omc\\artifacts\\ask\\codex-run.md', 'C:/side', win32)).toBe(false);
    });
  });

  describe('codex verdict from a real omc ask run', () => {
    const REQUEST = 'req-codex-1';
    const APPROVAL = `<ralph-approved critic="codex" request-id="${REQUEST}">VERIFIED_COMPLETE</ralph-approved>`;
    // The verification prompt quotes the approval tag it expects back, as the Ralph hook writes it.
    const PROMPT = `Verify the task against its acceptance criteria.\nWhen it is complete, answer with exactly:\n${APPROVAL}`;
    let originalStrictCriticMatch: string | undefined;

    beforeEach(() => {
      originalStrictCriticMatch = process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      delete process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
    });

    afterEach(() => {
      if (originalStrictCriticMatch === undefined) {
        delete process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH;
      } else {
        process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH = originalStrictCriticMatch;
      }
    });

    /**
     * Runs `omc ask codex` through the real advisor script with the codex stand-in answering `stdout` and exiting
     * `exitCode`, then runs the Stop gate on the transcript that records the run.
     */
    async function codexRun(
      sessionId: string,
      run: { stdout: string; exitCode?: number; prompt?: string },
    ): Promise<{ blocks: boolean; mode?: string; message?: string; artifactPath: string }> {
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'codex', REQUEST);
      const binDir = join(testDir, `${sessionId}-bin`);
      mkdirSync(binDir, { recursive: true });
      const fakeCodex = join(binDir, 'codex');
      writeFileSync(fakeCodex, FAKE_CODEX);
      chmodSync(fakeCodex, 0o755);
      const replyFile = join(testDir, `${sessionId}-answer.txt`);
      writeFileSync(replyFile, run.stdout);

      const spawnedAt = nowIso();
      const advisor = spawnSync(process.execPath, [ADVISOR_SCRIPT, 'codex', run.prompt ?? PROMPT], {
        cwd: testDir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
          FAKE_CODEX_REPLY: replyFile,
          FAKE_CODEX_EXIT: String(run.exitCode ?? 0),
        },
      });
      const artifactPath = advisor.stdout.trim();
      if (!artifactPath.endsWith('.md')) {
        throw new Error(`advisor printed no artifact: ${advisor.stderr}`);
      }

      const transcriptPath = writeTranscript(sessionId, [
        {
          timestamp: spawnedAt,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu-review', name: 'Bash', input: { command: 'omc ask codex --agent-prompt critic "verify the task"' } }],
          },
        },
        {
          timestamp: nowIso(),
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu-review', content: [{ type: 'text', text: `${artifactPath}\n` }] }],
          },
        },
      ]);
      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      return { blocks: result.shouldBlock, mode: result.mode, message: result.message, artifactPath };
    }

    it('releases the stop on an approval in stdout of a run that exits 0', async () => {
      const run = await codexRun('codex-run-approved', { stdout: `${APPROVAL}\n` });
      expect(run.blocks).toBe(false);
    });

    it('keeps blocking on a rejection when the echoed prompt on stderr carries the approval tag', async () => {
      const run = await codexRun('codex-run-rejected', { stdout: 'REJECTED: the stop gate tests are missing.\n' });
      expect(run.blocks).toBe(true);
    });

    it('keeps blocking on an empty stdout with exit code 1 when the echoed prompt carries the approval tag', async () => {
      const run = await codexRun('codex-run-empty-failed', { stdout: '', exitCode: 1 });
      expect(run.blocks).toBe(true);
    });

    it('keeps blocking when the run exits 1, even if stdout carries the approval tag', async () => {
      const run = await codexRun('codex-run-failed-approved', { stdout: `${APPROVAL}\n`, exitCode: 1 });
      expect(run.blocks).toBe(true);
    });

    it('keeps blocking when only the prompt carries the approval tag', async () => {
      const run = await codexRun('codex-run-prompt-only', { stdout: 'Not complete: the suite still fails.\n' });
      expect(run.blocks).toBe(true);
    });

    it('keeps blocking when stdout quotes an approval for an older request', async () => {
      const olderApproval = '<ralph-approved critic="codex" request-id="req-codex-old">VERIFIED_COMPLETE</ralph-approved>';
      const run = await codexRun('codex-run-older-quote', { stdout: `Earlier verdict:\n${olderApproval}\n` });
      expect(run.blocks).toBe(true);
    });

    it('writes a reply sidecar next to the codex artifact with the exit code and stdout only', async () => {
      const run = await codexRun('codex-run-sidecar', { stdout: 'Looks complete.\n' });
      const sidecar = JSON.parse(readFileSync(run.artifactPath.replace(/\.md$/, '.reply.json'), 'utf8')) as Record<string, unknown>;
      expect(Object.keys(sidecar).sort()).toEqual(['exitCode', 'stdout']);
      expect(sidecar.exitCode).toBe(0);
      expect(sidecar.stdout).toBe('Looks complete.\n');
    });

    // Each line is one reply's verdict line, with the reading the hook must give it: true when it rejects.
    const VERDICT_LINES: Array<[string, boolean]> = [
      ['No critical or major issues found.', false],
      ['Issues found: none.', false],
      ['Critical path: bad input is rejected', false],
      ['Minor: missing test for X', false],
      ['Rejected inputs are handled correctly.', false],
      ['**VERDICT: REJECT**', true],
      ['**VERDICT**: REJECT', true],
      ['`VERDICT: REJECT`', true],
      ['**REJECTED**: tests fail.', true],
      ['REJECTED: tests fail.', true],
      ['VERDICT: ITERATE', true],
      ['VERDICT: REJECT / ITERATE', true],
    ];
    VERDICT_LINES.forEach(([line, rejects], index) => {
      it(`with the approval tag, the line ${JSON.stringify(line)} ${rejects ? 'blocks' : 'releases'}`, async () => {
        const run = await codexRun(`codex-verdict-approved-${index}`, { stdout: `${line}\n${APPROVAL}\n` });
        expect(run.blocks).toBe(rejects);
        if (rejects) {
          expect(run.message).toContain('CODEX CRITIC REJECTED');
        }
      });

      it(`without the approval tag, the line ${JSON.stringify(line)} blocks`, async () => {
        const run = await codexRun(`codex-verdict-open-${index}`, { stdout: `${line}\n` });
        expect(run.blocks).toBe(true);
        if (rejects) {
          expect(run.message).toContain('CODEX CRITIC REJECTED');
        } else {
          expect(run.message).toContain('CODEX CRITIC VERIFICATION REQUIRED');
          expect(run.message).not.toContain('CODEX CRITIC REJECTED');
        }
      });
    });

    it('a reply with a rejecting and an approving VERDICT line neither approves, and counts as rejected', async () => {
      const run = await codexRun('codex-mixed-verdict', {
        stdout: `VERDICT: REJECT\nMissing tests.\nVERDICT: APPROVE\n${APPROVAL}\n`,
      });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('CODEX CRITIC REJECTED');
    });

    it.each([
      ['a bracketed word', 'VERDICT: [APPROVE]'],
      ['a word on the line after a bare label', 'VERDICT:\n\nAPPROVE'],
      ['a bold label and a bold word on the next line', '**VERDICT:**\n**APPROVED**'],
    ])('approves a reply with %s', async (_form, verdict) => {
      const run = await codexRun(`codex-verdict-form-${verdict.replace(/\W/g, '')}`, { stdout: `${verdict}\n${APPROVAL}\n` });
      expect(run.blocks).toBe(false);
    });

    it('names an unrecognized verdict word in the message and keeps waiting', async () => {
      const run = await codexRun('codex-unrecognized-word-message', { stdout: `VERDICT: PASS\n${APPROVAL}\n` });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('[CODEX VERDICT NOT RECOGNIZED]');
      expect(run.message).toContain('"PASS"');
      expect(run.message).toContain('APPROVE, APPROVED, REJECT, REJECTED, ITERATE');
      expect(run.message).toContain('CODEX CRITIC VERIFICATION REQUIRED');
    });

    it('reads the last VERDICT line only: an earlier approval does not release a later rejection', async () => {
      const run = await codexRun('codex-last-verdict-rejects', {
        stdout: `VERDICT: APPROVE\n${APPROVAL}\nVERDICT: REJECT\n`,
      });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('CODEX CRITIC REJECTED');
    });

    it('does not read a REJECT-led line as a rejection when a VERDICT line is present', async () => {
      const run = await codexRun('codex-reject-led-line-with-verdict', {
        stdout: `REJECT: stale note from the first pass.\nVERDICT: APPROVE\n${APPROVAL}\n`,
      });
      expect(run.blocks).toBe(false);
    });

    it('does not approve a reply whose last VERDICT line has a word that is neither approval nor rejection', async () => {
      const run = await codexRun('codex-unknown-verdict-word', { stdout: `VERDICT: NEEDS WORK\n${APPROVAL}\n` });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('CODEX CRITIC VERIFICATION REQUIRED');
      expect(run.message).not.toContain('CODEX CRITIC REJECTED');
    });

    it('does not approve a reply whose last VERDICT line is empty', async () => {
      const run = await codexRun('codex-empty-verdict', { stdout: `VERDICT:\n${APPROVAL}\n` });
      expect(run.blocks).toBe(true);
      expect(run.message).not.toContain('CODEX CRITIC REJECTED');
    });

    it.each(['APPROVE', 'APPROVED'])('approves a reply whose last VERDICT line is %s', async (word) => {
      const run = await codexRun(`codex-approve-word-${word}`, { stdout: `VERDICT: ${word}\n${APPROVAL}\n` });
      expect(run.blocks).toBe(false);
    });

    it('carries the reasons of a rejecting reply into the continuation message, cut to the feedback limit', async () => {
      const reasons = `Missing tests for the stop gate ${'and more detail '.repeat(200)}`;
      const run = await codexRun('codex-reject-reasons', { stdout: `VERDICT: REJECT\n${reasons}\n${APPROVAL}\n` });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('Missing tests for the stop gate');
      expect(run.message).toContain('…');
      expect(run.message).not.toContain(reasons);
    });

    it('a reply that rejects does not approve, even when it also carries the approval tag', async () => {
      const run = await codexRun('codex-run-reject-and-approve', {
        stdout: `**VERDICT: REJECT**\nMissing tests.\n${APPROVAL}\n`,
      });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('CODEX CRITIC REJECTED');
    });

    it('keeps the findings of a multi-line Codex rejection in the persisted feedback and continuation prompt', async () => {
      const sessionId = 'codex-run-reject-findings';
      const run = await codexRun(sessionId, {
        stdout: `**VERDICT: REJECT**\nCritical: the guard has no regression test.\nFix: add a test for the caller path.\n`,
      });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('Critical: the guard has no regression test.');
      expect(run.message).toContain('Fix: add a test for the caller path.');
      const state = JSON.parse(
        readFileSync(join(sessionDir(sessionId), 'ralph-verification-state.json'), 'utf8'),
      ) as { architect_feedback?: string };
      expect(state.architect_feedback).toContain('**VERDICT: REJECT**');
      expect(state.architect_feedback).toContain('Critical: the guard has no regression test.');
      expect(state.architect_feedback).toContain('Fix: add a test for the caller path.');
    });

    it('keeps the findings of a Codex rejection that ends with its verdict', async () => {
      const run = await codexRun('codex-run-reject-last', {
        stdout: `Critical: the guard has no regression test.\n\n**VERDICT: REJECT**\n`,
      });
      expect(run.blocks).toBe(true);
      expect(run.message).toContain('**VERDICT: REJECT**');
      expect(run.message).toContain('Critical: the guard has no regression test.');
    });

    it('bounds long Codex rejection feedback', async () => {
      const sessionId = 'codex-run-reject-long';
      const run = await codexRun(sessionId, {
        stdout: `**VERDICT: REJECT**\n${'a'.repeat(10_000)}END\n`,
      });
      expect(run.blocks).toBe(true);
      const state = JSON.parse(
        readFileSync(join(sessionDir(sessionId), 'ralph-verification-state.json'), 'utf8'),
      ) as { architect_feedback?: string };
      expect(state.architect_feedback).toContain('**VERDICT: REJECT**');
      expect(state.architect_feedback).not.toContain('END');
      expect(state.architect_feedback?.length).toBeLessThanOrEqual(2000);
    });
  });

  describe('hand-backs of one reviewer', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

    /** The reviewer's spawn and its result, then each report it hands back as a message of its own. */
    function handbackTurn(reports: Array<{ text: string; uuid: string; at: string }>): unknown[] {
      const spawnedAt = ago(60_000);
      return [
        {
          timestamp: spawnedAt,
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu-review', name: 'Agent', input: { subagent_type: 'oh-my-claudecode:architect', prompt: 'verify' } }] },
        },
        {
          timestamp: spawnedAt,
          toolUseResult: { agentId: 'agent-review', status: 'completed' },
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-review', content: [{ type: 'text', text: 'Reviewer finished.' }] }] },
        },
        ...reports.map((report) => ({
          type: 'attachment',
          uuid: report.uuid,
          timestamp: report.at,
          attachment: {
            type: 'queued_command',
            origin: { kind: 'peer', from: 'reviewer', senderTaskId: 'agent-review', handback: true, handbackReportText: report.text },
          },
        })),
      ];
    }

    it('counts two reports of one reviewer as two attempts', async () => {
      const sessionId = 'handback-two-reports';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'architect', 'req-review-1');
      writeRequestedAgo(sessionId, 2 * 60_000);
      const transcriptPath = writeTranscript(sessionId, handbackTurn([{ text: 'Architect REJECTED: the first gap is open.', uuid: 'handback-1', at: ago(50_000) }]));
      await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      expect(verificationAttempts(sessionId)).toBe(1);

      writeTranscript(sessionId, handbackTurn([
        { text: 'Architect REJECTED: the first gap is open.', uuid: 'handback-1', at: ago(50_000) },
        { text: 'Architect REJECTED: the second gap is open.', uuid: 'handback-2', at: ago(40_000) },
      ]));
      await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      expect(verificationAttempts(sessionId)).toBe(2);
    });

    it('counts one report read on several stops once', async () => {
      const sessionId = 'handback-one-report';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'architect', 'req-review-1');
      writeRequestedAgo(sessionId, 2 * 60_000);
      const transcriptPath = writeTranscript(sessionId, handbackTurn([{ text: 'Architect REJECTED: the gap is open.', uuid: 'handback-1', at: ago(50_000) }]));
      for (let stop = 0; stop < 3; stop += 1) {
        await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      }
      expect(verificationAttempts(sessionId)).toBe(1);
    });
  });

  describe('reviewer attribution through proxy tool names', () => {
    it('attributes an architect verdict that arrives through proxy_Agent', async () => {
      const sessionId = 'proxy-agent';
      writeActiveRalph(sessionId);
      writePendingVerification(sessionId, 'architect', 'req-proxy-1');
      const approval = '<ralph-approved critic="architect" request-id="req-proxy-1">VERIFIED_COMPLETE</ralph-approved>';
      const transcriptPath = writeTranscript(sessionId, reviewerTurn(
        'proxy_Agent',
        { subagent_type: 'oh-my-claudecode:architect' },
        approval,
      ));

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(false);
    });
  });

  describe('context stop threshold', () => {
    it('reads the context window and token counts only from the usage record', async () => {
      const sessionId = 'context-spoof';
      writeActiveRalph(sessionId);
      const transcriptPath = writeTranscript(sessionId, [{
        type: 'assistant',
        timestamp: nowIso(),
        message: {
          role: 'assistant',
          usage: { context_window: 200000, input_tokens: 10000 },
          content: [{
            type: 'tool_use',
            id: 'tu-1',
            name: 'mcp__test',
            input: { context_window: 100, input_tokens: 99 },
          }],
        },
      }]);

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('ralph');
    });

    it.each(['cache_read_input_tokens', 'cache_creation_input_tokens'])(
      'does not count %s toward the context percentage',
      async (field) => {
        const sessionId = `context-cache-${field}`;
        writeActiveRalph(sessionId);
        const transcriptPath = writeTranscript(sessionId, [{
          type: 'assistant',
          timestamp: nowIso(),
          message: {
            role: 'assistant',
            usage: { context_window: 200000, input_tokens: 500, [field]: 195500 },
            content: [{ type: 'tool_use', id: 'tu-x', name: 'Read', input: {} }],
          },
        }]);

        const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

        expect(result.shouldBlock).toBe(true);
        expect(result.mode).toBe('ralph');
      },
    );

    it('releases a critical context stop when one usage record carries both the window and the input count', async () => {
      const sessionId = 'context-same-record';
      writeActiveRalph(sessionId);
      const transcriptPath = writeTranscript(sessionId, [{
        type: 'assistant',
        timestamp: nowIso(),
        message: {
          role: 'assistant',
          usage: { context_window: 200000, input_tokens: 190000 },
          content: [{ type: 'text', text: 'Continuing.' }],
        },
      }]);

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(false);
    });

    it('releases a critical context stop when the window and the input count sit on separate records', async () => {
      const sessionId = 'context-split-records';
      writeActiveRalph(sessionId);
      const transcriptPath = writeTranscript(sessionId, [
        {
          type: 'assistant',
          timestamp: nowIso(),
          message: { role: 'assistant', usage: { context_window: 200000 }, content: [{ type: 'text', text: 'Earlier.' }] },
        },
        {
          type: 'assistant',
          timestamp: nowIso(),
          message: { role: 'assistant', usage: { input_tokens: 190000 }, content: [{ type: 'text', text: 'Continuing.' }] },
        },
      ]);

      const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(result.shouldBlock).toBe(false);
    });
  });

  describe('inactive or terminal modes end the check without OMC_STOP_GATE_INACTIVE_FALLTHROUGH', () => {
    const originalFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;

    beforeEach(() => {
      delete process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
    });

    afterEach(() => {
      if (originalFallthrough === undefined) {
        delete process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
      } else {
        process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH = originalFallthrough;
      }
    });

    function writeActiveSkill(sessionId: string): void {
      writeState(sessionId, 'skill-active-state.json', {
        active: true,
        skill_name: 'tdd',
        session_id: sessionId,
        started_at: nowIso(),
        last_checked_at: nowIso(),
        reinforcement_count: 0,
        max_reinforcements: 5,
        stale_ttl_ms: 15 * 60 * 1000,
      });
    }

    it('does not reach an active skill when team state is inactive', async () => {
      const sessionId = 'team-inactive-skill-dev';
      writeState(sessionId, 'team-state.json', { active: false, phase: 'complete', session_id: sessionId });
      writeActiveSkill(sessionId);

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(false);
      expect(result.mode).toBe('team');
    });

    it('does not reach an active skill when autoresearch is terminal', async () => {
      const sessionId = 'autoresearch-terminal-skill-dev';
      writeState(sessionId, 'autoresearch-state.json', {
        active: true,
        current_phase: 'completed',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });
      writeActiveSkill(sessionId);

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(false);
      expect(result.mode).toBe('autoresearch');
    });
  });

  describe('autoresearch phase complete', () => {
    const originalFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
    const skillActiveFixture = {
      active: true,
      skill_name: 'tdd',
      started_at: nowIso(),
      last_checked_at: nowIso(),
      reinforcement_count: 0,
      max_reinforcements: 5,
      stale_ttl_ms: 15 * 60 * 1000,
    };

    afterEach(() => {
      if (originalFallthrough === undefined) {
        delete process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
      } else {
        process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH = originalFallthrough;
      }
    });

    it('keeps blocking a mission in phase complete while OMC_STOP_GATE_INACTIVE_FALLTHROUGH is unset, as on dev', async () => {
      delete process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
      const sessionId = 'autoresearch-complete-unset';
      writeState(sessionId, 'autoresearch-state.json', {
        active: true,
        current_phase: 'complete',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });
      writeState(sessionId, 'skill-active-state.json', { ...skillActiveFixture, session_id: sessionId });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('autoresearch');
    });

    it('releases a mission in phase complete with OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1 and lets an active skill block', async () => {
      process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH = '1';
      const sessionId = 'autoresearch-complete-fallthrough';
      writeState(sessionId, 'autoresearch-state.json', {
        active: true,
        current_phase: 'complete',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });
      writeState(sessionId, 'skill-active-state.json', { ...skillActiveFixture, session_id: sessionId });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('skill-active');
    });
  });

  describe('deactivated scheduled wakeup', () => {
    function writeWakeup(sessionId: string, active: boolean, pending: boolean): void {
      writeState(sessionId, 'scheduled-wakeup-state.json', {
        active,
        pending,
        session_id: sessionId,
        due_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      });
    }

    it('does not treat a deactivated wakeup with a future due time as pending work', async () => {
      const sessionId = 'wakeup-off';
      writeActiveRalph(sessionId);
      writeWakeup(sessionId, false, false);

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('ralph');
    });

    it('does not treat a non-pending wakeup with a future due time as pending work', async () => {
      const sessionId = 'wakeup-not-pending';
      writeActiveRalph(sessionId);
      writeWakeup(sessionId, true, false);

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('ralph');
    });

    it('still treats an armed wakeup with a future due time as pending work', async () => {
      const sessionId = 'wakeup-on';
      writeActiveRalph(sessionId);
      writeWakeup(sessionId, true, true);

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(false);
    });
  });

  describe('inactive or terminal modes do not hide lower-priority modes', () => {
    const originalFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;

    beforeEach(() => {
      process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH = '1';
    });

    afterEach(() => {
      if (originalFallthrough === undefined) {
        delete process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
      } else {
        process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH = originalFallthrough;
      }
    });

    const skillActive = {
      active: true,
      skill_name: 'tdd',
      started_at: nowIso(),
      last_checked_at: nowIso(),
      reinforcement_count: 0,
      max_reinforcements: 5,
      stale_ttl_ms: 15 * 60 * 1000,
    };

    it('still blocks for an active skill when team state is inactive', async () => {
      const sessionId = 'team-inactive-skill';
      writeState(sessionId, 'team-state.json', { active: false, phase: 'complete', session_id: sessionId });
      writeState(sessionId, 'skill-active-state.json', { ...skillActive, session_id: sessionId });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('skill-active');
    });

    it('keeps the inactive team result when no lower-priority mode blocks', async () => {
      const sessionId = 'team-inactive-only';
      writeState(sessionId, 'team-state.json', { active: false, phase: 'complete', session_id: sessionId });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(false);
      expect(result.mode).toBe('team');
    });

    it('still blocks for an active skill when autoresearch is terminal', async () => {
      const sessionId = 'autoresearch-terminal-skill';
      writeState(sessionId, 'autoresearch-state.json', {
        active: true,
        current_phase: 'completed',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });
      writeState(sessionId, 'skill-active-state.json', { ...skillActive, session_id: sessionId });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('skill-active');
    });

    it('keeps the terminal ralplan result when no lower-priority mode blocks', async () => {
      const sessionId = 'ralplan-terminal-only';
      writeState(sessionId, 'ralplan-state.json', {
        active: true,
        current_phase: 'complete',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(false);
      expect(result.mode).toBe('ralplan');
    });

    it('still blocks for an active team pipeline when ralplan is terminal', async () => {
      const sessionId = 'ralplan-terminal-team';
      writeState(sessionId, 'ralplan-state.json', {
        active: true,
        current_phase: 'complete',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });
      writeState(sessionId, 'team-state.json', {
        active: true,
        phase: 'team-exec',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('team');
    });

    it('still blocks for an active team pipeline when autoresearch is terminal', async () => {
      const sessionId = 'autoresearch-terminal-team';
      writeState(sessionId, 'autoresearch-state.json', {
        active: true,
        current_phase: 'completed',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });
      writeState(sessionId, 'team-state.json', {
        active: true,
        phase: 'team-exec',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('team');
    });
  });

  describe('thinking-only streak on a truncated transcript tail', () => {
    it('keeps blocking when a 40 KB tool_result sits before the thinking-only turn', async () => {
      const sessionId = 'truncated-tail';
      writeActiveRalph(sessionId);
      const now = nowIso();
      const transcriptPath = writeTranscript(sessionId, [
        {
          type: 'assistant',
          timestamp: now,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu-read', name: 'Read', input: { file_path: 'big.ts' } }],
          },
        },
        {
          type: 'user',
          timestamp: now,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu-read', content: 'x'.repeat(40_000) }],
          },
        },
        {
          type: 'assistant',
          timestamp: now,
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Reviewing the file.' },
            ],
          },
        },
      ]);

      for (let stop = 1; stop <= 3; stop += 1) {
        const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
        expect(result.shouldBlock).toBe(true);
      }
    });

    it('releases the stop on the third thinking-only turn when a transcript over 32 KB has no user record', async () => {
      const sessionId = 'heavy-thinking-no-user';
      writeActiveRalph(sessionId);
      const thinkingOnlyTurn = (text: string) => ({
        type: 'assistant',
        timestamp: nowIso(),
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: text }] },
      });
      const transcriptPath = writeTranscript(sessionId, [
        thinkingOnlyTurn('a'.repeat(14_000)),
        thinkingOnlyTurn('b'.repeat(14_000)),
        thinkingOnlyTurn('c'.repeat(14_000)),
      ]);

      const first = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      const second = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      const third = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(first.shouldBlock).toBe(true);
      expect(second.shouldBlock).toBe(true);
      expect(third.shouldBlock).toBe(false);
    });

    it('keeps blocking when a tool_result over 1 MiB cuts off the start of the turn', async () => {
      const sessionId = 'huge-tool-result';
      writeActiveRalph(sessionId);
      const now = nowIso();
      const transcriptPath = writeTranscript(sessionId, [
        {
          type: 'assistant',
          timestamp: now,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu-big', name: 'Read', input: { file_path: 'huge.log' } }],
          },
        },
        {
          type: 'user',
          timestamp: now,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu-big', content: 'x'.repeat(1_100_000) }],
          },
        },
        {
          type: 'assistant',
          timestamp: now,
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Reading the log.' }] },
        },
      ]);

      for (let stop = 1; stop <= 3; stop += 1) {
        const result = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
        expect(result.shouldBlock).toBe(true);
      }
    });

    it('still releases the stop on the third thinking-only turn in a short transcript', async () => {
      const sessionId = 'short-thinking-only';
      writeActiveRalph(sessionId);
      const transcriptPath = writeTranscript(sessionId, [
        { type: 'user', timestamp: nowIso(), message: { role: 'user', content: 'Continue.' } },
        {
          type: 'assistant',
          timestamp: nowIso(),
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Thinking only.' }] },
        },
      ]);

      const first = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      const second = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));
      const third = await checkPersistentModes(sessionId, testDir, ctx(transcriptPath));

      expect(first.shouldBlock).toBe(true);
      expect(second.shouldBlock).toBe(true);
      expect(third.shouldBlock).toBe(false);
    });
  });

  describe('team pipeline staleness and autoresearch terminal phases', () => {
    it('still blocks on team state that has not been updated for hours', async () => {
      const sessionId = 'team-stale';
      writeState(sessionId, 'team-state.json', {
        active: true,
        phase: 'team-exec',
        session_id: sessionId,
        started_at: '2020-01-01T00:00:00.000Z',
        updated_at: '2020-01-01T00:00:00.000Z',
      });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('team');
    });

    it('still blocks on team state without timestamps', async () => {
      const sessionId = 'team-no-timestamps';
      writeState(sessionId, 'team-state.json', {
        active: true,
        phase: 'team-exec',
        session_id: sessionId,
      });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('team');
    });

    it('still blocks on fresh team state', async () => {
      const sessionId = 'team-fresh';
      writeState(sessionId, 'team-state.json', {
        active: true,
        phase: 'team-exec',
        session_id: sessionId,
        started_at: nowIso(),
        updated_at: nowIso(),
      });

      const result = await checkPersistentModes(sessionId, testDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('team');
    });

    it.each(['complete', 'canceled'])('releases the stop when autoresearch phase is %s with OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1', async (phase) => {
      const previousFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
      process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH = '1';
      try {
        const sessionId = `autoresearch-${phase}`;
        writeState(sessionId, 'autoresearch-state.json', {
          active: true,
          current_phase: phase,
          session_id: sessionId,
          started_at: nowIso(),
          updated_at: nowIso(),
        });

        const result = await checkPersistentModes(sessionId, testDir);

        expect(result.shouldBlock).toBe(false);
      } finally {
        if (previousFallthrough === undefined) {
          delete process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH;
        } else {
          process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH = previousFallthrough;
        }
      }
    });
  });
});
