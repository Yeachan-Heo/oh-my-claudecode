import {
  feedbackApprovalCode,
  ralphVerify as ralphVerifyBase,
  resolveFeedbackCommands,
} from '../../cli/commands/ralph.js';

type RalphVerifyOptions = Parameters<typeof ralphVerifyBase>[0];

/**
 * Test wrapper for verify fixtures that predate PRD feedback-command approval.
 * It resolves the current PRD commands and supplies the matching approval code,
 * so the approval contract is exercised only where a test asks for it.
 */
export function approvedRalphVerify(
  options: RalphVerifyOptions,
  directory: string = process.cwd(),
  now?: Date,
): number {
  if (options.approve !== undefined || options.trustedCommands !== undefined) {
    return ralphVerifyBase(options, directory, now);
  }
  const sessionId = options.session ?? process.env.OMC_SESSION_ID;
  let approve: string | undefined;
  try {
    const resolution = resolveFeedbackCommands(directory, sessionId || undefined);
    if (resolution.source?.kind === 'prd' && resolution.commands.length > 0) {
      approve = feedbackApprovalCode(resolution.commands, directory);
    }
  } catch {
    // ralphVerify itself validates the session id and reports the refusal.
  }
  return ralphVerifyBase(approve === undefined ? options : { ...options, approve }, directory, now);
}
