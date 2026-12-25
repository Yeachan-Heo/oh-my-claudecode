import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { offRecordMarkerPath } from '../../../scripts/lib/off-record-gate.mjs';
import { cloudflarePagesSettings, createCloudflarePagesProvider, publishSwitchOn } from '../../tools/artifact/cloudflare-pages.js';
import { collectArtifactFiles, publishArtifact } from '../../tools/artifact/core.js';
import type { SessionTarget } from '../session-artifacts.js';
import { redactSession, renderSessionPage, type PublishSession } from './render-html.js';
import { readSessionFile } from './session.js';

export interface PublishSessionInput {
  readonly projectRoot: string;
  readonly sessionId: string;
  /** The Claude transcripts of the project, as `listProjectTranscripts` returns them. */
  readonly targets: readonly SessionTarget[];
  /** `--yes`: the user accepts that the session becomes public. Without it nothing is sent. */
  readonly confirm: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchFn: typeof fetch;
}

export interface PublishSessionResult {
  readonly exitCode: number;
  readonly lines: readonly string[];
}

/**
 * Where the publish would send the page, checked the way the provider checks it before a publish. No request is made,
 * so a missing or invalid setting is named at the consent step, not after the user has confirmed.
 */
async function destinationOf(env: NodeJS.ProcessEnv, fetchFn: typeof fetch): Promise<string> {
  try {
    const target = await createCloudflarePagesProvider({ env, fetchFn }).target();
    if (target === 'cloudflare-pages:local') return 'nothing is sent (no Cloudflare credentials; a local record is kept, and a session that is already published is refused)';
    return `expected https://${cloudflarePagesSettings(env).projectName ?? ''}.pages.dev (the URL is printed after publishing)`;
  } catch (error) {
    return `unknown (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** The artifact ID of a session: `session-` and the session ID in lowercase, with other characters as hyphens. */
export function sessionArtifactId(sessionId: string): string {
  const slug = sessionId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug ? `session-${slug}` : 'session';
}

/**
 * Renders one session to a static page and publishes it through the artifact core. Exit codes: 0 published or
 * recorded locally, 1 refused or failed, 2 not confirmed (nothing was sent). Without `--yes` the page is rendered,
 * checked by the same refusal as the publish (so both paths reach the same outcome) and kept for the user to read.
 */
export async function publishSession(input: PublishSessionInput): Promise<PublishSessionResult> {
  if (!publishSwitchOn(input.env)) {
    return { exitCode: 1, lines: ['Publishing is off. Set OMC_PUBLISH=1 to enable omc publish.'] };
  }
  // An off-record session sends nothing. The marker alone refuses it, without OMC_OFF_RECORD=1 in this terminal.
  // It is read here, before the transcript, the page or any request is touched.
  const marker = offRecordMarkerPath(input.sessionId, input.env);
  if (marker !== undefined && existsSync(marker)) {
    return {
      exitCode: 1,
      lines: [
        `Session ${input.sessionId} is off-record (marked with \`omc: off-record\`): nothing is published.`,
        'To publish it, run `omc: on-record` as the first line of a prompt in that session, then publish again.',
      ],
    };
  }
  // The transcript holds the messages; a SessionMetrics summary does not, so it is not enough to publish.
  const transcript = input.targets.find((item) => item.sourceType === 'project-transcript' && item.fileSessionId === input.sessionId);
  if (transcript === undefined) {
    return {
      exitCode: 1,
      lines: [
        `No session ${input.sessionId} is recorded in this project.`,
        'The transcript is looked up at the project root: a session started in a subfolder of the project is not found.',
      ],
    };
  }

  let session: PublishSession;
  try {
    session = readSessionFile(transcript);
  } catch (error) {
    return { exitCode: 1, lines: [`Session ${input.sessionId} cannot be read: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (session.messages.length === 0) {
    return { exitCode: 1, lines: [`Session ${input.sessionId} has no messages to publish.`] };
  }
  const masked = redactSession(session);
  const destination = await destinationOf(input.env, input.fetchFn);

  // The page is staged under the project's state folder: a strict tool-path rule (OMC_SECURITY=strict) refuses folders outside it.
  const stateDir = join(input.projectRoot, '.omc');
  let staging: string | undefined;
  try {
    mkdirSync(stateDir, { recursive: true });
    staging = mkdtempSync(join(stateDir, 'publish-'));
    // The page sits in `site/`, and `*` in the staging folder's own .gitignore ignores the whole folder, this file included.
    // If a signal skips the cleanup, git still ignores what is left, and only `site/` is ever published.
    writeFileSync(join(staging, '.gitignore'), '*\n');
    const dir = join(staging, 'site');
    mkdirSync(dir);
    for (const [name, content] of Object.entries(renderSessionPage(masked.session))) {
      writeFileSync(join(dir, name), content);
    }
    // The refusal of the publish runs here too, before the consent: a page that would be refused is refused at once.
    collectArtifactFiles(dir);
    const preview = join(stateDir, `publish-preview-${sessionArtifactId(input.sessionId)}`);
    rmSync(preview, { recursive: true, force: true });
    if (!input.confirm) {
      // The page stays, so the user can read what would become public. The next run for this session replaces or removes it.
      renameSync(staging, preview);
      staging = undefined;
      return {
        exitCode: 2,
        lines: [
          `Publish ${input.sessionId}: ${session.messages.length} message(s), ${masked.masks} masked.`,
          `Destination: ${destination}.`,
          `Preview: ${join(preview, 'site', 'index.html')}`,
          'Masking recognizes known secret shapes and labels; review the messages before you consent.',
          'Anyone with the link can open the page. Re-run with --yes to publish.',
        ],
      };
    }
    const provider = createCloudflarePagesProvider({ env: input.env, fetchFn: input.fetchFn });
    const message = await publishArtifact(
      { dir, provider: provider.id, id: sessionArtifactId(input.sessionId), confirm_public: true },
      { root: input.projectRoot, providers: { [provider.id]: provider } },
    );
    return { exitCode: 0, lines: [message] };
  } catch (error) {
    return { exitCode: 1, lines: [`Publish failed: ${error instanceof Error ? error.message : String(error)}`] };
  } finally {
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
  }
}
