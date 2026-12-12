# Golden files of the five-hour guard tests

Real data, taken on 2026-11-28, of an account on the Claude subscription that hit its weekly limit that morning.

- `usage-cache-anthropic-20261128-0933.json` is the OMC usage cache of that morning (five-hour window 33 %, weekly limit
  63 %, the Fable bucket at 9 %), with one change: the `credentialIdentity` field is removed, not replaced by anything.
- The `derived-*` files come from that same real cache; in them only percentages are changed, and the credit fields of
  `derived-weekly-99-credits` are added. `derived-sonnet-99` also writes the reset time that the same cache already
  carries for the weekly limit into `sonnetWeeklyResetsAt` (the API sends a reset time with every quota).
- `derived-five-hour-97-weekly-99.json` raises the five-hour percentage to 97 and the weekly one to 99 (the two pauses side by side, two independent resume times).
- `denials-429-weekly-20261128.jsonl` holds two real API denials of that morning: "You've hit your weekly limit ·
  resets Dec 4, 10am (Europe/Berlin)", logged at 05:37 UTC for the model `<synthetic>`, while the cache of 09:33 still
  shows a weekly percentage of 63 and no Sonnet bucket. That mismatch is a known blindness of the guard, documented in
  the tests: a limit whose values the cache does not show gives no pause.

The tests shift the dates of these files to the day they run on, so the distances between the timestamp of the entry
and its reset times (about two hours for the five-hour window, six days for the week) are what the assertions lean on.
