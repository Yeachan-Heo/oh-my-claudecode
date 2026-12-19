export interface WikiSessionEndBootstrapInput {
    session_id: string;
    cwd: string;
}
export interface WikiSessionEndBootstrapResult {
    continue: true;
}
/**
 * Wiki SessionEnd producer: no foreground lock or wiki write, it only seals a
 * durable capture/no-op intent. The SessionEnd hook (scripts/session-end.mjs)
 * calls it before its own bootstrap, which starts the one worker for both.
 *
 * Lives outside `index.ts` for the same reason as `foreground-bootstrap.ts`:
 * the SessionEnd hook runs inside run.cjs's SessionEnd budget (half of the
 * hook's manifest timeout), and importing the full SessionEnd module graph there
 * timed the hook out before the intent was sealed.
 */
export declare function publishWikiSessionEndBootstrap(input: WikiSessionEndBootstrapInput): Promise<WikiSessionEndBootstrapResult>;
export default publishWikiSessionEndBootstrap;
