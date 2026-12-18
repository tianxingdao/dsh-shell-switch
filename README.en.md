# dsh-shell-switch

English | [简体中文](README.md)

Adds a **`bash` tool** and a **Settings → Shell selector** page to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): bash commands run directly in a real shell installed on the machine (Niubash, Git Bash, MSYS2, Cygwin, WSL, or any `bash.exe` on `PATH`).

On Windows the plugin enables its bundled [Niubash](https://github.com/unixwin/niubash) bash by default — ready to use out of the box, with online update and upgrade support. It also ships persistent background jobs with streaming logs. With `dsh-better-sidebar` installed, those jobs get a sidebar panel and new sidebar terminals follow the selected shell by default.

```
Before: "ls" had to be written as Get-ChildItem (pwsh tool), or rely on the MSYS bash
        bundled with other plugins, which often fails inside the DSH sandbox.
After:  "ls" runs in Niubash bash 5.3 directly, with the same output, exit codes
        and spill files as the official bash tool; long-lived background
        processes use the plugin's own bg_* tools.
```

## Screenshots

**Settings → Shell selector**: one dropdown lists every shell on the machine, grouped as "Embedded bash (bundled) / Bash-compatible / PowerShell series / Detected but not bash", each with its version.

![Shell selector](docs/screenshots/shell-picker.png)

**Embedded bash (bundled)**: the plugin can ship its own Niubash bash — ready to use on Windows. It supports **online update check, one-click upgrade, and rollback** (see "Embedded Niubash" below).

![Embedded bash card (current version / update to a new version / roll back to the old one)](docs/screenshots/embedded-update.png)

**Background jobs sidebar (requires `dsh-better-sidebar`)**: per-conversation / all-conversations views, running / finished groups; expand a job for a **terminal-style streaming log** (line numbers, ANSI colors, follow, search, copy, download, fullscreen) with one-click stop.

![Background jobs panel](docs/screenshots/bg-jobs-panel.png)

---

## Contents

- [Why this exists](#why-this-exists)
- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Usage](#usage)
  - [Background jobs (persistent sessions)](#background-jobs-persistent-sessions)
- [How it works](#how-it-works)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [Shell detection and compatibility](#shell-detection-and-compatibility)
- [Sandbox and permissions](#sandbox-and-permissions)
- [Known limitations](#known-limitations)
- [Uninstalling and restoring pwsh](#uninstalling-and-restoring-pwsh)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

---

## Why this exists

On Windows, DSH offers two shell paths out of the box:

1. **The official `pwsh` tool** — the model has to write PowerShell syntax, which is a constant translation cost for bash-oriented prompts and models.
2. **The MSYS bash bundled with other plugins** — inside DSH's restricted-token sandbox on Windows, the cygwin runtime fails to initialize (`NtSetInformationToken` / `CreateFileMapping ... Win32 error 5`), so such a bash is frequently unusable.

Meanwhile, users who installed Niubash, Git Bash or MSYS2 already have a perfectly working bash — verified: Niubash's `bash.exe` runs fine under DSH's restricted token — but DSH has no way to pick it.

This plugin fills that gap: **detect every local shell → choose one in Settings → the official `bash` tool uses it**.

## Features

- **A `bash` tool built on the shipped packages**: it reuses `@deepseek-ai/dsh-tool-bash` and `@deepseek-ai/dsh-bash-sandbox` and only swaps the executable. Timeouts, output spill files, sandbox escalation and the `[exit code: N]` marker all behave exactly like the official tool.
- **Timeout promotion**: a foreground command that reaches `timeoutMs` is not killed; it becomes a background job (the call returns a `jobId` for `bg_output` / `bg_kill`).
- **Persistent background sessions**: four tools — `bg_start` / `bg_output` / `bg_list` / `bg_kill` — that spawn **real detached processes** (they outlive the tool call and a harness restart), stream their log incrementally, and stop the whole process tree. When the host provides the official `ctx.jobs` registry (`dsh-jobs-local`), the same job is also registered there: `bg_start` returns the registry id, and the conversation panel, `job_output` / `job_kill`, completion notices, and stop button all see it. The tools still work without a registry. When `dsh-better-sidebar` is installed, a "Background jobs" sidebar tab is registered too (This conversation / All, tree grouped by conversation, streaming log, one-click stop).
- **Settings → Shell selector**: a dropdown listing every detected shell with version and path, plus Save, Reset and Rescan. Manually entered shell paths are validated and added to their own picker group. The change applies to the **next command** — no restart.
- **Sidebar terminal integration**: the terminal dropdown uses the same detected-shell list, including individual WSL distributions. When `dsh-better-sidebar` is installed, Settings shows a **follow this selection** checkbox (on by default); newly opened terminals then use the selected shell, while an explicit terminal-dropdown choice still wins. Existing terminals are left running.
- **Built-in Niubash (bundled bash)**: the plugin can carry its own [Niubash](https://github.com/unixwin/niubash) (MIT, a native Rust rewrite of bash 5.3). **Windows: on by default**, ready out of the box (no system bash there); **Linux/macOS: off by default** (a system bash exists, offered as optional). On first need it downloads the official release for the current platform into `%DSH_HOME%/embedded-niubash` and runs commands through the project's `--ec` encoded-command handoff. **First run defaults to the built-in bash** (no saved choice + installed), then you can switch freely — a saved choice always wins. See below.
- **`pwsh` hidden on Windows**: the shipped `pwsh` tool cannot be uninstalled, so while this plugin is active a scope-level deny filter removes it from every Agent, making `bash` the only shell tool. Disabling the plugin restores it.
- **Nothing else disturbed**: the host's `ctx.shell` executor is untouched and the `pwsh-sandbox` row stays composed; other preset tools (files, search, subagents, …) are unaffected.
- **Sandbox respected**: `bash` commands always run under the session's `ctx.sandboxPolicy`; the plugin provides no bypass (**exception**: detached `bg_start` processes are not sandbox-confined, see below).

## Requirements

| Item | Requirement |
|---|---|
| OS | Windows 10/11 (primary target; other platforms simply skip the `pwsh` filter, and shell detection targets Windows) |
| DSH | `>=0.2.1-rc.2 <0.3.0` (see `engines.dsh`; developed and verified against `0.2.1-rc.5`) |
| Node | `>=20` (provided by DSH; no separate install) |
| Local shell | At least one bash-compatible shell: Niubash, Git Bash, MSYS2, Cygwin, or a `bash.exe` on `PATH` |

### Compatibility declaration

The manifest states the host requirement in both places the market and the pre-install check read:

```jsonc
{
  "engines": { "node": ">=20", "dsh": ">=0.2.1-rc.2 <0.3.0" },
  "peerDependencies": {
    "@deepseek-ai/dsh-bash-sandbox": "^0.2.1-rc.2",
    "@deepseek-ai/dsh-tool-bash": "^0.2.1-rc.2",
    "@deepseek-ai/dsh-client-locale": "^0.2.1-rc.2",
    "@deepseek-ai/dsh-client-ui-settings": "^0.2.1-rc.2",
    "@deepseek-ai/schemastery": "^3.18.0"
  },
  "peerDependenciesMeta": { "…": { "optional": true } }
}
```

- `engines.dsh` names the supported DSH release line (the `0.2.1` series); outside it the market marks the plugin incompatible;
- the peers are declarative only: those packages come from the host DSH and are resolved at runtime from the host installation (see [How it works](#how-it-works)), so all of them are marked `optional` to keep npm/pnpm from copying them into the profile and creating a second instance;
- moving to DSH `0.3.x` means widening both ranges and publishing a new version.

## Installation

### Option 1: install from npm (recommended)

```bash
dsh plugin add dsh-shell-switch
```

Or from a DSH Agent session:

```text
plugin_manager install_bundle  target = dsh-shell-switch
```

A prebuilt package needs no build approval; it lands in `node_modules/dsh-shell-switch`.

### Option 2: install from a local directory (development / personal use)

```text
plugin_manager install_bundle  target = <absolute path to this repository>
```

For example, from a DSH Agent session:

```text
install_bundle: /path/to/dsh-shell-switch
```

After installation the profile's `dsh.profile.bundles` gains `dsh-shell-switch`, `node_modules/dsh-shell-switch` links to that directory, and the row id is `shell-switch`.

### Option 3: clone from GitHub, then install

```bash
git clone https://github.com/tianxingdao/dsh-shell-switch.git
```

Then install the cloned directory as the `target`, as in Option 2.

### After installing

- `bash` appears in a new session's tool list;
- **More → Settings → Shell** shows the Shell selector;
- On Windows, `pwsh` is no longer in the tool list.

> The client page is registered when Harness starts. If the Settings page does not appear right after installing, refresh the page; if it is still missing, restart DSH once.

## Usage

### The `bash` tool

```text
bash: {
  command:  "git status --short && npm test",
  workdir:  "<project directory>",   // optional, defaults to the session working directory
  timeoutMs: 120000                   // optional, capped by the plugin config
}
```

- Every call is a fresh shell; `cd`, variables and functions do not persist across calls;
- The result ends with a machine-readable marker: `[exit code: N]`, `[killed by signal]` or `[timeout after N ms]`;
- Oversized output is truncated with a note; the full stream lives in a spill file;
- `run_in_background` is **disabled**: background work is provided by the plugin's `bg_*` tools (below), which register with the DSH job registry when it is present. The shipped shell tool must not add a second, managed background path beside the detached one.

### Background jobs (persistent sessions)

The plugin ships its own **persistent background sessions**, so a "fire-and-forget" tool call can still run long-lived processes (dev servers, watchers, daemons). It spawns genuinely detached processes itself and **does not require** the official job registry; when the host provides `ctx.jobs`, it also registers every job there so the official conversation panel, `job_*` tools, and completion notices see the same task:

| Tool | Purpose |
|---|---|
| `bg_start` | Start a **detached** process under the currently selected shell (bash / WSL / PowerShell syntax adapted), returning a `jobId` immediately |
| `bg_output` | Read the job's log incrementally by offset; `follow:true` waits up to `timeout_ms` (never blocks forever) |
| `bg_list` | List jobs (all by default; `this_conversation:true` for this conversation only) |
| `bg_kill` | Terminate a job and its **whole process tree** (Windows `taskkill /T /F`, POSIX process-group signals) |

Key points:

- **Truly persistent**: the process is `spawn(..., { detached: true })` + `unref()`, output redirected to `%DSH_HOME%\shell-switch-jobs\<id>.log`. It keeps running after the tool call and even after a harness restart; a job still alive across a restart is marked `orphan` and can still be killed.
- **Job labels follow the conversation language**: the `label` passed to `bg_start` is written in the language the user is writing in (Chinese in a Chinese conversation, e.g. 「预览服务器 8097」) rather than always English; without a label it still falls back to the raw command.
- **Official job registry integration**: with `ctx.jobs`, `bg_start` starts under the registry id (`bash-…` / `pwsh-…`) and contributes its output source, live ring, and cancellation hooks. The same id works with both `job_output` / `job_kill` and `bg_output` / `bg_kill`; the conversation panel, official stop button, and model completion notices join automatically, while the sidebar keeps its cross-conversation history. A job that survives a host restart is re-registered when its conversation opens again (its old `bg-*` id remains an alias). Owner/session teardown settles only the registry record and **leaves the detached process running**. The registry's per-owner limit (10 by default) makes `bg_start` return a readable error instead of starting an unregistered process. In the official panel, each conversation keeps only the newest 20 finished jobs by default (configurable on the Shell settings page; 0 keeps none); finished jobs with no log and quick successful one-shots are not kept there, records from other producers are neither counted nor removed, and a completed job shows the completed check while a nonzero exit still reads as failed. The background-jobs section of the official panel starts unfolded, and clicking a row registered by this plugin opens the same fullscreen log as the sidebar (search, follow, copy, download; close with Esc or ✕) instead of only the small inline drawer; the redundant row-end chevron is hidden for those rows. With `dsh-better-sidebar` installed, a **Details** control at the right edge of the heading row opens that sidebar's Background jobs tab for the same conversation (an already-open tab switches back to this conversation), and closes the session panel.
- **Not sandbox-confined**: `bg_start` runs outside the managed `ctx.subprocess`, so it is **not** confined by the session sandbox — background daemons and read-only confinement contradict each other. The tool description states this explicitly.
- **Timeout promotion**: a foreground command that reaches `timeoutMs` (2 minutes by default) is no longer killed. The still-running process is handed to this plugin's own background manager and the call returns `[still running after 120000ms; moved to background job <id>]`; keep reading it with `bg_output <id>`, stop it with `bg_kill <id>`, and it shows up in the sidebar panel tagged "took over on timeout". With the official registry attached, it also appears in the conversation panel. Typical case: a `docker build` / `mvn package` that needed 30 more seconds used to get SIGTERM→SIGKILL.
  Two things to know: (1) a promoted job rides on DSH's managed `ctx.subprocess`, so it **ends with the host** — use `bg_start` for something that must outlive a restart; (2) setting `promoteOnTimeout: false` (or disabling `background.enabled`) restores the old "kill at the deadline" behaviour.
- **Log rotation**: per-job log cap `maxLogBytes` (default 8 MB, dropped from the head); retained-job cap `maxJobs` (default 50, oldest settled first).
- **Automatic cleanup is on by default**: across **all conversations combined**, keep only the newest **50 finished jobs** and delete older records and logs. Running or stopping jobs are never removed. The on/off choice and retention count persist across restarts.
- **A stopped job with no output is not recorded**: if a job stops while its log is still empty (not a single byte), its record is discarded — it is not written to the job index, never appears in the sidebar or `bg_list`, and its empty log file is removed. Existing zero-log records are cleaned up on load too. A running job is still shown while it has produced nothing yet; a job that did produce output stays after it stops.

#### Sidebar panel (`dsh-better-sidebar`)

With [`dsh-better-sidebar`](https://github.com/omdsh-dev/DSH-better-sidebar) installed, the plugin registers a "Background jobs" tab via `ctx.betterSidebar.registerTab`: **This conversation / All conversations** views (this-conversation shows only its own jobs, with a hint to switch; all groups by conversation, this one first and collapsible), a readable **session label** per group/row (cwd basename + short id) with an **Open conversation** button that jumps to the owning conversation, a per-job row that shows the **actual command** under the label (one line with an ellipsis, full text on hover) and no longer shows the internal job id, and a per-job **streaming log** rendered as a **terminal** (dark background, line numbers, ANSI colors / syntax tints, error-row highlighting) with **follow-latest**, **search highlight**, **copy**, **download**, and **fullscreen**; a running job can be stopped in one click. Without that plugin the tab is simply not registered.

> Note: `bg_*` tools and the sidebar tab come from the Host half, so **restarting DSH (reloading this bundle) is required after changing the plugin**; `client.js` is read from disk on demand at `/plugins/<id>/client.js`, so a page refresh picks up client changes.

### Shell switch in the composer

The composer tool row (`conversation.input.left`, left of the permission
control) carries a compact shell switch — `>_ Niubash ▾` — showing the shell
commands actually run in. Its menu starts with a "Shell switch" caption; without
that line a bare shell name says nothing about what the control does. Below it
every selectable shell is listed, and picking one applies to the next command
with no restart and no trip through Settings.

- A tick marks the **saved** choice; with nothing saved it sits on
  **Follow global setting**, and the right column always shows the version so no
  information is repeated;
- **Follow global setting** clears the override here and falls back to the
  plugin's own config and auto-detection — the same thing the settings page
  calls Reset, worded for this context;
- The last row, "Hide from this box", removes the switch from the conversation
  input. It can then only come back from Settings → Shell, where
  "Show the shell switch in the composer" is on by default — otherwise hiding it
  would be a one-way door;
- It is the same selection the settings page edits: change it in one place and
  the other reflects it;
- The menu uses the same white card styling as the permission and model menus
  rather than a tinted overlay.
### Settings → Shell selector

It is one page with no tabs, laid out the way the host's own settings pages are: a muted group heading over a rounded card, each row carrying a name (optionally with one line of description) on the left and its control on the right, divided by hairlines. The groups are **Shell** (pick a shell, Save, Advanced, Add manually, Rescan), **Behaviour** (terminal follow, shell picker, official panel retention, default sidebar job filter), **Status details**, **Built-in Niubash**, and **Plugin info** (saved-file location). Installing or switching the bundled bash is part of choosing a shell. Explanatory copy is not spread under the rows: the `!` icon after **Shell** and after the official panel retention label shows a bubble on hover/focus (sandbox and pwsh caveats, retention rules).

The **Advanced** button to the right of Save opens the settings of whichever shell the dropdown shows (display name, hidden, extra arguments, environment, PATH prefix) and names that shell in its title; changing the dropdown changes whose settings you edit, and every shell keeps its own. It therefore cannot be a tab of its own — detached from the dropdown you cannot tell which entry it edits.

- The dropdown groups entries as **Built-in bash**, **Manually added**, **Bash-compatible** (Git Bash, Niubash, MSYS2, Cygwin, WSL bash), **PowerShell series** (`pwsh.exe`, the Microsoft Store alias, Windows PowerShell 5.1), and **Detected but not selectable** (`cmd.exe`, Niubash's `winuxsh.exe`, WSL distributions without bash);
- Every entry shows its version and full path;
- **Manual path**: when auto-detection misses a shell, click **Add manually** in the General tab to reveal the input. The plugin verifies that the path exists and is a bash-family shell or PowerShell, then adds it to the dropdown without selecting it; choose it and Save as usual. Manual entries can be removed later;
- **Status details** appears only on a **fallback** — the saved shell is gone and another one runs; it then shows the saved choice, the shell in effect and its path. In every other case the group is absent, because the dropdown already says what runs. Sandbox, fallback config, note and version are not listed at all: the sandbox is a session policy, the fallback is internal behaviour, and the note and version are already in the shell name and the dropdown entries;
- **Save** writes `%DSH_HOME%\shell-switch.json`; the next command uses it;
- **Reset** clears the choice and falls back to the plugin's `shell` / `shellPath` / auto-detection;
- **Rescan** re-reads the registry and refreshes versions (useful after installing a new shell; this one waits for the scan, every other call is served from cache).

When `dsh-better-sidebar` is installed, the **General** tab also shows **New sidebar terminals follow this shell selection (dsh-better-sidebar)**, enabled by default (label only, no hint text). The terminal dropdown lists the same detected shells (including separate WSL distributions); following affects only newly opened terminals, and an explicit terminal-dropdown selection takes precedence. If better-sidebar is absent the checkbox is hidden and the rest of the plugin is unaffected; installing it later activates the integration automatically. The **Default sidebar job filter** dropdown (All / Running / Failed, default All) is likewise only shown with that plugin; it sets the filter used when the tab opens, and changing the filter inside the tab affects only the current view.

### Advanced settings per shell

**Advanced settings for this shell** opens from the **Advanced** button beside Save in the **General** tab and applies to **whichever entry the dropdown currently shows** (the summary names that shell, so it cannot be edited against the wrong one). It is stored per `path#distro`, so entries do not affect each other, and it covers foreground calls, background jobs and promoted jobs alike. It has no tab of its own on purpose: every shell carries its own arguments, environment and PATH prefix, and detached from the selector it would be unclear which entry the form belongs to.

| Field | Effect | Example |
|---|---|---|
| Display name | Renames the picker entry (empty keeps the detected name) | `JDK 17 bash` |
| Hide from the picker | Collapses the entry in the list; an already saved choice keeps working | hiding `cmd.exe` / Windows PowerShell |
| Extra arguments | Inserted at the position each dialect expects (see below) | `--noprofile`, `--norc`, `-l` |
| Environment | `KEY=VALUE`, one per line, merged into that shell's process environment | `MSYS=winsymlinks:nativestrict`, `JAVA_HOME=...` |
| PATH prefixes | One directory per line, prepended to `PATH` (case-insensitive) | `C:\tools\bin` |

Where the arguments land differs per dialect: bundled Niubash before `--ec`, plain bash before `-c`, WSL after `bash` inside the distribution (with the environment applied through `env`), PowerShell before `-NoLogo`. A mistake cannot make a shell unusable — every value is capped (16 arguments, 32 variables, 12 PATH entries) and an invalid `KEY` is dropped.

The settings live in `%DSH_HOME%\shell-switch.json` under `shellConfigs`; **Clear** deletes that entry.

### Embedded Niubash (bundled bash, cross-platform)

The plugin can **carry its own bash** so a machine with no bash at all works out of the box:

- **Windows: on by default** — there is no system bash, so the bundled Niubash is the ready-to-use default. On first need it downloads the official release for `process.platform`/`arch` (win-x64 / win-arm64) and extracts it to `%DSH_HOME%/embedded-niubash/v<version>/`; a "Bundled" group appears at the top of the selector.
- **First run defaults to bundled, then switch freely**: on a fresh install (no saved choice) with the bundled bash downloaded, `auto` picks it; once you save another shell, your choice always wins.
- **Linux / macOS: off by default** — a system bash already exists, so the bundled one is optional (`embedded.enabled: true`).
- **Command channel**: the bundled Niubash uses the official `--ec <base64>` encoded-command handoff, so commands pass through verbatim and quoting never breaks; exit codes and UTF-8 output match a normal bash.
- **Unpacking never depends on PATH**: the system bsdtar is used by absolute path (`%SystemRoot%\System32\tar.exe`); when it is absent the PATH `tar` is called with bare names and a working directory, so no argument carries a drive letter. A GNU tar first on PATH (Git Bash, MSYS2, Cygwin) reads the `C:` as `host:path` and shells out to rsh — `tar (child): Cannot connect to C: resolve failed` — and that no longer breaks install or upgrade.
- **Self-check after unpacking**: the package is checked for completeness (`niu.exe` plus `winuxcmd\bin\bash.exe`/`sh.exe`) and then run once in the host process (`niu -c ':'`), which finishes the first-run setup of `winuxcmd` and the state file. Only then does the `current` pointer move, so a broken package fails at install time instead of surfacing as `os error 5` on the first command.
- **Install / remove**: the "Embedded Niubash" block in the **Built-in Niubash** tab of Settings shows "Download bundled bash" when missing and "Remove bundled bash" when present. `embedded.autoInstall` also downloads it in the background on first start.
- **Online check / one-click upgrade / rollback** (the card above):
  - **Check update** queries the GitHub Releases API for the latest tag and compares it to the installed version with **semantic version comparison** (`1.10.0 > 1.9.0`, not string compare), showing "Up to date"; when a newer version exists the Update button states it ("Update → v X.Y.Z") and the body does not repeat the number.
  - **Upgrade** appears when a newer version exists: it downloads the new version into its own directory → **runs the post-unpack self-check** (completeness plus one warm-up run) → only then flips the `current` pointer to the new version (atomic; on failure the old version stays usable).
  - **Rollback** keeps only the **most recent** previous version and names it on the button ("Roll back → v X.Y.Z"). Rollback is an explicit pointer rewrite and is **not** blocked by the downgrade guard.
  - **No downgrade**: `updateEmbedded` has a **downgrade guard** — it refuses to install a version lower than the current one (unless `allowDowngrade`). So even if a future plugin build pins a lower `EMBEDDED_VERSION`, it will **never downgrade** a user who already upgraded. Resolution order: `current` pointer → newest installed → pinned fallback.
  - **Startup check (notify only, no download)**: with `embedded.checkOnStartup` the plugin checks once, non-blocking, at startup and only badges the card — it **never auto-downloads or switches**.
  - **Network resilience**: the update check is read-only and soft-fails (returns `unknown`, never throws/blocks); downloads use **streaming writes with resume-on-reset retries** (up to 5 attempts, resuming from already-received bytes via HTTP Range), so they complete even on flaky links that reset (`ECONNRESET`).
- **Version and license**: the fallback version is the plugin's pinned `EMBEDDED_VERSION` (only used for the very first download when nothing is installed); once installed, the `current` pointer / on-disk version wins and it can be upgraded online to any newer version. Niubash is **MIT** licensed and redistributable. Sizes: archive Windows ~11 MB (unpacked ~16 MB), Linux ~8 MB.
- **Platform mapping**: `win32`(x64/arm64), `linux`(x64/arm64), `darwin`(arm64/x64); unsupported platforms hide the entry. `embedded.baseUrl` can point to a mirror and `embedded.releasesApi` can swap the API source.

### Choosing PowerShell (Windows)

The second group in the dropdown, **PowerShell series**, runs commands through the **official `pwsh` tool** (it does not swap the `bash` executor):

- selecting a PowerShell mounts the shipped `@deepseek-ai/dsh-tool-pwsh` on the Agent and hides `bash`; selecting a bash-family shell does the reverse. The model always sees exactly one shell tool;
- because the official `pwsh` tool runs the command, its parameters, sandbox facts and prompt guidance are PowerShell-native — there is no "tool called bash that wants PowerShell" mismatch;
- **commands must be PowerShell syntax**. `echo hi` works (an alias), but `pwd` is a `Get-Location` table object and `ls` is `Get-ChildItem`;
- PowerShell 7 (`pwsh.exe`, including the Microsoft Store app alias) and Windows PowerShell 5.1 are both offered; without PowerShell 7 the 5.1 entry works but lacks `&&` and other new features;
- to keep your own `$PROFILE`, set the plugin's `loadProfile` to `true` (default `false`). It applies to the plugin's own executor; the official `pwsh` tool loads profiles by its own convention.

To switch:

```text
Settings → Shell → PowerShell series → pick one → Save
```

Switching is immediate: the plugin reinstalls the tool filter on every live Agent, so the next model request sees the new tool.

### Tool visibility (Windows)

Exactly one shell tool is visible at a time:

| Selection | Mounted and visible | Hidden |
|---|---|---|
| Git Bash / Niubash / MSYS2 / Cygwin / WSL bash | `bash` | `pwsh` |
| PowerShell series | `pwsh` (official) | `bash` |

- Applies to existing and future Agents; the next model request sees the new catalog;
- hiding `pwsh` is a scope-level deny filter released when the plugin is disabled;
- with no explicit choice (`auto`) a bash-family shell is picked, so `pwsh` is hidden by default.

## How it works

```text
Agent created
  └─ agent.ctx.isolate('shell')                 one private shell scope per Agent
       ├─ ShellSwitchExecutor                   extends the shipped SandboxBashExecutor
       │    ├─ confine(cmd) → ctx.sandbox.confine(argvFor(...), policy)
       │    ├─ argvFor()    → bash: [shell, '-c', cmd]
       │    │                  WSL launcher: [shell, '-l', '-c', 'cd /mnt/c/... && <translated cmd>']
       │    └─ execute()   → local confined and full-access paths, mirroring the shipped executor
       └─ @deepseek-ai/dsh-tool-bash            official tool, registered in that Agent's tools layer
```

Key decisions:

1. **One mount per Agent** — in the Web surface each session mounts an agent preset, and tools are registered in the Agent's own scope; a context-global registration is invisible to a Session. The plugin listens for `agent/created` and also attaches to Agents that already exist.
2. **`ctx.shell` is not replaced** — it is a singleton service, and replacing it would break the `pwsh` tool. Instead the plugin provides its own `shell` inside an isolated scope, visible only to the bash tool it mounts.
3. **Shipped packages are resolved through the host** — a profile-installed plugin cannot `import '@deepseek-ai/dsh-*'` directly. The plugin anchors `createRequire` at the host process entry (`process.argv[1]`) and `import()`s the real package paths; set `DSH_INSTALL` to the installation root if resolution fails.
4. **Switching needs no restart** — the choice lives in `%DSH_HOME%\shell-switch.json` (cached by mtime) and the executor re-resolves it on every `resolve()`, so the next command uses the new shell.

### Layout

```text
.
├─ index.js             Host half: shell detection, executor, per-Agent mount, pwsh filter, settings/jobs API
├─ background.js        Persistent background-session manager (detached procs, log files, index, orphan sweep)
├─ background-jobs.js   Bridge to official ctx.jobs (shared ids, output source, owner lifecycle, restart adoption)
├─ background-tools.js  bg_start / bg_output / bg_list / bg_kill tool definitions
├─ embedded.js          Bundled Niubash: download/extract/multi-version, update check, upgrade, rollback, resume
├─ terminal.js          Optional terminal-controller integration: detected-shell dropdown + follow-current-selection
├─ client.js            Client half: Settings → Shell selector + better-sidebar "Background jobs" tab
├─ cordis.patch.yml     Bundle patch: inserts the single `shell-switch` row
├─ locale/             Inventory title and description (zh / en)
├─ icon.svg            Plugin icon
├─ docs/screenshots/   UI screenshots used by the READMEs
├─ package.json        Bundle manifest (dsh.bundle.patch + dsh.client)
├─ README.md           Chinese documentation
└─ README.en.md        English documentation
```

## Configuration

The `shell-switch` row in the profile patch:

`timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`, `maxSpillBytes`, and `graceMs` are
this plugin's own shell execution budget. They are separate from the official
terminal executor's "Command timeout" and "Per-stream output cap" on the
Plugins → Terminal page and do not affect each other.

```yaml
- id: shell-switch
  name: dsh-shell-switch
  config:
    shell: auto
```

| Field | Default | Meaning |
|---|---|---|
| `shell` | `auto` | Preset shell id: `niubash`, `git-bash`, `msys2`, `cygwin`, `bash`, `wsl`, …; `auto` picks the first bash-compatible entry |
| `shellPath` | empty | Explicit executable path; takes precedence over `shell` |
| `timeoutMs` | `120000` | Default foreground timeout |
| `maxTimeoutMs` | `600000` | Upper bound for a per-call `timeoutMs` |
| `maxOutputBytes` | `64000` | In-memory cap per stream; beyond it output spills to a file |
| `maxSpillBytes` | `67108864` | Spill-file cap |
| `graceMs` | `3000` | Grace period between termination and a forced kill |
| `promoteOnTimeout` | `true` | Keep a foreground command that reaches its timeout running as a background job (`bg_output` / `bg_kill`) instead of killing it |
| `loadProfile` | `false` | Load the user's `$PROFILE` for the plugin's own PowerShell executor (the official `pwsh` tool follows its own convention) |
| `background.enabled` | `true` | Enable persistent background sessions (the `bg_*` tools and the sidebar tab) |
| `background.maxLogBytes` | `8388608` | Per-job log cap (dropped from the head when exceeded) |
| `background.maxJobs` | `50` | Retained job count (oldest settled jobs pruned first) |
| `background.autoCleanup` | `true` | Auto-remove finished jobs globally (across all conversations combined, keep the most recent `autoCleanupKeep`) |
| `background.autoCleanupKeep` | `50` | Stopped jobs to keep across all conversations when auto-cleanup is on; running jobs are never touched |
| `embedded.enabled` | Windows `true` / else `false` | Offer the bundled Niubash in the selector |
| `embedded.autoInstall` | `true` | Download the bundled bash in the background on first start when missing |
| `embedded.baseUrl` | `https://github.com/unixwin/niubash/releases/download` | Bundled bash download source (point at a mirror) |
| `embedded.releasesApi` | `https://api.github.com/repos/unixwin/niubash/releases` | GitHub Releases API source for the update check (point at a mirror) |
| `embedded.checkOnStartup` | `true` | Non-blocking update check at startup (notify only, never downloads) |

Resolution order: the Settings choice → `shellPath` → `shell` → auto-detection.

`%DSH_HOME%\shell-switch.json` (written by the Settings page):

```json
{
  "shell": {
    "path": "<absolute path to bash.exe>",
    "at": "2026-01-01T00:00:00.000Z"
  },
  "followTerminal": true,
  "autoCleanup": true,
  "autoCleanupKeep": 50,
  "shellConfigs": {
    "<shell path>#<distro>": {
      "label": "JDK 17 bash",
      "hidden": false,
      "args": ["--noprofile"],
      "env": { "JAVA_HOME": "C:\\jdk17" },
      "pathPrepend": ["C:\\tools\\bin"]
    }
  }
}
```

`%DSH_HOME%\shell-switch-scan.json` holds the detection cache (registry uninstall
entries, WSL distributions, per-shell versions). It exists only so the Settings
page opens instantly: every probe spawns a process (`reg query /s` ≈ 3 s, a
stopped WSL distro's first `bash -c` measured 4.7 s), so results are reused for
ten minutes and rescanned in the background. Deleting it costs one extra probe
round on the next visit and nothing else.

## HTTP API

Host-internal endpoints, reachable only from the same origin (used by the Settings page; opening the GUI through a LAN address or a reverse proxy works too):

| Method | Path | Meaning |
|---|---|---|
| `GET` | `/api/dsh-shell-switch/state` | Detected shells, current choice, effective shell, sandbox mode, pwsh status |
| `POST` | `/api/dsh-shell-switch/select` | `{ "path": "…" }` to select; `{ "action": "reset" }` to reset |
| `POST` | `/api/dsh-shell-switch/custom/add` | `{ "path": "…" }` validate and add a manual path to the picker without selecting it |
| `POST` | `/api/dsh-shell-switch/custom/remove` | `{ "path": "…" }` remove a manual picker entry |
| `POST` | `/api/dsh-shell-switch/shell/config` | `{ "path": "…", "distro": "…", "config": { "label", "hidden", "args", "env", "pathPrepend" } }` store one shell's advanced settings; an empty `config` clears them |
| `POST` | `/api/dsh-shell-switch/terminal/follow` | `{ "follow": true }` enable/disable terminal following; persists across restarts |
| `POST` | `/api/dsh-shell-switch/ui` | `{ "composerPicker": false }` hide/show the composer shell switch (shown by default) |
| `GET` | `/api/dsh-shell-switch/jobs?session=<id>` | Background jobs grouped: this conversation + others |
| `GET` | `/api/dsh-shell-switch/jobs?all=1` | All background jobs (flat list) |
| `GET` | `/api/dsh-shell-switch/jobs/<id>/log?offset=N&limit=M` | Incremental log read from byte offset |
| `POST` | `/api/dsh-shell-switch/jobs/<id>/kill` | `{ "reason": "…" }` stop the job and its tree (JSON content type) |
| `POST` | `/api/dsh-shell-switch/jobs/auto-cleanup` | `{ "enabled": true, "keep": 50 }` set and persist global finished-job cleanup |
| `GET` | `/api/dsh-shell-switch/embedded` | Bundled bash status (enabled/supported/installed, version, platform, installed versions) |
| `POST` | `/api/dsh-shell-switch/embedded/install` | Download and install the bundled bash |
| `POST` | `/api/dsh-shell-switch/embedded/remove` | Remove the bundled bash |
| `POST` | `/api/dsh-shell-switch/embedded/check` | Check for updates (GitHub Releases; returns `up-to-date` / `update-available` / `unknown`) |
| `POST` | `/api/dsh-shell-switch/embedded/update` | Upgrade to the given/latest version (verify-then-atomic-switch, downgrade-guarded) |
| `POST` | `/api/dsh-shell-switch/embedded/rollback` | Roll back to the previously installed version |

Abridged `/state` example:

```json
{
  "ok": true,
  "shells": [
    { "path": "<absolute path to bash.exe>", "label": "Niubash bash",
      "version": "5.3.0", "compatible": true, "source": "registry" }
  ],
  "selected": null,
  "effective": { "label": "Niubash bash", "version": "5.3.0" },
  "sandbox": { "mode": "workspace-write", "workspaceRoot": "<session workspace>" },
  "pwsh": { "hidden": true, "restrictedAgents": 1, "errorCode": null },
  "pending": { "scan": false, "versions": false }
}
```

`pending` says what the reply had to leave out while a probe keeps running in the
background: `scan` means the registry/WSL scan is still going (≈ 3 s), `versions`
means some shells have no probed version yet. The page reads again by itself, so
the endpoint never waits for a probe — ~45 ms on a cold start, a few ms warm.

## Shell detection and compatibility

Detection order (de-duplicated by real path):

1. Registry `...\CurrentVersion\Uninstall`: `DisplayName` matching `Niubash` / `Winuxsh` → `winuxcmd\usr\bin\bash.exe` and friends; `DisplayName` of `Git version x.y.z` (Git for Windows' own name) → `bin\bash.exe`, `usr\bin\bash.exe`, `git-bash.exe`;
2. Common Git for Windows locations (`Program Files`, `Program Files (x86)`, `LocalAppData\Programs`);
3. **Scoop and portable installs**: `$SCOOP\apps\git\<version>\bin\bash.exe` (a Scoop git lives outside the standard paths and usually has no uninstall entry, so the roots are probed directly; when `$SCOOP` is unset, `~/scoop`, `%SystemDrive%\scoop` and `%SystemDrive%\software\scoop` are tried too);
4. `%SystemDrive%\msys64`, `msys32`, `cygwin64`, `cygwin`;
5. `bash.exe`, `pwsh.exe` and `nu.exe` on `PATH`;
6. **WSL distributions**: `wsl -l -v` produces one entry per distribution (`WSL · Ubuntu`, …), each probed for an actual `bash`; utility VMs such as `docker-desktop` are skipped;
7. PowerShell 7 / 7-preview (including the Microsoft Store `pwsh.exe` alias) and Windows PowerShell 5.1 form their own selectable group;
8. remaining dialects are listed but disabled: Niubash's `winuxsh.exe`, `cmd.exe`, and any WSL distribution where the probe found no bash.

Compatibility notes:

- **Niubash**'s `bash.exe` was verified inside DSH's restricted-token sandbox (bash 5.3.0);
- **WSL bash** (`%SystemRoot%\System32\bash.exe`) is a bash dialect, but that binary is the WSL launcher: bash runs inside the distro, where `C:\` does not exist. Selecting it makes the plugin translate the working directory and any absolute Windows path written in the command to `/mnt/<drive>/...`, and start with a login shell (`-l`). Commands then work, with caveats:
  - only literal paths in the command are translated; runtime values (e.g. paths inside environment variables) are not;
  - file permissions, line endings and path case follow Linux semantics;
  - every distribution is its own entry (launched with `wsl -d <name> -e bash`), labelled with whether it is running;
  - the plugin probes each distribution for `bash`, so one without it (for example a machine with only `docker-desktop`) is labelled "no bash" and cannot be selected — instead of failing later at command time with `execvpe(/bin/bash) ... No such file or directory`;
  - a newly installed distribution appears after pressing Rescan (Rescan clears the WSL and registry caches);
- Selecting a non-bash shell is rejected by the API (the tool only accepts bash syntax).

## Sandbox and permissions

- Commands run under the **current session's** permission preset: `read-only` / `workspace-write` / `danger-full-access`;
- In confined modes the process is wrapped by `ctx.sandbox.confine(argv, policy)` (an ACL restricted-token chain on Windows) before it starts;
- A denied file operation shows up in stderr together with the sandbox mode;
- The plugin never changes permissions, never offers a bypass, and never caches privileged results.

**The `bg_start` exception**: `bg_start` launches a **detached** process (`detached` + `unref()`) that lives outside the managed `ctx.subprocess`, so it is **not** confined by the session sandbox and runs with the current user's privileges. This is intentional — a long-lived background daemon and read-only confinement are mutually exclusive; the tool description states it explicitly. The `bash` tool's foreground commands remain sandbox-confined.

## Known limitations

- The model-facing `bash` tool changes immediately; **sidebar terminals** follow only when newly opened. Existing terminal processes keep their shell, and an explicit terminal-dropdown choice overrides following.
- Bash dialects (including WSL distributions that actually contain bash) and PowerShell (7 or 5.1) can be selected; `cmd.exe` and `winuxsh.exe` are listed but cannot be.
- With PowerShell selected, the official `pwsh` tool is the visible one and `bash` is hidden — prompts and skills written for bash need adjusting.
- The `pwsh` filter relies on a scope-level `tools.restrict`, therefore:
  - it applies to **existing sessions** from the next model request (not the one currently streaming);
  - disabling or removing the plugin restores `pwsh`.
- The client Settings page is registered at DSH startup; after a hot install, refresh the page (restart DSH if needed).
- Non-Windows platforms skip the `pwsh` filter (they never compose `pwsh` anyway).
- Versions can be briefly empty on the first visit to the Settings page: version probing and the registry scan warm up in the background and the page re-reads itself about a second later; an explicit **Rescan** waits for the scan synchronously.
- The registry scan (`reg query /s` over three hives) takes seconds on a real machine, so its result is cached for ten minutes and only the first use waits.

## Uninstalling and restoring pwsh

```text
plugin_manager remove_bundle  target = dsh-shell-switch
```

Or disable the `shell-switch` row. After that:

- the `bash` tool disappears (the session returns to the official tool set);
- `pwsh` comes back on Windows;
- `%DSH_HOME%\shell-switch.json` is kept and reused if the plugin is enabled again; delete it manually if not needed.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No "Shell" page in Settings | The plugin was installed after startup: refresh the page, then restart DSH if it is still missing |
| No `bash` tool | Make sure row `shell-switch` is enabled and error-free; check `%TEMP%\dsh-shell-switch-debug.log` |
| "Cannot locate the DeepSeek Harness installation" | Set `DSH_INSTALL` to the DSH installation root and restart |
| "No usable bash shell" | Pick one in Settings, or install Niubash / Git Bash / MSYS2 and press Rescan |
| The selected entry is "not bash-compatible" | Choose a shell from the "Bash-compatible" group |
| A WSL distribution is labelled "no bash" and cannot be selected | That distro has no bash (e.g. `docker-desktop`); `wsl -d <name> -e bash -c 'exit 0'` fails there. Use a distro that ships bash, or Niubash / Git Bash |
| A freshly installed Git Bash or WSL distro does not appear | Press Rescan; a Scoop git needs `$SCOOP` or a default scoop root, and WSL must list the distro in `wsl -l -v` |
| A command reports a file denial | That is the session sandbox policy, not the plugin; follow DSH's permission guidance. For `SetNamedSecurityInfoW ... Win32 5`, see "Workspace permissions" below |
| `pwsh` is still there | That session predates the filter: open a new session, or wait for the next model request to rebuild the catalog |

### Windows: the workspace blocks the command (`Win32 5`)

Symptom:

```text
sandbox-local: windows-acl workspace grant failed: Win32Error:
SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\_workspace\...).
The command did not run
```

**This is not a shell or plugin problem.** Before running a command, DSH adds its sandbox access rules to your **session workspace directory** (a write ACE plus a Low integrity label). That is itself a permission change, so it needs "change permissions" (`WRITE_DAC`) on that directory; `Win32 5` is access denied, which is why the command never ran. Any shell — bundled Niubash, scoop niubash, Git Bash, WSL — fails the same way.

The plugin appends the check and repair steps to that error automatically. The essentials:

- Your own account needs an explicit `(F)` (full control) entry on that directory, **or** you must be its **owner** (an owner always has implicit `WRITE_DAC`);
- `BUILTIN\Authenticated Users:(M)` is not enough — `Modify` excludes "change permissions"; `BUILTIN\Administrators:(F)` does not help either, because it is deny-only in a non-elevated UAC token.

Check (normal terminal):

```cmd
icacls "D:\_workspace\your-dir"
powershell -c "(Get-Acl 'D:\_workspace\your-dir').Owner"
```

Fix (once, in an elevated terminal; replace `%USERNAME%` with your account):

```cmd
takeown /F "D:\_workspace\your-dir" /R /D Y
icacls "D:\_workspace\your-dir" /grant "%USERNAME%":(OI)(CI)F /T
```

Alternatively, have the Agent load DSH's bundled skill **`diagnose-windows-sandbox-acl`**, which diagnoses and repairs in one command (it asks for one approval; it does not elevate).

Run the command again afterwards. Once it succeeds, that directory gains **three DSH access entries** (`Everyone:(CI)(DENY)(DC)`, `S-1-4-...:(OI)(CI)(W,D,DC)`, `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`). That is expected; later calls hit the idempotent check and no longer need `WRITE_DAC`.

> Temporary workaround: switch the session to **full access / `danger-full-access`**. That mode does no ACL grant and runs commands with your own user rights; the cost is losing the sandbox isolation.

A second kind of `Win32 5` appears on the lock file under `%TEMP%\dsh-acl-locks` (DSH creates a per-path lock before granting): that means `TEMP` is not writable, or a security product blocked it. Check `echo %TEMP%` and `icacls "%TEMP%"`, or point `TEMP`/`TMP` back at your own user temp directory.

Logs: `%TEMP%\dsh-shell-switch-debug.log` (written only on mount, tool activation and pwsh filtering).

## Tests

`npm test` runs two files; `npm run check` runs them plus the packaging check.

**`test/matrix.test.mjs` — the shell × sandbox × execution-path matrix**

| | foreground `bash` | background `bg_start` | timeout promotion |
|---|---|---|---|
| Bundled Niubash | `[exe, --ec, base64]`, command restored byte for byte | same (writes to an inherited fd, no self-redirect) | same argv, process handed to the job manager |
| Git Bash / MSYS2 / Cygwin | `[exe, -c, cmd]` | same + self-redirect + `usr/bin`, `mingw64/bin` on PATH | same as foreground |
| WSL distribution | `wsl [-d X] bash -lc`, command and cwd translated to `/mnt/<drive>/...` | same | same as foreground |
| pwsh / Windows PowerShell | base64 source over stdin with `-Command` | base64 folded into `-Command` (no stdin) | same as foreground |

The sandbox mode (`read-only` / `workspace-write` / `danger-full-access`) changes none of those cells: a mode only decides whether the command is wrapped in a confined runner, and the matrix asserts "argv identical under all three modes" so no mode can quietly change shell semantics.

It also covers:

- **payload fidelity** — quotes, metacharacters, `$(…)` and non-ASCII survive on both paths for every dialect;
- **what a sandbox failure says** — `SANDBOX_PREPARATION_FAILED` is classified, the path extracted, the hint offers the `icacls` check, the `takeown` repair and the `danger-full-access` way out, and the same error never gets the hint twice; a temp-lock failure takes the separate `TEMP` route;
- **where advanced settings land** — argument position per dialect, environment and PATH merging (case-insensitive `Path`/`PATH`), capping and dropping of invalid values;
- **a real run** — every shell present on this machine executes a command through the argv the plugin built, in both the foreground and detached form; a missing shell or an environment that forbids spawning is skipped with the reason stated.

**`test/background.test.mjs`** — the adoption path of the job manager (log mirroring, no duplicated output, normal and failed settlement, `bg_kill`, host-restart reconciliation).

The Windows ACL kernel enforcement itself is not in the matrix: that belongs to the harness sandbox. The plugin's side of that contract is the classification and repair guidance, and that is what is tested.

## Development

- After an edit: `plugin_manager set_plugin` with `false` then `true` triggers a hot reload (the client half needs a page refresh);
- Syntax check: `npm run check` (syntax + packaging integrity + `npm test`);
- Tests: `npm test`;
- Debug endpoint: `GET /api/dsh-shell-switch/state` (on the machine running DSH).

## License

MIT
