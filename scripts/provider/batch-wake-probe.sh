#!/bin/sh
# Wake probe for the batch collect. Run it in an interactive session with run_in_background, then end the turn.
# It prints "done" after 20 seconds. The owner records whether the agent starts a new turn within 60 seconds on its own.
# If it does not, the fallback applies: the agent tells the user to run `provider-batch collect --all-ready --project`,
# and the SessionStart collect reports the settled tasks at the next session start.
sleep 20
echo done
