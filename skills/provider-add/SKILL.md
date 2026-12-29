---
name: provider-add
description: Connect a model provider to OMC with the import, proxy and doctor commands. Previews the profile, writes it only after an explicit yes, and runs one paid smoke test only after a second explicit yes. The user saves the key outside the chat. Manual only.
argument-hint: "[provider link, JSON file, or local server]"
disable-model-invocation: true
---

# Provider Add

Connect one model provider to OMC by running the existing provider commands. Show each result, change nothing without the user's answer, and never ask for a key.

## Commands

Use only these commands. Each block is a complete Bash call: it locates the OMC root first, because every Bash call is a new shell. `<source>` stands for one source from the list below.

Preview (writes nothing). Without `--yes` and without a terminal, the command prints the preview and exits 3. Exit 3 is the expected result of this step.

```bash
for R in "${CLAUDE_SKILL_DIR}/../.." "${CLAUDE_PLUGIN_ROOT}" "${OMC_PLUGIN_ROOT:-}"; do [ -f "$R/scripts/provider/provider-import.cjs" ] && break; R=; done; [ -n "$R" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true,env:{...process.env,NoDefaultCurrentDirectoryInExePath:"1"}}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && [ -f "$N/oh-my-claude-sisyphus/scripts/provider/provider-import.cjs" ] && R="$N/oh-my-claude-sisyphus"; }
if [ -n "$R" ]; then OMC_PROVIDER_IMPORT=1 node "$R/scripts/provider/provider-import.cjs" <source> --key-env NAME; else echo "provider-add: scripts/provider not found"; fi
```

Write, only after Yes: the same command with `--yes` added.

```bash
for R in "${CLAUDE_SKILL_DIR}/../.." "${CLAUDE_PLUGIN_ROOT}" "${OMC_PLUGIN_ROOT:-}"; do [ -f "$R/scripts/provider/provider-import.cjs" ] && break; R=; done; [ -n "$R" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true,env:{...process.env,NoDefaultCurrentDirectoryInExePath:"1"}}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && [ -f "$N/oh-my-claude-sisyphus/scripts/provider/provider-import.cjs" ] && R="$N/oh-my-claude-sisyphus"; }
if [ -n "$R" ]; then OMC_PROVIDER_IMPORT=1 node "$R/scripts/provider/provider-import.cjs" <source> --key-env NAME --yes; else echo "provider-add: scripts/provider not found"; fi
```

- Source, one of:
  - a link: `'omc://provider?...'` or `'ccr://provider?...'`, as the single positional argument;
  - a JSON file with a `provider` object (`name`, `base_url`, `protocol`, `models`): `--file PATH`;
  - a local server with no key: `--file PATH --loopback --context-window N`, with no key flag.
- Key source, one of: `--key-env NAME` (the name of a variable the user sets outside the chat) or `--key-file PATH` (a file that holds only the key). A local server takes no key flag.
- Several models without tiers: `--opus ID --sonnet ID`, optionally `--haiku ID`.
- Replace an existing profile of the same name: `--replace`, only after an explicit yes to replace it.

Start the local gateway for the profile:

```bash
for R in "${CLAUDE_SKILL_DIR}/../.." "${CLAUDE_PLUGIN_ROOT}" "${OMC_PLUGIN_ROOT:-}"; do [ -f "$R/scripts/provider/provider-import.cjs" ] && break; R=; done; [ -n "$R" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true,env:{...process.env,NoDefaultCurrentDirectoryInExePath:"1"}}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && [ -f "$N/oh-my-claude-sisyphus/scripts/provider/provider-import.cjs" ] && R="$N/oh-my-claude-sisyphus"; }
if [ -n "$R" ]; then node "$R/scripts/provider/provider-proxy.mjs" start --profile NAME; else echo "provider-add: scripts/provider not found"; fi
```

Smoke test, one paid request:

```bash
for R in "${CLAUDE_SKILL_DIR}/../.." "${CLAUDE_PLUGIN_ROOT}" "${OMC_PLUGIN_ROOT:-}"; do [ -f "$R/scripts/provider/provider-import.cjs" ] && break; R=; done; [ -n "$R" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true,env:{...process.env,NoDefaultCurrentDirectoryInExePath:"1"}}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && [ -f "$N/oh-my-claude-sisyphus/scripts/provider/provider-import.cjs" ] && R="$N/oh-my-claude-sisyphus"; }
if [ -n "$R" ]; then OMC_PROVIDER_PROFILE=NAME node "$R/scripts/provider/provider-task.cjs" doctor; else echo "provider-add: scripts/provider not found"; fi
```

`NAME` is the profile name that the preview prints (`profile NAME in FILE`).

## Steps

1. **Choose the provider.** Ask which source the user has: a link, a JSON file, or a local server (Ollama, llama.cpp, LM Studio). Name what is missing. The protocol must be `anthropic_messages`, `openai_chat_completions` or `openai_responses`; Gemini protocols are refused.
2. **The user saves the key outside this chat.** Tell the user to set the key in an environment variable and pass its name with `--key-env`, or to store it in a file holding only the key and pass the path with `--key-file`. A local server needs no key. If the user pastes a key into this chat, do not use it and do not write it anywhere; tell the user to revoke that key and create a new one, because it is now in the chat log.
3. **Preview.** Run the preview command and show its output verbatim: profile name, file, address, protocol, `wireApi`, models, key source and any not-imported fields. Exit 3 means nothing was written.
4. **Consent.** Use AskUserQuestion with **No (default)** - Nothing changes. **Yes** - Write this profile. Run the write command only after Yes, and show its output. An answer to another question is not consent. Exit 1 means not confirmed; exit 2 means refused, so show the message verbatim and do not retry with other flags. An existing profile of the same name makes the write exit 2 with nothing written; then show the message and ask with AskUserQuestion: **No (default)** - Keep the existing profile. **Yes** - Replace it; run the write with `--replace` only after that Yes. The replaced profile keeps only `baseUrl`, `apiKey`, `models` and, if given, `contextWindow`.
5. **Local translated model.** When the profile has a `wireApi` other than `anthropic` (`openai_chat_completions` or `openai_responses`), say before the next step that it serves the provider workers only. The main session refuses it (exit 2) unless the user sets `OMC_PROVIDER_TRANSLATED_MAIN=1` in their own environment. Do not set that variable for the user.
6. **Start the gateway.** Use AskUserQuestion with **No (default)** - Stop here; the profile is written and no gateway runs. **Yes** - Start the gateway. Run the `start` command only after Yes, and show its output. If it reports a missing key, name the variable or key file. A variable (`--key-env`) set after Claude Code started needs a restart from a shell that has it; after it or a key-file fix, ask again and run `start` only after a new Yes.
7. **Warn and ask.** Say that the next command sends one paid request to the provider (`Reply with just: ok`) and that it uses the profile's model. Use AskUserQuestion with **No (default)** - Stop here; the profile is written and the gateway runs. **Yes** - Send one request. Run the doctor command only after Yes.
8. **Smoke test.** Run the doctor command and show its output verbatim. `provider-task doctor: OK: model ...` means the profile answers. Other output names the failure class; a quota message is a pause, not a configuration error. Exit 127 means no usable `claude` binary.

## Rules

- Never ask the user to paste a key, token or secret. If a key is missing, name the variable or key file and say the user sets it outside the chat.
- Never print a value read from the profiles file or a key source; report only the field names and `set` or `not set`.
- Never edit the profiles file by hand. Only `provider-import.cjs` writes it.
- Never write a new connection test. Use only the doctor command above.
- Show a non-zero exit output verbatim in steps 3, 4, 6 and 8.
- Never run `--yes`, `--replace` or the doctor command without the consent of that step.
- A link that contains `'`, a space, a tab or a newline is never run. Ask the user for a JSON file and use `--file PATH` instead.
