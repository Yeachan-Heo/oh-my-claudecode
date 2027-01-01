/**
 * The startup of a remote worker's agent, run by remote-exec in the tmux session of the worker on this host. The startup screens and the
 * command are the ones the local start uses (tmux-session.ts). This module reads the screen of the session, types the leader's command
 * once the agent is ready, and presses Enter again only while that command is still unsent.
 */
import { execFile } from 'child_process';
import type { CliAgentType } from './model-contract.js';
import { TMUX_SOCKET } from './remote-host-run.js';
import type { WorkerStartupEvidencePolicy } from './runtime-v2.js';
import {
  resubmitStartupCommand,
  type StartupScreen,
  type StartupScreenRead,
  typeStartupCommand,
} from './tmux-session.js';

/** The history read from the pane, in lines, as the local startup reads its pane. */
const SCREEN_HISTORY_LINES = 80;

/** Waits between two Enter presses. The timer is unref'd: the pause alone does not keep the process alive after the agent has ended. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** Runs tmux on the socket of the remote workers, with UTF-8 output, without blocking the event loop. Failures are rejected. */
function tmuxAsync(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('tmux', ['-u', '-L', TMUX_SOCKET, ...args], { encoding: 'utf8', windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/**
 * The startup screen of a remote worker: the pane of its tmux session, which the agent runs in. Once `exited` answers true the agent
 * has ended or is being stopped: the screen is then read as gone, and nothing is typed into it.
 */
export function remoteAgentScreen(workerId: string, provider: CliAgentType, exited: () => boolean): StartupScreen {
  // The `=` prefix matches the session name exactly, and the empty window part takes its active window.
  const target = `=${workerId}:`;
  const assertNotGone = (): void => {
    if (exited()) throw new Error(`the agent of ${workerId} has ended`);
  };
  return {
    provider,
    label: `session=${workerId}`,
    async read(): Promise<StartupScreenRead> {
      if (exited()) return { ok: false, reason: 'provider_exited' };
      let inCopyMode: string;
      try {
        inCopyMode = (await tmuxAsync(['display-message', '-p', '-t', target, '#{pane_in_mode}'])).trim();
      } catch {
        return { ok: false, reason: 'copy_mode_unknown' };
      }
      if (inCopyMode === '1') return { ok: false, reason: 'copy_mode' };
      if (inCopyMode !== '0') return { ok: false, reason: 'copy_mode_unknown' };
      try {
        const captured = await tmuxAsync(['capture-pane', '-p', '-S', `-${SCREEN_HISTORY_LINES}`, '-t', target]);
        return { ok: true, captured };
      } catch {
        return { ok: false, reason: 'capture_failed' };
      }
    },
    async type(text) {
      assertNotGone();
      await tmuxAsync(['send-keys', '-l', '-t', target, '--', text]);
    },
    async key(key) {
      assertNotGone();
      await tmuxAsync(['send-keys', '-t', target, key]);
    },
  };
}

export interface RemoteStartInput {
  screen: StartupScreen;
  /** The startup command: the inbox trigger of the launch. */
  message: string;
  resumeChoice: boolean;
  policy: Pick<WorkerStartupEvidencePolicy, 'resubmitAttempts' | 'resubmitBudgetMs'>;
  /** Called once the command is typed and submitted. Nothing is typed after it. */
  onStarted: () => void;
}

export type RemoteStartResult = { ok: true } | { ok: false; reason: string };

/**
 * Types the command into the agent once its screen is ready, submits it as the local start does, and calls `onStarted`. The command is
 * typed once. Afterwards Enter is pressed again only while the typed command is still on the screen and the agent is not busy, at most
 * `resubmitAttempts` times, with `resubmitBudgetMs` between them. A dialog that needs the user ends the start with its reason, and a
 * screen that does not become ready in time ends it with readiness_timeout.
 */
export async function deliverRemoteStart(input: RemoteStartInput): Promise<RemoteStartResult> {
  const typed = await typeStartupCommand(input.screen, input.message, { resumeChoice: input.resumeChoice });
  if (!typed.ok) return { ok: false, reason: typed.reason };
  input.onStarted();
  for (let attempt = 0; attempt < input.policy.resubmitAttempts; attempt += 1) {
    await sleep(input.policy.resubmitBudgetMs);
    if ((await resubmitStartupCommand(input.screen, input.message, { resumeChoice: input.resumeChoice })) !== 'resubmitted') break;
  }
  return { ok: true };
}
