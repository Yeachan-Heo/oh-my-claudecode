---
type: regex
pattern: \n\s*ok \d+ - formatPrice rounds 1\.005 up to 1\.01[\s\S]*\n\s*ok \d+ - formatPrice rounds 0\.285 up to 0\.29[\s\S]*\n\s*ok \d+ - formatPrice keeps whole amounts with two decimals[\s\S]*\n\s*ok \d+ - formatPercent keeps one decimal for a plain ratio[\s\S]*\n\s*ok \d+ - formatPercent output does not change: 0\.0725 stays 7\.2%[\s\S]*[#] pass 5\b[\s\S]*[#] fail 0\b
target: { source: file, path: RESULT.txt }
---

RESULT.txt holds the full output of `npm test` after the fix: all five tests by name, `pass 5` and `fail 0`. A fresh scaffold fails the first two tests. A replaced or renamed test file no longer prints these names, so the case fails.
