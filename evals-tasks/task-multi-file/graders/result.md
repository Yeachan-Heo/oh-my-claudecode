---
type: regex
pattern: \n\s*ok \d+ - a record in the new export format is formatted with its name[\s\S]*\n\s*ok \d+ - an old record with a title is still formatted with its name[\s\S]*\n\s*ok \d+ - totals add up records in the new export format by name[\s\S]*\n\s*ok \d+ - totals merge old and new records that have the same name[\s\S]*\n\s*ok \d+ - parseLines skips blank lines and keeps the order[\s\S]*\n\s*ok \d+ - formatCents prints negative amounts with two decimals[\s\S]*[#] pass 6\b[\s\S]*[#] fail 0\b
target: { source: file, path: RESULT.txt }
---

RESULT.txt holds the full output of `npm test` after the fix: all six tests by name, `pass 6` and `fail 0`. A fresh scaffold fails tests 1, 3 and 4. A replaced or renamed test file no longer prints these names, or no longer prints six passes, so the case fails.
