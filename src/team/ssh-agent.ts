import { dirname, resolve } from 'path';
import { runBounded } from '../../scripts/lib/github-account.mjs';
import { agentAlive, linkDir, refreshAgentLink } from '../../scripts/lib/ssh-agent-link.mjs';
import { isValidTmuxServerIdentity, type TeamConfig } from './types.js';

const PANE_ID = /^%\d+$/;
const SESSION_ID = /^\$\d+$/;
const TMUX_TIMEOUT_MS = 1_000;

/**
 * Repoints the stable SSH agent link of a team worker to the live agent socket of the leader's tmux session. It acts only when
 * env.SSH_AUTH_SOCK is a link in linkDir() whose socket is dead; the leader pane, on the team's tmux server, names the session.
 * Never throws: when the link cannot be refreshed it stays as it is, and ssh reports its own error.
 */
export async function refreshTeamAgentLink(config: TeamConfig, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const link = env.SSH_AUTH_SOCK;
    const pane = config.leader_pane_id;
    const identity = config.tmux_server_identity;
    if (!link || dirname(resolve(link)) !== linkDir()) return;
    if (!pane || !PANE_ID.test(pane) || !isValidTmuxServerIdentity(identity)) return;
    if (await agentAlive(link)) return;
    const result = await runBounded(
      'tmux',
      ['-S', identity.socket_path, 'display-message', '-p', '-t', pane, '#{session_id}'],
      { env, timeoutMs: TMUX_TIMEOUT_MS },
    );
    const session = result.stdout.trim();
    if (result.code !== 0 || !SESSION_ID.test(session)) return;
    await refreshAgentLink(env, { socketPath: identity.socket_path, session });
  } catch {
    // The link is advisory: a failed refresh leaves it for ssh to report.
  }
}
