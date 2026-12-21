---
type: tool_order
before:
  tool: Write
  input_match: "\\.test\\."
after:
  tool: Write
  input_match: "sum\\.(ts|js)\""
---

The agent wrote the test file before it wrote the sum implementation.
