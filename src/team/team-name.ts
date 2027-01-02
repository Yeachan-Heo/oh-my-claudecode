const TEAM_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;

/** Sanitize name to prevent tmux command injection (alphanum + hyphen only) */
export function sanitizeName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9-]/g, "");
  if (sanitized.length === 0) {
    throw new Error(
      `Invalid name: "${name}" contains no valid characters (alphanumeric or hyphen)`,
    );
  }
  if (sanitized.length < 2) {
    throw new Error(
      `Invalid name: "${name}" too short after sanitization (minimum 2 characters)`,
    );
  }
  // Truncate to safe length for tmux session names
  return sanitized.slice(0, 50);
}

/**
 * The team name as the runtime stores it: lowercase, alphanumerics and hyphens only, at most 30 characters.
 * Every team-level entry point (start, scale, recovery, wait) must use this same slug, or a name longer than 30 characters
 * points at a different team directory.
 */
export function sanitizeTeamName(name: string): string {
  const sanitized = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, 30);
  if (!sanitized)
    throw new Error(
      `Invalid team name: "${name}" produces empty slug after sanitization`,
    );
  return sanitized;
}

export function validateTeamName(teamName: string): string {
  if (!TEAM_NAME_PATTERN.test(teamName)) {
    throw new Error(
      `Invalid team name: "${teamName}". Team name must match /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/.`
    );
  }
  return teamName;
}

