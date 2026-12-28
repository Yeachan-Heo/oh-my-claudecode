---
allowed_tools: [Read, Glob, Grep, Edit, Write, Bash]
max_turns: 40
timeout_seconds: 900
---

Some price labels are rounded wrong. formatPrice(1.005) shows 1.00, but it should show 1.01, and formatPrice(0.285) shows 0.28 instead of 0.29. Please fix the rounding in the project. The percent formatter must keep rounding as it does now.

When you are done, run `npm test` and save its full output to RESULT.txt, even if some tests fail.
