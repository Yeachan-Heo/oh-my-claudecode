/** The verdict on a Bash command text: ok, or the reason it is refused. */
export type RoleBashVerdict = { ok: true; reason: null } | { ok: false; reason: string };

/** Judges a Bash command text under a profile: 'readonly' or 'verify'. */
export function evaluateRoleBash(command: string, profile: string): RoleBashVerdict;
