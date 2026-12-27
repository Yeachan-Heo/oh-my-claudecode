# Weekly digest budget

The budget sets how long one week's digest may be. The row count is the `rows` value of that week in the JSON line that `split-weeks.mjs --out` prints, the number of timeline rows in the week.

| rows in the week | digest length |
|---|---|
| 1 to 20 | 150 to 250 words |
| 21 to 60 | 250 to 400 words |
| 61 and more | 400 to 600 words |

- The `Where We Are` section of the last week is 300 to 500 words and is not part of the carry-forward.
- The carry-forward block of every other week is at most 350 words; `split-weeks.mjs --carry` cuts it to that length.
- These numbers are the defaults of this skill. A digest outside its band is reported with its word count, not cut silently.
