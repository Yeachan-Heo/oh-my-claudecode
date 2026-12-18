#!/bin/sh
# Fake ssh for the ssh file tools. Copied into a temporary bin directory and named ssh; OMC_SSH_BIN points at it.
# Every call appends one line to FAKE_SSH_CALLS when that variable is set. FAKE_SSH_MODE=unreachable exits 255 at once,
# the way ssh reports a failed connection. Otherwise the options are skipped up to "--", the target is dropped, and the
# remote command runs locally through sh, so the remote python3 runs on the test machine.
if [ -n "$FAKE_SSH_CALLS" ]; then
  printf 'call\n' >> "$FAKE_SSH_CALLS"
fi
if [ "$FAKE_SSH_MODE" = "unreachable" ]; then
  echo "ssh: connect to host example.com port 22: Connection refused" >&2
  exit 255
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    *) shift ;;
  esac
done
shift
exec sh -c "$1"
