# dsh-shell-switch

[![DSH](https://img.shields.io/badge/DSH-0.2.1--rc.2%2B-blue)](https://github.com/deepseek-ai/deepseek-harness) [![npm](https://img.shields.io/npm/v/dsh-shell-switch?color=cb3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-shell-switch) [![downloads](https://img.shields.io/npm/dm/dsh-shell-switch?color=2ea44f&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-shell-switch) [![platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey)](README.en.md#requirements) [![license](https://img.shields.io/github/license/tianxingdao/dsh-shell-switch?color=green)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/tianxingdao/dsh-shell-switch?logo=github)](https://github.com/tianxingdao/dsh-shell-switch)

English | [简体中文](README.md)

> Give [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) the Shell you choose (Niubash, Git Bash, MSYS2, Cygwin, WSL, PowerShell and more); [Niubash](https://github.com/unixwin/niubash) can be installed, updated and rolled back online through the plugin, installs automatically on Windows and is not installed by default on Linux; and **persistent background jobs** keep running after the tool call ends, remain viewable after a DSH restart, and can be managed in DSH's official conversation panel or the optional `dsh-better-sidebar` sidebar.

## Screenshots

**Settings → Shell selector**: one dropdown lists the local shells, grouped as Built-in bash / Manually added / Bash series / PowerShell series / Other shells / Detected but not selectable, with versions and paths.

![Shell selector](docs/screenshots/shell-picker.png)

**Built-in Niubash**: ready to use on Windows, with online update check, upgrade, rollback and removal.

![Built-in bash card](docs/screenshots/embedded-update.png)

**Background jobs in the official conversation panel**: the section starts unfolded; clicking a job opens the full-screen log. With `dsh-better-sidebar` installed, a **Details** button opens the sidebar instead.

![Background jobs in the official conversation panel](docs/screenshots/official-panel-detail-right.png)

**Background jobs sidebar (optional, requires `dsh-better-sidebar`)**: browse jobs for this conversation or all conversations, read terminal-style streaming logs, and stop jobs with one click.

![Background jobs sidebar](docs/screenshots/bg-jobs-panel.png)

## Features

- **Pick your shell**: choose a bash or PowerShell already installed on the machine; the next command uses it.
- **Switch from the composer**: a compact shell selector in the composer tool row switches the shell for this conversation only, without changing other conversations or the global default.
- **Built-in Niubash**: enabled by default on Windows (which has no bash out of the box); supports online install, update and rollback.
- **Persistent background jobs**: start them with `bg_start`; they keep running after the tool call and after a DSH restart, with incremental log reads and whole-process-tree stop.
- **Official conversation panel integration**: jobs appear in the panel's Background jobs section, sharing the same job with `job_output` / `job_kill`, completion notices and the stop button.
- **Optional sidebar panel**: with `dsh-better-sidebar`, view jobs by conversation, read streaming logs and stop them from the sidebar. Other features work without it.
- **Optional sidebar terminal follow**: with `dsh-better-sidebar`, new sidebar terminals use the selected shell; existing terminals are unaffected.
- **On-demand troubleshooting skill**: when the host provides DSH skills, the plugin bundles `troubleshoot-shell-switch`. Normally only its name and one-line description appear in the skill catalog; when shell selection, launch preflight, bundled Niubash or background jobs misbehave, the model or user loads the full guide on demand.

## Requirements

| Item | Requirement |
|---|---|
| OS | Windows 10/11; Linux and macOS are fully supported too (bash, zsh, ksh, POSIX sh and PowerShell are detected automatically; fish, cmd.exe and Nushell run in their own syntax) |
| DSH | `>=0.2.1-rc.2` |
| Node | `>=20` (bundled with DSH; no separate install) |
| Local shell | Windows: at least one bash-compatible shell (bundled Niubash, Git Bash, MSYS2, Cygwin, WSL, etc.) or pwsh / Windows PowerShell; Linux and macOS: any of bash, zsh, ksh, or a POSIX sh (dash, ash, BusyBox sh) on PATH or in a common bin directory, or pwsh. fish, cmd.exe and Nushell are selectable and run in their own syntax |

## Installation

```bash
dsh plugin add dsh-shell-switch
```

Or, from a DSH conversation, ask the assistant to run:

```text
plugin_manager install_bundle  target = dsh-shell-switch
```

After installation, new conversations list `bash` (or `pwsh`), and **Settings → Shell** shows the Shell selector. If Settings does not show it, refresh the page; if it is still missing, restart DSH.

## Usage

### Choose a shell

Open **Settings → Shell → Shell selector**, pick a shell and save. The next command uses it.

- The dropdown groups entries as **Built-in bash**, **Manually added**, **Bash series** (Niubash, Git Bash, MSYS2, Cygwin and WSL bash on Windows; bash, zsh, ksh, dash, ash and sh on Linux / macOS), **PowerShell series** (`pwsh.exe`, the Microsoft Store alias, Windows PowerShell 5.1; `pwsh` on Linux / macOS), **Other shells** (fish, cmd.exe and Nushell: selectable, each run in its own syntax, with a dialect note injected for the model), and **Detected, not selectable** (Niubash's `winuxsh.exe`, WSL distributions without bash).
- On Linux and macOS, shells are discovered on PATH and in common bin directories (`/bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, ...) and de-duplicated by real path (`/bin/sh -> dash` is one dash row). `auto` prefers the login shell named by `$SHELL`, then bash, zsh, ksh and a plain POSIX sh. A POSIX sh (dash, ash, BusyBox sh) still runs commands via `-c`, but only POSIX syntax works: bash-only constructs (arrays, `[[ ]]`, `source`, `set -o pipefail`, ...) fail, and the selector shows that caveat next to the choice. fish and Nushell appear in the **Other shells** group: they are selectable and run in their own syntax (fish uses `--no-config` by default, so `~/.config/fish/config.fish` is skipped unless `loadProfile` is enabled in Advanced); the mounted tool is still the bash tool, so the model relies on the dialect note to write fish / Nushell commands and can rewrite after an error. `cmd.exe` on Windows is in the same group and runs cmd syntax.
- If a shell is not detected automatically, click **Add manually** and enter its path; once verified, it appears in the dropdown. A missing path, a directory, an unexpanded variable (such as `%USERPROFILE%`, `$HOME` or `~`), or a non-shell file is reported with the reason and every checked location; a manual entry that later stops working stays visible with its reason and a Remove button.
- **Advanced** edits the settings for the shell currently shown in the dropdown: display name, hide from the list, extra arguments, environment variables and PATH prefix. Each shell keeps its own settings.
- When the selected shell is not plain bash, the plugin adds a short dialect note to the model's system prompt: zsh (unmatched globs are errors, arrays are 1-indexed, `~/.zshrc` is not read), ksh, POSIX sh (strict POSIX syntax only — no `[[ ]]`, arrays, `source` or `set -o pipefail`) and Windows PowerShell 5.1 (no PowerShell 7 `&&`, `??` or ternary). The note follows the shell in force for each conversation and is re-evaluated every turn; plain bash and PowerShell 7 add nothing.
- Choosing a PowerShell entry switches the model's available tool from `bash` to the official `pwsh`; commands must then use PowerShell syntax. Choosing bash switches it back. The plugin swaps the mounted tool directly, so an existing conversation picks up the change on the next request; PowerShell foreground commands also stream live output and promote on timeout.
- The shell choice in Settings is the global default for all conversations and is saved to `shell-switch.json`. The composer selector changes only the current conversation: picking a shell overrides the global choice for that conversation, and choosing **Follow global setting** removes the override. Overrides are kept in memory only; closing the conversation or reloading the Host returns it to the global default. Background jobs, shell environment facts and terminal following also resolve the conversation's own choice. You can hide the composer selector from its menu and re-enable it in Settings later.
- With `dsh-better-sidebar` installed, Settings also shows **New sidebar terminals follow this shell selection** (on by default). It only affects terminals created afterwards; existing terminals stay as they are.

### Built-in Niubash

On Windows, DSH has no bash by default, so the plugin ships [Niubash](https://github.com/unixwin/niubash) (based on bash 5.3):

- Enabled by default on Windows and installed automatically to `%DSH_HOME%\embedded-niubash\` on first use. A fresh install fetches the latest Niubash release and falls back to the pinned baseline `1.5.8` when the lookup fails or the release has no package for this platform. Until you save a choice, it is the default shell.
- The **Built-in Niubash** card in Settings can install, check for updates, upgrade, roll back one version, or remove it.
- **Download source** defaults to **Automatic**: before the first download the plugin measures both GitHub (official) and the China mirror (gh-proxy.com), picks the faster working source, remembers it as the default download source, and uses it for later installs, update checks, upgrades and checksums; if the chosen source fails to download or fails its checksum, the other source is tried automatically. You can also pin **GitHub (official)** or the **China mirror** in Settings. The China mirror reaches GitHub through a third-party proxy; a custom `embedded.baseUrl` / `embedded.releasesApi` in the plugin config takes precedence.
- An upgrade verifies the download and runs a self-check; on failure the old version stays usable. A newer installed version is never downgraded.
- A startup update check only notifies you; it never downloads or switches versions automatically.
- Disabled by default on Linux/macOS, where the system shells are detected automatically; enable it with `embedded.enabled: true` on a minimal host that only ships sh and wants a full bash (Linux/macOS packages are available).

> The bundled `niu.exe` is currently not code-signed, so SmartScreen may warn on the first run in some environments.

### Background jobs

Jobs started with `bg_start` are persistent background processes started by the shell — useful for dev servers, listeners and daemons that must outlive a tool call.

| Tool | Purpose |
|---|---|
| `bg_start` | Start a background process in the selected shell and return a `jobId` immediately |
| `bg_output` | Read new log output; with `follow: true`, wait up to `timeout_ms` |
| `bg_list` | List jobs; `this_conversation: true` limits it to the current conversation |
| `bg_kill` | Stop the job and its whole process tree |

- **Runs detached**: the process is started detached and its output goes to `%DSH_HOME%\shell-switch-jobs\<id>.log`. It keeps running after the tool call and after a DSH restart; jobs still alive after a restart are marked as orphans and can still be stopped. With PowerShell selected, background jobs also use `bg_start` / `bg_output` / `bg_list` / `bg_kill`; the official `pwsh` tool's own `run_in_background` is disabled so there is only one task list.
- **Automatic cleanup**: at most the latest 50 finished jobs are kept across all conversations; a single job's log is capped at 8 MB and at most 50 jobs are kept. A job that is stopped while it still has no log is dropped and not listed.
- **Preflight before start**: a working directory that is missing, is not a directory, or contains an unexpanded variable or `~` is reported by foreground `bash` and `bg_start` before anything starts (`bg_start` resolves relative paths against the session workspace). On Windows, Niubash commands are passed as base64 and grow by about a third; Windows PowerShell 5.1 and detached PowerShell commands are checked against the same ~32K command-line cap, with a suggestion to write the command to a script file and run that instead.
- **Timeout to background**: when a foreground command runs past `timeoutMs` (default 120 s), it is moved to a background job instead of being killed; the result ends with `[still running after <n>ms; moved to background job <id>]` (the DSH 0.4 marker format; the card shows "took over on timeout" and no exit code) — continue with `bg_output` or stop it with `bg_kill`. Disable this with `promoteOnTimeout`. A promoted process is managed by DSH and ends when DSH restarts; use `bg_start` directly if it must survive a restart.
- **Sandbox and one-shot approval**: in a restricted mode (`read-only` / `workspace-write`), `bg_start` is refused because a detached process cannot be wrapped by the file sandbox. When a persistent background process is genuinely needed, the model may retry the same call with `sandbox_permissions: "danger-full-access"` and a `justification`; DSH then asks the user to approve. Only after approval does it start with the current user's privileges outside the sandbox, marked as an approved unconfined run in the `bg_start` result, `bg_list`, and the sidebar job row. A rejection, or a host without an approval channel, starts nothing. Each `bg_start` is approved separately and never persisted. Foreground `bash` commands follow the session sandbox policy by default; if Windows folder permissions prevent sandbox preparation, the error explains why and, on hosts that can ask for approval, tells the model to retry the exact command once with `sandbox_permissions: "danger-full-access"` and a `justification`, so DSH can ask you to approve that one call. Git Bash / MSYS2 / Cygwin and WSL cannot start inside the Windows restricted sandbox. The first time one of them is used in a restricted session, DSH asks for session consent directly; approving runs the command immediately, without a model retry. Once approved, later commands in that session do not ask again and run outside the Windows sandbox, marked as unconfined for this session. The grant is kept in memory only and disappears when the session closes or the Host reloads. Declining blocks the command. The WSL prompt states that WSL can access Windows files under `/mnt`. Niubash and PowerShell are unaffected and keep running in the native sandbox without approval. Timeout-promoted processes still follow the session sandbox policy.

#### Official conversation panel

When DSH provides the official job registry, `bg_start` registers its job there: the same job is visible in the conversation panel and can be handled with the official `job_output` / `job_kill`, completion notices and stop button.

- The panel's Background jobs section starts unfolded. Clicking a job opens the **full-screen log** (follow, search, copy, download) instead of an inline log.
- By default only the latest 20 finished jobs per conversation are kept; change this in Shell settings (0 keeps none). Jobs without output and quick one-shot commands are not recorded; official background jobs from other producers are left alone.
- A normal exit shows a completed check mark; a nonzero exit shows failed.
- With `dsh-better-sidebar` installed, a **Details** button at the right of the Background jobs heading opens the matching sidebar tab and collapses the conversation panel.

#### Optional: sidebar panel

With [`dsh-better-sidebar`](https://github.com/omdsh-dev/DSH-better-sidebar) installed, the plugin registers a **Background jobs** tab:

- View **This conversation** or **All conversations**, filtered by status (All / Running / Failed). Each row shows its name and the actual command; open it for a terminal-style streaming log (line numbers, colors, follow, search, copy, download, fullscreen), and stop running jobs with one click.
- **Default sidebar job filter** in Settings chooses the initial filter when the tab opens (All / Running / Failed, default All).
- Without `dsh-better-sidebar`, the tab is not registered; everything else still works.

## Configuration

Adjust the `shell-switch` entry in the profile's plugin configuration:

```yaml
- id: shell-switch
  name: dsh-shell-switch
  config:
    shell: auto
```

| Field | Default | Description |
|---|---|---|
| `shell` | `auto` | Preset shell: `niubash`, `git-bash`, `msys2`, `cygwin`, `bash`, `wsl`, …; `auto` picks an available bash |
| `shellPath` | empty | Explicit shell path, takes precedence over `shell` |
| `timeoutMs` | `120000` | Foreground command timeout (ms) |
| `maxTimeoutMs` | `600000` | Upper limit for a per-call `timeoutMs` |
| `maxOutputBytes` | `64000` | Output kept in memory per command; the rest goes to a spill file |
| `maxSpillBytes` | `67108864` | Spill file size limit |
| `graceMs` | `3000` | Time between requesting termination and forcing it |
| `promoteOnTimeout` | `true` | Move a timed-out foreground command to a background job |
| `loadProfile` | `false` | Load the user's `$PROFILE` when using PowerShell |
| `background.enabled` | `true` | Enable persistent background jobs |
| `background.maxLogBytes` | `8388608` | Per-job log cap; oldest bytes are dropped beyond it |
| `background.maxJobs` | `50` | Maximum number of retained jobs |
| `background.autoCleanup` | `true` | Automatically clean up finished jobs across conversations |
| `background.autoCleanupKeep` | `50` | Number of finished jobs kept by auto-cleanup |
| `embedded.enabled` | `true` on Windows, `false` elsewhere | Offer the built-in Niubash |
| `embedded.autoInstall` | `true` | Download the latest built-in bash on first start if missing (pinned baseline when the lookup fails) |
| `embedded.baseUrl` | Niubash official Release downloads | Custom download URL; takes precedence over the Settings download source |
| `embedded.releasesApi` | Niubash official Release API | Custom update-check URL; takes precedence over the Settings download source |
| `embedded.checkOnStartup` | `true` | Check once on startup (notify only, no download) |

Selection priority: the choice saved in Settings → `shellPath` → `shell` → auto detection. The Settings choice is stored in `%DSH_HOME%\shell-switch.json`.

## Notes

- **WSL**: each distribution is listed separately and uses the `bash` inside it. The plugin translates the working directory and absolute Windows paths in the command to `/mnt/<drive>/...`, but does not detect paths produced by environment variables at runtime. Distributions without bash (e.g. `docker-desktop`) cannot be selected.
- **Only bash and PowerShell**: `cmd.exe` and Niubash's `winuxsh.exe` are listed but cannot be selected.
- **Only one shell tool at a time**: choosing bash hides `pwsh`; choosing PowerShell hides `bash`. The plugin swaps the mounted shell tool directly, so the change takes effect on the next model request. Disabling the plugin restores the official tools and keeps your saved choice.
- **Sidebar terminals** follow the selection only when created; existing terminals are not switched, and an explicit shell chosen in the terminal dropdown still wins.
- **WSL and paths**: permissions, line endings and path-case behavior follow Linux semantics.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No Shell in Settings | Refresh the page; if still missing, restart DSH |
| No `bash` in the tool list | Make sure `shell-switch` is enabled and has no errors; check `%TEMP%\dsh-shell-switch-debug.log` |
| It says DSH could not be found | Set `DSH_INSTALL` to the DSH installation directory and restart |
| It says no bash shell is available | Choose a shell in Settings, or install Niubash / Git Bash / MSYS2 and click Rescan |
| A WSL distribution shows "no bash" | That distribution has no bash; use another one or Niubash / Git Bash |
| A newly installed shell does not appear | Click Rescan; for a Scoop-installed Git, make sure `$SCOOP` or the default scoop directory is present |
| After choosing PowerShell, `bash` is gone | Expected: the official `pwsh` is used and `bash` is hidden; choose a bash shell to switch back |
| `pwsh` is still in the tool list | The switch has not finished or the host filter failed; wait for the next model request, and if it persists check Status details and the Host log |
| Plugin config changed but nothing happened | Host-side changes need a DSH restart (reload the bundle); client-only `client.js` changes need a page refresh |
| It says the Niubash command is too long | Write the command to a temporary `.sh` script and run that script with `bash` |
| It says the working directory is unavailable | Make sure the path exists and is a directory; replace unexpanded `%VAR%` / `$VAR` / `~`; for WSL, use a Windows host path |
| Git Bash / MSYS2 says `couldn't create signal pipe, Win32 error 5` | The MSYS2/Cygwin runtime cannot start under the Windows restricted sandbox; this is not a folder-permission or command error. The first restricted use asks once for session consent; approving runs that shell unconfined for the rest of the session, and declining means switching to Niubash / PowerShell / full access |
| WSL cannot start / `Wsl/E_ACCESSDENIED` | In a restricted Windows session WSL cannot start under the Windows sandbox; its output may contain spaces or mojibake. The first restricted use asks once for session consent; the prompt spells out `/mnt` access to Windows files, and approving covers later WSL commands in that session |
| You want the model to troubleshoot this plugin systematically | Ask the assistant to load the bundled `troubleshoot-shell-switch` skill |

### Windows: `Win32 5` / `SetNamedSecurityInfoW`

This is usually the current account lacking permission to change the session workspace ACL, not a shell problem. Grant your account full control on that directory:

```cmd
takeown /F "your workspace directory" /R /D Y
icacls "your workspace directory" /grant "%USERNAME%":(OI)(CI)F /T
```

Alternatively, have the agent use DSH's built-in `diagnose-windows-sandbox-acl` skill. Switching the conversation to **Full access** / `danger-full-access` also avoids the ACL step, at the cost of sandbox isolation.

If you prefer not to change folder permissions or switch the whole conversation to full access, let the model retry the same command with a reason: the error includes a `sandbox_permissions: "danger-full-access"` hint, DSH asks you to approve, and only that one call is allowed when you accept.

If you use Git Bash / MSYS2 / Cygwin and see `couldn't create signal pipe, Win32 error 5` (exit code `0xC0000142`) in a restricted session, that is not a folder-permission problem: the MSYS2/Cygwin runtime cannot start under the restricted token. The first time that shell is used in a restricted session, the plugin asks for session consent directly; approving lets that shell run outside the Windows sandbox for the rest of the session (marked unconfined for this session), and declining blocks the command. Bundled Niubash is unaffected.

In a restricted session WSL may also fail with `Wsl/E_ACCESSDENIED`, usually shown as spaced-out letters or mojibake. That is not a bad command: the restricted Windows sandbox cannot start WSL, and WSL processes are outside the Windows file sandbox and can reach Windows files through `/mnt/<drive>`. The first restricted WSL call asks for session consent once, and the prompt states that `/mnt` exposure; approving covers later WSL commands in that session, declining blocks them.

## Uninstalling

Disable the `shell-switch` entry or remove the plugin:

- The `bash` tool disappears and DSH restores its official tool set (including `pwsh` on Windows).
- `%DSH_HOME%\shell-switch.json` is kept, so re-enabling the plugin restores your choice. Delete it manually if no longer needed.

## Development

- `npm run check`: syntax checks, package integrity and tests.
- Debug log: `%TEMP%\dsh-shell-switch-debug.log`.

## Related projects

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the host this plugin runs in, extended with shell selection and persistent background jobs.
- [Niubash](https://github.com/unixwin/niubash): the bundled bash distribution that makes Windows work out of the box.
- [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar): optional sidebar; enables the background jobs tab and sidebar terminal shell following.

## Contributors

Thanks to everyone who has contributed to this project.

[![Contributors](https://contrib.rocks/image?repo=tianxingdao/dsh-shell-switch)](https://github.com/tianxingdao/dsh-shell-switch/graphs/contributors)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=tianxingdao/dsh-shell-switch&type=Date)](https://star-history.com/#tianxingdao/dsh-shell-switch&Date)

## Listing

This project authorizes [DSH Plugin](https://github.com/dshplugin/dsh-plugin-hub), [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) and [dsh-plugin-index](https://github.com/polang233/dsh-plugin-index) to list this repository and display its plugin information.

## License

MIT
