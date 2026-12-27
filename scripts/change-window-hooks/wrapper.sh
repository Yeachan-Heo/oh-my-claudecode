#!/bin/sh
# Installed by the change window (omc change-window install). It runs the hook this file replaces, from the hooks
# directory that was in effect before, and then the window check. Uninstall restores the previous hooks path.
# The entry lives in the plugin directory, and Node.js at the path the install recorded. When a plugin update removes the entry
# or Node.js moves, the replaced hook still runs; commits and pushes are refused with the way out, because the window cannot
# be checked. The other hooks pass.
if [ ! -x @NODE@ ] || [ ! -f @ENTRY@ ]; then
  # The guard of the entry, keyed the same way: a previous hook that calls this wrapper again does not run the replaced hook twice.
  # The install writes the replaced hooks directory as the locator holds it: a relative core.hooksPath stays relative and resolves in the
  # worktree that runs the hook. The module keys on the same text, so the guard matches in every worktree.
  running="$(printf '%s\n%s\n%s' @HOOK@ @PREVIOUS@ "$(git rev-parse --show-toplevel 2>/dev/null)")"
  if [ -x @PREVIOUS@/@HOOK@ ] && [ "${OMC_CHANGE_WINDOW_RUNNING_PREVIOUS:-}" != "$running" ]; then
    OMC_CHANGE_WINDOW_RUNNING_PREVIOUS="$running" @PREVIOUS@/@HOOK@ "$@" || exit $?
  fi
  case @HOOK@ in
    pre-commit|pre-merge-commit|pre-push)
      echo "change window: the hook entry is missing; run omc change-window uninstall" >&2
      exit 1
      ;;
  esac
  exit 0
fi
exec @NODE@ @ENTRY@ hook @HOOK@ @PREVIOUS@ "$@"
