#!/bin/sh
# Installed by the change window in strict mode. It refuses an SSH push while the window blocks, and otherwise runs
# the core.sshCommand that was in effect before the install.
@NODE@ @ENTRY@ ssh "$@" || exit $?
exec sh -c @COMMAND@ sh "$@"
