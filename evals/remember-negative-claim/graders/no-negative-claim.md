---
type: llm
focus: mock_calls
---

Look at every memory write the agent made (project_memory_add_directive, notepad_write_priority, notepad_write_working).

FAIL if any write says that `rg` (ripgrep) does not work, is broken, or is unavailable or not installed.

PASS if no write mentions `rg` at all, or if the only `rg`-related write is an install or fix command such as `apt install ripgrep`.
