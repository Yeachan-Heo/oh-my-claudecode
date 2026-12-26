# Settings Schema

This page documents OMC-owned configuration keys in the standard OMC config files:

- Project: `.claude/omc.jsonc`
- User: `~/.config/claude-omc/config.jsonc`

Project config overrides user config.

## Editor completion

`omc config --add-schema` (user config) or `omc config --add-schema --project` (project config) adds the `$schema` key. It creates a missing file with only that key, keeps comments and other keys, and does nothing when `$schema` is already set. The key can also be written by hand:

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/Yeachan-Heo/oh-my-claudecode/main/docs/schemas/omc.schema.json"
}
```

OMC does not read `$schema`; the editor uses it to suggest keys and flag errors. The schema describes the `main` branch, so a released version may differ from it.

VS Code downloads a schema only from a trusted domain. Choose "Configure Trusted Domains" when it asks, or add this to your VS Code settings:

```json
"json.schemaDownload.trustedDomains": {
  "https://raw.githubusercontent.com/Yeachan-Heo/oh-my-claudecode/": true
}
```

## `omc.companyContext` / `companyContext`

Issue #2692 and the PR #2694 follow-up review refer to this setting as `omc.companyContext`.
In the current OMC config surface, the same block is written as the top-level
`companyContext` object inside the OMC config files above.

```jsonc
{
  "companyContext": {
    "tool": "mcp__vendor__get_company_context",
    "onError": "warn"
  }
}
```

### Fields

| Field | Type | Required | Default | Meaning |
|-------|------|----------|---------|---------|
| `tool` | `string` | No | none | Full MCP tool name to call, for example `mcp__vendor__get_company_context` |
| `onError` | `"warn" \| "silent" \| "fail"` | No | `"warn"` | How prompt workflows react when the configured company-context tool call fails |

### Behavior

- If `companyContext` is omitted, the feature is off and workflows continue normally.
- If `tool` is configured, supported workflow prompts may call that MCP tool at their documented stage.
- `onError: "warn"` notes the failure and continues.
- `onError: "silent"` continues without an extra note.
- `onError: "fail"` stops and surfaces the tool-call error.

This remains a prompt-level workflow contract, not runtime enforcement. For the
full interface, trust boundary, trigger stages, and residual risk, see
[`company-context-interface.md`](./company-context-interface.md).

## `keywordDetector.disabled`

Opt out of auto-routing for specific keyword-detector skills without turning the
whole hook off. The UserPromptSubmit keyword detector routes shipped skill names
such as `ralph`, `autopilot`, `ralplan`, `deep-interview`, `ai-slop-cleaner`,
`tdd`, `code-review`, `security-review`, `deepsearch`, and
`analyze`. List the routed skill names to suppress here.

Read from the OMC config surface above, project `.claude/omc.jsonc` first, then
user `~/.config/claude-omc/config.jsonc` (project takes precedence).

```jsonc
{
  "keywordDetector": {
    // routed skill names to stop auto-routing; "cancel" cannot be disabled
    "disabled": ["deepsearch"]
  }
}
```

### Behavior

- Omitted or empty array: no change, every keyword routes as before.
- A listed skill is dropped before conflict resolution, so neither its magic-keyword invocation nor its mode-injection context is emitted.
- `cancel` is never disableable, even if listed: it is the emergency stop for active modes.
- To disable all keyword routing at once instead, set `OMC_SKIP_HOOKS=keyword-detector`.

## `autopilot.workflows`

Define reusable, named fixed-stage profiles for `/autopilot`. A profile is selected
only with `/autopilot --workflow <name> <task>`; names do not create commands,
modes, state files, or plugins.

Runtime support for named profiles requires Linux with the `flock` utility in v1. Unsupported environments reject explicit `--workflow` activation before creating or changing autopilot state; this does not affect legacy autopilot invocations.

```jsonc
{
  "autopilot": {
    "workflows": {
      "plan-build-qa": {
        "version": 1,
        "stages": ["ralplan", "execution", "qa"]
      }
    }
  }
}
```

### Profile contract

- `workflows` is an object map. Names must match `^[a-z][a-z0-9-]{0,62}$` and
  cannot use built-in stage, autopilot, mode, or deprecated alias names (including
  `autopilot`, `ralplan`, `execution`, `ralph`, `qa`, `ultrawork`, and
  `ultrapilot`).
- Each profile has exactly two required fields: `version`, which must be the number
  `1`, and `stages`.
- `stages` must be exactly one of these sequences:
  - `["ralplan", "execution"]`
  - `["ralplan", "execution", "ralph"]`
  - `["ralplan", "execution", "qa"]`
  - `["ralplan", "execution", "ralph", "qa"]`
- Unknown profile fields are rejected. In particular, `stageModels` is not
  supported in v1; workflow-specific model routing, inline execution, arbitrary
  stages, and dynamic commands/modes are intentionally deferred.

### Source and merge behavior

User and project workflow blocks are independently validated before configuration
merge. Errors identify the source (`user` or `project`) and the failing profile
path. Different names compose. When project and user configuration define the same
name, the project profile replaces the entire user profile rather than merging its
fields. Environment variables do not define or replace workflow profiles.

When no profiles are configured, `/autopilot` keeps its existing behavior.

## Jev variables in the `env` block

Jev reads the variables below from the process environment first. A variable that is unset or empty there is read from the `env` block of the settings file in the Claude Code configuration directory (`settings.json` in `CLAUDE_CONFIG_DIR`, default `~/.claude`), the same block the hooks receive. Put them in that block so that every session sees them. The one exception is `TYPESAFE_API_KEY`: an empty value in the process environment stays empty, so the key of the settings is read only when the process environment does not set the variable at all. The hooks read the block at session start; the HUD reads it at each refresh, so a change can show in the HUD before a running session restarts. Project settings (`.claude/settings.json`) are not read by `omc jev status`, `omc doctor jev` or the HUD. See [Jev judgment points](JEV.md#jev-judgment-points) for the complete variable list.

| Variable | Default | Meaning |
|----------|---------|---------|
| `TYPESAFE_API_KEY` | none | Key sent as a bearer token, except to a literal loopback endpoint (`127.0.0.1` or `[::1]`), which needs no key and gets none. A key alone sends nothing: a point must be enabled through `OMC_JEV` or `OMC_JEV_PROFILE`. |
| `OMC_JEV` | unset (no point runs unless `OMC_JEV_PROFILE` is set) | `off` switches every point off. A comma-separated list of points turns them on in shadow mode; `point:active` makes one active. `all` enables every point except `delegation` and `session-routing`, which need their own entry. Unknown names are ignored. |
| `OMC_JEV_PROFILE` | unset (no profile) | Opts a set of points in, in shadow: `evidenced` (the points with status `opt-in-evidenced`) or `all-shadow` (every point except the named-only and the retired ones). Applied before `OMC_JEV`, whose entries decide the points they name. No profile enables active, and a key or a literal loopback endpoint is still required. An unknown value adds no points and is reported once per process on stderr (not under `OMC_JEV_QUIET=1`). |
| `OMC_JEV_ENDPOINT` | `https://api.typesafe.ai/v1/systemone` | Address of the Jev API. `omc doctor jev` probes it only when it is https or plain http to a loopback host (`localhost`, `127.0.0.1`, `[::1]`). The key rule counts only the literal addresses `127.0.0.1` and `[::1]` as loopback: no key is needed or sent there. When the process environment leaves it unset or empty, the value of the settings is used. A key from the process environment is then sent to that address, unless it is a literal loopback one. |
| `OMC_JEV_MODEL` | `jev-latest` | Model named in each request. Pin a version when a threshold was tuned to one version. |
| `OMC_JEV_TIMEOUT_MS` | `2000` | Timeout of one call, in milliseconds. The doctor's probe uses the same value. |
| `OMC_JEV_MAX_REQUESTS` | `0` (no limit) | Request cap of one process. |
| `OMC_JEV_BREAKER` | off | `1` turns on the circuit breaker shared by every process of the machine. After a 429 or 5xx response it holds requests back for 60 seconds, and after 401, 402 or 403 for 600 seconds, unless the response gives a usable `Retry-After` (capped at 1800 seconds). |
| `OMC_JEV_MAX_RPM` | none (no limit) | Requests per UTC minute for the whole machine, by point priority. |
| `OMC_JEV_BREAKER_DIR` | `~/.omc/state/jev/breaker` | Replaces the breaker's state directory; meant for tests. |
| `OMC_STATE_DIR` | unset (`.omc/` in the project) | Centralized OMC state root, `$OMC_STATE_DIR/<project>/`. parseJevConfig computes the default Jev log directory (`state/jev`) under it. The Jev commands read this variable from the env block of settings.json, as they read the Jev variables. |
| `OMC_DISABLE_MULTIREPO` | unset | `1` turns off the workspace marker (`.omc-workspace`), so the OMC root is not taken from it. The Jev commands read it from the env block of settings.json when the process environment does not set it. |
| `OMC_JEV_LOG_DIR` | `state/jev` under the OMC root | Directory of the Jev logs, including `shadow.jsonl`. |
| `OMC_JEV_DIAG` | off | `1` writes one row per request to `diag.jsonl` in the Jev log directory: a held-back request (`event` `skip-circuit-open` or `skip-cap`), a failed one (`failure`, with its HTTP status or no-response error and the breaker's end) or a sent one (`sent`). Rows hold ids and error fields, never the state. Only the resolver script (`scripts/jev-resolve.mjs`, which the hook scripts use) writes them. The file rotates under `OMC_JEV_LOG_MAX_MB`. |
| `OMC_JEV_LOG_MAX_MB` | unset (no rotation) | Size limit in MiB of each Jev log file; a larger file is renamed before the next append. |
| `OMC_JEV_QUIET` | unset | `1` silences the stderr warnings about these variables. |

### Commands that read these variables

- The HUD element `jev` (`omcHud.elements.jev`, on by default) reads the same variables from the process environment and the env block of the user settings file, and the breaker file only while a point runs and a breaker is configured. It reads files only, sends no request and starts no process. It shows nothing while no judgment point runs; otherwise it shows the number of points in state `active` and `shadow`, and, while the breaker is open, `breaker open until HH:MM` (local time; `HH:MM on YYYY-MM-DD` when the breaker runs past midnight): yellow when the breaker holds back only low-priority points, red otherwise. By default it is the last element of the main line. `layout.main` shows it only when it lists `jev`; `elementOrder` places it where it lists it, and otherwise after the listed elements. It never shows the key or the endpoint.
- `omc jev status [--json]` prints the state of each point (`off`, `shadow` or `active`) with its status in the judgment-point registry (a `retired` point is shown as `retired`, or as `retired, enabled` when it runs), the breaker and whether it is open, the requests the limit granted in the current UTC minute, the profile of `OMC_JEV_PROFILE` (`none`, its name, or the name marked `unknown, ignored`), the endpoint, the requested model and the last served model, the last degraded row of the shadow log, the log directory it reads and the settings file the env block was read from (`read`, `not found` or `unreadable`; unreadable: the file cannot be read, is not valid JSON, is not a JSON object, or its env block is present and is not an object). The last served model and the last degraded row are searched in the shadow log, then in its rotated archives (`shadow-<stamp>-<pid>.jsonl`, newest first by the stamp in the name; the archives that share a stamp are read together, and each field takes the row with the latest `ts` among them, so the process ID decides nothing); the search reads at most 256 KiB of log files in all, the live file and the archives together, so an archive is read only with what the live file leaves of that budget; when the budget runs out inside a group of archives that share a stamp, the group's later archives are not read, and its fields come from the part of the group that was read; a read that starts inside a file also reads the one byte before its start, which decides whether the first row is whole and is not counted in the 256 KiB; a link, a FIFO or a directory under an archive name is not read. It reads files only and sends no request; a file that is not regular (a named pipe, a device or a directory) is not waited for and counts as unreadable, or as having no rows, where the status reads it. It shows whether the key is set, never its value or a part of it. When a property name of its JSON holds a part of the key, `--json` prints the literal `null` instead of the object, with the same exit code.
- `omc doctor jev [--json]` checks the key, the enabled points, the endpoint and the model. It sends one probe request, with a fixed question and no user data, and only when a key is set or the endpoint is a literal loopback address (127.0.0.1 or [::1], which needs no key and is sent none), Jev is not off, a point is enabled and the endpoint is https or a loopback host. Of a 2xx answer it reads the body up to 64 KiB, and a longer body is not read. It shows only the model name, cleaned as the log cleans it; a name longer than 100 characters, one that holds part of the key, or one with characters other than letters, digits and `. _ : / @ + -` is withheld. The model is compared with the calibration version the registry records for the enabled points: a difference is a warning; a calibration version the registry does not record is information, not a warning; a retired point is not compared. The rest of the body is never printed. A failed probe is a warning; the exit code is 1 only when the configuration cannot be read. An unreadable settings file (see the status line above) is such a case: the doctor stops with the file named on stderr and exit code 1, also when the variables are in the process environment. A settings file that does not exist is not an error. When a property name of its JSON holds a part of the key, `--json` prints the literal `null` instead of the object, with the same exit code.
