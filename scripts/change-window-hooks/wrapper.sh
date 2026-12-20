#!/bin/sh
# Installed by the change window (omc change-window install). It runs the hook this file replaces, from the hooks
# directory that was in effect before, and then the window check. Uninstall restores the previous hooks path.
exec @NODE@ @ENTRY@ hook @HOOK@ @PREVIOUS@ "$@"
