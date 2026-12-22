#!/usr/bin/env bash
# Owner probe for the fallback profile of the account pool. Reads the gateway log of one profile state directory after a
# live turn and prints the outcome that holds. The live turn is run by the owner: a session through the gateway while every
# account of the pool is benched, with a thinking block in the history. This script calls no provider and reads no key.
# Usage: probe-fallback-thinking.sh <profile-state-dir>
set -eu

dir="${1:?usage: probe-fallback-thinking.sh <profile-state-dir>}"
log="$dir/proxy/proxy.log"
if [ ! -r "$log" ]; then
  echo "no gateway log at $log"
  exit 2
fi

awk '
  /held status=400/ { seen = 1; ok = 0 }
  seen && / POST \/v1\/messages .* status=200 / { ok = 1 }
  END {
    if (!seen) print "inconclusive: no 400 answer in the log; run the live turn again while the fallback is active"
    else if (ok) print "opening: a 400 and then a 200 follow in the log; the turn went on. Letting thinking turns use the fallback profile is a code change for the owner to decide."
    else print "closing: a 400 with no 200 after it; the turn failed. Keep the default: the fallback profile takes requests without thinking blocks only."
  }
' "$log"
