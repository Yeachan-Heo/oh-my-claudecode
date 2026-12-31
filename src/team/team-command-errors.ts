/**
 * Refusal texts shared by the team commands that act on one worker or task
 * (`retry`, `release`, `switch-account`). A code without a row here comes back
 * as itself, so the caller can print it unchanged.
 */

export type TeamCommandErrorCommand = 'retry' | 'release' | 'switch-account';

export interface TeamCommandErrorContext {
  teamName: string;
  workerName: string;
  command?: TeamCommandErrorCommand;
}

export function teamCommandErrorText(code: string, context: TeamCommandErrorContext): string {
  switch (code) {
    case 'leader_only':
      return 'A team worker cannot run this command. Ask the leader.';
    case 'team_not_found':
      return `No team state found for ${context.teamName}.`;
    case 'worker_not_found':
      return context.command === 'release' || context.command === 'switch-account'
        ? `${context.workerName} is not in the team. See: omc team status ${context.teamName}`
        : `${context.workerName} is no longer in the team. Pass --worker <name>.`;
    case 'team_mutation_busy':
      return 'Another change of this team is in progress. Nothing was stopped. Run the same command again in a minute.';
    case 'team_shutting_down':
      return `${context.teamName} is shutting down.`;
    default:
      return code;
  }
}
