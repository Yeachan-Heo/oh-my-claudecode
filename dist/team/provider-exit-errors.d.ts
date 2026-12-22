import type { CliAgentType } from './model-contract.js';
/**
 * Fixed code for the known error a provider that exited at startup left on its pane. Every supervised
 * launch types a start command naming its attempt's directory (`launch-attempts/<id>/bootstrap.json` on
 * POSIX, `launch-attempts\<id>\launch.cmd` on native Windows), so only output after the last line naming
 * this attempt id is read, and only its last `Error:` message (with its wrapped rows) is classified: an
 * error of an earlier command or attempt, an earlier mention of the same words, or a later different error
 * yields no code.
 */
export declare function providerExitErrorFromPane(agentType: CliAgentType, attemptId: string, captured: string): string | undefined;
/**
 * Read the pane of a provider that exited and classify it. Only providers with known errors are read,
 * and the read is bounded: it is a diagnosis, and a capture that never answers (cmux has no timeout of
 * its own) must not hold up the cleanup that follows.
 */
export declare function readProviderExitError(agentType: CliAgentType, attemptId: string, capture: () => Promise<string>, timeoutMs?: number): Promise<string | undefined>;
