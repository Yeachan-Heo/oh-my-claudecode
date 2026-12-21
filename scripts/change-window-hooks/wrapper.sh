#!/bin/sh
# Installed by the change window (omc change-window install). It runs the hook this file replaces, from the hooks
# directory that was in effect before, and then the window check. Uninstall restores the previous hooks path.
# The entry lives in the plugin directory; when a plugin update removes it, the operation is refused with the way out.
if [ ! -f @ENTRY@ ]; then
  echo "change window: the hook entry is missing; run omc change-window uninstall" >&2
  exit 1
fi
exec @NODE@ @ENTRY@ hook @HOOK@ @PREVIOUS@ "$@"
