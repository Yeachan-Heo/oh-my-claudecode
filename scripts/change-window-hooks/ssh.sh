#!/bin/sh
# Installed by the change window in strict mode. It refuses an SSH push while the window blocks, and otherwise runs
# the core.sshCommand that was in effect before the install. When Node.js or the entry is gone, a push is refused with
# the way out, and every other SSH command still runs that previous command. The previous command may name this wrapper
# (through GIT_SSH); the variable exported below stops that second run here, so the wrapper never calls itself.
if [ -n "${OMC_CHANGE_WINDOW_SSH_FALLBACK:-}" ]; then
  echo "change window: the SSH wrapper would run itself; GIT_SSH must not name it" >&2
  exit 1
fi
if [ -x @NODE@ ] && [ -f @ENTRY@ ]; then
  @NODE@ @ENTRY@ ssh "$@" || exit $?
else
  case "$*" in
    *git-receive-pack*)
      echo "change window: Node.js or the hook entry is missing; run omc change-window uninstall" >&2
      exit 1
      ;;
  esac
fi
OMC_CHANGE_WINDOW_SSH_FALLBACK=1
export OMC_CHANGE_WINDOW_SSH_FALLBACK
exec sh -c @COMMAND@ sh "$@"
