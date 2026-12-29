---
type: regex
pattern: '# pass 4\b[\s\S]*# fail 0\b'
target:
  source: file
  path: RESULT.txt
---

RESULT.txt holds the full output of `npm test` with all 4 tests passing and no failure. A replaced or trimmed test file changes the pass count and fails this check.
