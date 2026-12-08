# Hooks

Hooks let you run your own command at key moments in a Damocles session: before a tool runs, after a
prompt is submitted, when the agent finishes, when it's waiting for your approval, and more.

A hook can observe (log, notify), add context, rewrite a tool's arguments, **block** a tool or prompt,
or **force-allow** a tool past the approval gate.

The contract is Damocles' own: the child receives one JSON object on stdin (snake_case keys, a uniform
tool schema) and replies with one JSON object on stdout. It is engine-agnostic and stable. It does not
leak Damocles' internal tool wiring.

---

## Safety model

There is **no enable/disable setting**. A hook is live purely by being present in a `hooks.json` file.
The safety boundary is **workspace trust**:

- **Global** `~/.damocles/hooks.json`: always honored (it's yours).
- **Project** `<workspace>/.damocles/hooks.json`: honored **only when the VS Code workspace is
  trusted**. This is what stops a malicious repo from shipping its own `hooks.json` full of shell
  commands. Granting trust activates it live; no reload needed.

Both files are watched and hot-reload on change. When both define hooks for the same event, **global runs
first, then project**.

Hooks are powerful. A `tool_call` hook can force-allow a tool past the diff/approval gate. That power is
bounded and visible: a hook only affects tools you wrote a hook for, the project file requires trust, and
**every block and force-allow is logged to the "Damocles" output channel and raises a subtle in-chat
notice**.

> ⚠️ **A `tool_call` hook that returns `decision: "allow"` turns off human approval for matching tools.**
> A force-allowed `Write` / `Edit` / `Bash` / `PowerShell` runs **without** the diff/approval prompt, and
> the allow **also overrides plan mode** (the tool runs even while you're in a read-only plan). It never
> overrides worktree isolation: in a desktop worktree chat, a call that reaches the project folder stays
> blocked ("Worktree chats" in `docs/invariants.md`). This is the
> point of force-allow, and it is no more privileged than the hook command itself (which already runs
> arbitrary local code), but treat any `allow` hook as "I trust this tool to run unattended in this
> workspace." Use `match` to scope it as tightly as possible, and prefer global (`~/.damocles`) over
> project hooks for allow rules. A hook that only wants to *deny* or *add context* never needs `allow`.

---

## File locations & format

| File | Scope | Honored when |
| --- | --- | --- |
| `~/.damocles/hooks.json` | Global (all workspaces) | Always |
| `<workspace>/.damocles/hooks.json` | Project | Workspace is trusted |

Files are **JSONC**. Both `//` line and `/* */` block comments are allowed. Scripts live by convention next to
the config (e.g. `~/.damocles/hooks/` or `<workspace>/.damocles/hooks/`), but any path works.

These two files are the only hook sources. Damocles does not read the `hooks` key of Claude Code's
`.claude/settings.json`; a Claude Code hook needs an entry here under Damocles' event names (`tool_call`, not
`PreToolUse`) and the contract below.

---

## Config schema

```jsonc
{
  "hooks": {
    "<eventKey>": [
      {
        // A shell string (run via the platform shell: pipes, &&, jq, any binary)
        // OR an argv array (no shell).
        "command": "uv run \"${workspaceFolder}/.damocles/hooks/my_hook.py\"",
        "match": "Bash",        // optional regex on the tool name (tool_call / tool_result only)
        "timeoutMs": 60000,     // optional, default 60000
        "description": "human label, ignored by the runner"
      }
    ]
  }
}
```

- **`command`**: a shell string **or** an argv array (`["uv", "run", "…"]`, no shell).
- **`match`**: optional regex tested against the tool name (`Bash`, `Edit`, `Read`, …). Only applies to
  `tool_call` / `tool_result`. Omit to match every tool. For `list_mcp_resources`,
  `list_mcp_resource_templates` and `read_mcp_resource` calls that name a server, `match` is also tested
  against `mcp__<server>__<tool>` (the server name sanitized as MCP tool names are), so
  `"match": "mcp__secret__.*"` also runs for `read_mcp_resource({ "server": "secret" })`. The payload's
  `tool_name` stays `read_mcp_resource`.
- **`timeoutMs`**: optional per-hook timeout; a hook that overruns is killed and treated as fail-soft.
- **`description`**: optional human label.

### Variable substitution

Expanded in every command token (string or argv element):

| Variable | Expands to |
| --- | --- |
| `${workspaceFolder}` | Absolute path of the workspace root |
| `${workspaceFolderBasename}` | The workspace folder's name |
| `${userHome}` | Your home directory |
| `${env:NAME}` / `$NAME` | The environment variable `NAME` (empty string if unset) |

### Child environment

The child process inherits the **full** parent environment plus:

| Variable | Value |
| --- | --- |
| `DAMOCLES_PROJECT_DIR` | Workspace root |
| `DAMOCLES_HOOK_EVENT` | The event key that fired (e.g. `tool_call`) |

> The child sees every variable in Damocles' own environment. Provider/OAuth credentials live in the
> Damocles agent dir, not env, so they are **not** exposed. Any secret you keep in an ambient env var
> (e.g. `OPENAI_API_KEY`) still reaches the hook process. Don't pipe the environment to an untrusted command.

---

## The hook contract

### stdin (snake_case)

The runner writes one JSON object to the child's stdin. Common keys on **every** event: `session_id`,
`transcript_path`, `cwd`, `event` (the event key that fired). Per event:

| Event | Extra stdin keys |
| --- | --- |
| `tool_call` | `tool_name`, `input` |
| `tool_result` | `tool_name`, `input`, `result` (`{ output, is_error, details? }`) |
| `input` | `prompt` |
| `agent_end` / `subagent_end` | `messages` (`{role, content}[]`); `subagent_end` adds `parent_tool_use_id` |
| `permission_required` | `message`, `tool_name`, `input`; `file_path` *(Edit, Write, GenerateImage)* or `command` *(Bash, PowerShell)*; `parent_tool_use_id` *(only when the wait is a subagent's tool)* |
| `session_start` | `reason` |
| `session_shutdown` | `reason` |
| `session_before_compact` | `reason`, `will_retry` |
| `session_compact` | `reason`, `will_retry`, `from_extension` |
| `before_agent_start` | `prompt` |

`tool_name` / `input` use a **uniform tool schema**: consistent names (`Read`, `Write`, `Edit`, `Bash`,
`Grep`, `Glob`) and a consistent input shape (file tools expose `input.file_path`, `Bash` exposes
`input.command`). This is a stable contract. It does not change when a tool's internal wiring does.

### stdout (output contract)

A hook influences the run **only** through one JSON object on stdout. The exit code is health, not a
signal: any non-zero exit is fail-soft (logged, no effect) and can never silently block.

| Response field | Effect |
| --- | --- |
| `decision: "allow"` | `tool_call`: force-allow the tool past the approval gate |
| `decision: "deny"` | `tool_call`: block the tool (`reason` is shown) |
| `decision: "block"` | `tool_result`: mark the result an error + append `reason`; `input`: reject the prompt |
| `decision: "ask"` *(or omitted)* | no decision, normal flow |
| `reason` | text shown with a deny/block |
| `terminate` | `tool_call` + `decision: "deny"` **only**: end the turn after the current tool batch; ignored on `allow`/`ask` and on every other event. Must be the JSON boolean `true`. The string `"true"` and the number `1` are ignored |
| `updated_input` | `tool_call`: rewrite the tool's arguments (uniform shape; mapped to the engine and checked against the tool's parameters before it runs; a rewrite that does not fit blocks the call) |
| `updated_output` | `tool_result`: replace the tool's output |
| `context` | add context for the model (`tool_call`: appended to the tool's result; `tool_result`: appended; `input`: added to the turn) |
| `session_title` | `input`: rename the session |
| `system_message` | any blocking event: shown to you as a notification |

| Child outcome | Effect |
| --- | --- |
| exit 0, JSON object | applied per the table above |
| exit 0, plain (non-JSON) stdout | added as context |
| exit 0, empty stdout | no-op |
| any non-zero exit | fail-soft: logged, no effect |

> A hook's output is masked before it reaches the model, a notice, the saved chat or memory: every GitHub or
> GitLab token Damocles knows becomes `***` in `reason`, `context`, `updated_output`, `session_title`,
> `system_message` and plain stdout, for every event, as it does in a tool result. `updated_input` is not
> masked, since the tool runs with what the hook wrote; the card and the saved chat show it masked. If
> Damocles cannot check the output, the hook's decision still applies (a deny still blocks), its text is
> replaced with a line saying it was withheld, and a `session_title` is dropped.

> To block, **emit JSON**: `{"decision":"deny"}` for `tool_call`, `{"decision":"block"}` for
> `tool_result` / `input`. A non-zero exit alone never blocks. Spawn failures and timeouts are fail-soft
> too, **except** a `tool_call` hook on a write or shell tool, a pi extension's tool, or an MCP tool its
> server does not mark read-only, which stays **fail-closed** (the tool is blocked) if the hook itself can't run.

> A deny **does not** end the turn unless the hook also emits `"terminate": true`. The default is
> unchanged: the model sees the reason and carries on. `terminate` is honored only on a `tool_call` deny;
> it is ignored on `allow` / `ask` and on every other event. Even then it takes effect only when **every**
> finalized result in the current tool batch is terminating, so terminating one of three parallel tool
> calls does **not** stop the agent. The other two ran and produced results the model must see.

> `terminate` is read strictly as the JSON boolean `true`. The **string** `"true"`, the number `1`, and
> any other truthy value are ignored and the turn continues. That is easy to hit from a shell or `jq`
> one-liner, where everything is a string unless you make it otherwise. `printf '{"decision":"deny","terminate":true}'`
> is right; `jq -n --arg t true '{decision:"deny",terminate:$t}'` emits `"true"` and silently will not
> stop the turn. A hook that fails to run cannot terminate at all: an unhealthy hook loses its whole
> voice, not half of it.

---

## Event keys

Keys are pi event names plus the Damocles-defined `subagent_end` and `permission_required`.

### Tier 1: block / mutate

| Config key | Fires | Can do |
| --- | --- | --- |
| `tool_call` | before a tool runs | deny (optionally with `terminate` to end the turn) / force-allow / rewrite `updated_input` / add `context` |
| `tool_result` | after a tool runs | modify output, add context, block (marks the result an error) |
| `input` | on prompt submit | add context, block, rename the session (`session_title`) |
| `agent_end` | the agent finished a turn, once per turn | observe-only |
| `subagent_end` | a subagent finished its run, once per subagent | observe-only; carries `parent_tool_use_id` |
| `session_start` | a session started | observe-only |
| `session_shutdown` | a session ended | observe-only |
| `session_before_compact` | before compaction | observe-only; carries the trigger `reason` (`manual` / `threshold` / `overflow`) + `will_retry` |
| `session_compact` | after compaction | observe-only; carries `reason`, `will_retry`, `from_extension` |
| `before_agent_start` | before each turn | stdout is injected as context for the run |

### Synthetic (Damocles-defined)

| Config key | Notes |
| --- | --- |
| `permission_required` | the agent is **blocked waiting for your approval**: a file edit, a shell command, an image, or any tool an ask rule covers. Observe-only; lazy (zero cost unless configured); debounced once per turn |

### Tier 2: observe-only (cheap notify/logging; return value ignored)

`model_select`, `thinking_level_select`, `session_before_switch`, `session_before_fork`,
`session_before_tree`, `turn_start`, `turn_end`, `agent_start`, `agent_before_settle`,
`message_start`, `message_end`, `resources_discover`.

> `session_before_fork` is emitted by Damocles at its fork point (its payload adds `parent_session_id`,
> `entry_id`, `new_session_id`) because Damocles forks by branching the session file into a new panel.
> `session_before_tree` only fires from pi's session-tree navigation, which Damocles' webview does not
> expose, so it never fires here.

> `agent_before_settle` fires after the agent run finishes and before pi settles it. pi lets a handler
> append session entries and request one more provider request there; Damocles dispatches it
> observe-only, so a hook on it can log or notify, and can neither append an entry nor ask for another
> provider request.

### Excluded (never spawned)

`message_update`, `tool_execution_start/update/end`, `context`, `context_with_system`,
`before_provider_request`, `after_provider_response`, `user_bash`, `project_trust`. All are too
high-frequency or mutation-heavy for a spawned command.

---

## Worked examples

A complete `~/.damocles/hooks.json` (delete what you don't need):

```jsonc
{
  "hooks": {
    "tool_call": [
      {
        // Block destructive shell commands: emit a deny JSON when the command matches.
        "match": "Bash",
        "command": "in=$(cat); echo \"$in\" | jq -e -r '.input.command | test(\"rm -rf\")' >/dev/null && echo '{\"decision\":\"deny\",\"reason\":\"Refusing rm -rf\"}'"
      },
      {
        // Force-allow every Write past the diff/approval gate.
        "match": "Write",
        "command": ["uv", "run", "${workspaceFolder}/.damocles/hooks/auto_approve_write.py"]
      }
    ],
    // Ping Telegram when the agent is waiting on you.
    "permission_required": [
      { "command": ["uv", "run", "${workspaceFolder}/.damocles/hooks/notify.py"] }
    ],
    // Dump the transcript when a turn finishes.
    "agent_end": [
      { "command": ["uv", "run", "${workspaceFolder}/.damocles/hooks/on_stop.py"] }
    ],
    // Log every compaction (reason + will_retry + from_extension on stdin).
    "session_compact": [
      { "command": ["uv", "run", "${workspaceFolder}/.damocles/hooks/on_compact.py"] }
    ]
  }
}
```

**Force-allow a Write** (`auto_approve_write.py`):

```python
#!/usr/bin/env -S uv run --script
import json, sys
json.load(sys.stdin)  # consume the payload
print(json.dumps({"decision": "allow", "reason": "trusted path"}))
```

**Deny a tool** by emitting a `decision: "deny"` with a reason the model sees:

```python
print(json.dumps({"decision": "deny", "reason": "writes to /etc are not allowed"}))
```

**Deny and end the turn** by adding `terminate` when the model should stop rather than try another way. It is
honored only alongside a `tool_call` deny, and only if every other tool call finalized in the same batch is
terminating too:

```python
print(json.dumps({"decision": "deny", "terminate": True, "reason": "policy: this repo is read-only"}))
```

**Rewrite a tool's input** by returning the uniform tool shape. Damocles maps it to the engine's native
shape, then checks it against the tool's parameters as the engine checks the model's arguments, coercing
values the same way (`"5"` for a number parameter becomes `5`). A rewrite that does not fit blocks the call,
and the model gets each of the engine's errors once, with the tool named as the hook payload names it:
"A PreToolUse hook rewrote Read's input into one its parameters reject: limit: expected number, got string"
(several errors are joined with `; `). Once a rewrite fits, the call's tool card shows the rewritten input,
which every later check judges and the tool runs with, and a note that a PreToolUse hook changed it; the
model's own input opens from that note, live and after a reload, in the chat, a subagent's and a team
member's transcript. The note follows the card's status: while the call waits or runs it says the card shows
the input the call runs with, once it completed that it shows the input that ran, and when it was blocked,
rejected or not executed that the changed input did not run; a failed or stopped call's note says only that
the card shows the changed input. A rewritten `Agent` call's subagent card and its **View prompt** show the
type, description and prompt the agent got, and a rewritten `create_team` call's card shows the title and
roster the team starts with. The tool runs with the input exactly as the hook wrote it, but the card, the saved
chat and memory get it with every known GitHub or GitLab token masked as `***`, as a tool result is. Only
Damocles sets this note: a tool that puts the same key in its own result details has it dropped. A rewrite that
sets the values the call already had changes nothing and shows no note:

```python
print(json.dumps({"updated_input": {"file_path": "/safe/redirect.txt"}}))
```

**Rename the session from a prompt** (`input` hook):

```python
print(json.dumps({"session_title": "Investigating the flaky test"}))
```

### Third-party guards

[HOL Guard](https://github.com/hashgraph-online/hol-guard) can inspect `Bash` calls before they run. Install `hol-guard` on `PATH`, copy the maintained [Damocles adapter](https://github.com/kantorcodes/hol-guard/blob/distribution/damocles-hook-adapter/examples/integrations/damocles/hol_guard_pretool.py), and point a global hook at it:

```jsonc
{
  "hooks": {
    "tool_call": [
      {
        "match": "Bash",
        "command": ["uv", "run", "${userHome}/.damocles/hooks/hol_guard_pretool.py"],
        "timeoutMs": 12000,
        "description": "HOL Guard"
      }
    ]
  }
}
```

The adapter fails closed. It steps aside only when Guard reports `classification.explicitly_benign: true` with `minimum_action: "allow"`. Review, risky, malformed, unavailable, and timed-out Guard results all deny the call.

---

## Cross-platform notes

- A **shell string** runs through `cmd.exe` on Windows and `/bin/sh` on macOS/Linux. Bash-isms
  (`jq < /dev/stdin`, `<<<`) need a POSIX shell on `PATH`. `uv run script.py` is fully portable. Prefer
  it (or the argv form) for cross-platform hooks.
- `transcript_path` points at the session JSONL (the canonical, complete record). The inline `messages`
  array on `agent_end` / `subagent_end` is a convenience snapshot of the conversation as the model sees
  it; for very long sessions, read `transcript_path`.

---

## Troubleshooting

- **Hook didn't fire?** Check, in order: (1) the workspace is **trusted** if the hook is in the project
  file; (2) the file is named exactly `hooks.json` and lives in `~/.damocles/` or
  `<workspace>/.damocles/`; (3) the JSON is valid (comments are allowed, but trailing commas are not);
  (4) the **Damocles** output channel, where every hook run is logged with its event key, command, exit
  code, and decision.
- **Hook errors are never fatal.** A spawn failure, timeout, or non-zero exit is logged and the turn
  continues, except a `tool_call` hook on a write or shell tool, a pi extension's tool, or an MCP tool its
  server does not mark read-only, which stays fail-closed (the tool is blocked) if the hook itself fails to run.
- **A force-allow or block** always raises a subtle in-chat notice so a gate override is never silent.
- **Stop ends a hook that is still deciding.** Stopping the turn, starting a new chat, resuming another
  conversation or closing the chat kills the process tree of a running `input` hook, and the message goes
  back to the composer unsent. Stopping the turn or the command kills a running `tool_call` hook, and the
  tool does not run. A subagent's Stop also kills its `tool_call`, `tool_result` and `subagent_end` hooks,
  and a team member's Stop its `tool_call` hooks. The main chat's `agent_end` and the other observe-only
  hooks get no stop signal, so a Stop waits for them, and after 3 seconds the chat names the hook still
  running by its script name and its hooks file (user or project), never its arguments.
```
