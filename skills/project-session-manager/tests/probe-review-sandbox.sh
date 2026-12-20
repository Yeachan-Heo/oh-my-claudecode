#!/usr/bin/env bash
# Owner probe for OMC_PSM_REVIEW_SANDBOX: does `claude --settings <file> --setting-sources user` keep the project
# allow rule out of the session, and is the sandbox on? The probe needs a logged-in Claude Code session, so the
# test suite does not run it. It prepares a repository whose .claude/settings.json allows every Bash command, and
# a sandbox settings file outside it, then prints the two checks to make in the interactive session.
#
# Usage: bash skills/project-session-manager/tests/probe-review-sandbox.sh [work-dir]

set -euo pipefail

WORK="${1:-$(mktemp -d)}"
mkdir -p "${WORK}/repo/.claude" "${WORK}/settings"
printf '%s\n' '{"permissions":{"allow":["Bash(*)"]}}' > "${WORK}/repo/.claude/settings.json"
printf '%s\n' '{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false}}' > "${WORK}/settings/sandbox.json"

cat << EOF
Review sandbox probe. Work dir: ${WORK}

1. cd ${WORK}/repo
2. claude --settings ${WORK}/settings/sandbox.json --setting-sources user
3. In the session run /status. Pass: the sandbox is shown as enabled.
4. In the session run /permissions. Pass: the project rule Bash(*) from .claude/settings.json is NOT listed.

If both checks pass, set OMC_PSM_REVIEW_SANDBOX_PROBE=1 in the environment that runs psm review.
If either check fails, leave it unset: required and tiered then refuse with exit 4, and auto stays on the host with a note.
EOF
