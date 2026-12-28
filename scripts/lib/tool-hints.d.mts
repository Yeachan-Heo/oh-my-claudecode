/**
 * The large-output hint of a Bash call. Null when the call gets no hint (a call with a pipe, a redirect or a list operator is not judged).
 * commit() writes the session's marker, after which the session gets no further hint.
 */
export function sandboxHint(options: {
  command: string;
  cwd: string;
  stateDir: string;
  sessionId: string;
}): { text: string; commit: () => void } | null;
