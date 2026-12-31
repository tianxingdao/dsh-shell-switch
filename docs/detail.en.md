Choose which local Shell the bash tool runs in (bundled Niubash, Git Bash, MSYS2, Cygwin, WSL, PowerShell and more). Switching shells does not change the session's access policy: commands still follow the session's sandbox setting.

## What it does

- **Global and per conversation**: the choice in Settings is the default for every conversation; the Shell selector in the composer tool row overrides it for the current conversation only. Choose "Follow global setting" to remove the override.
- **Bundled Niubash**: included by default on Windows. The first install fetches the latest release, probes GitHub and the China mirror, picks the faster source and remembers it. Updates, rollback and removal are available in Settings.
- **PowerShell**: selecting a PowerShell entry swaps the model's tool from `bash` to the official `pwsh`; foreground commands stream live output and promote to background jobs on timeout.
- **Dialect guidance**: when zsh, ksh, POSIX sh, fish, cmd.exe, Nushell or Windows PowerShell 5.1 is selected, a short note in the system prompt names the dialect and its syntax limits, so the model stops writing commands that shell rejects; plain bash and PowerShell 7 add nothing.
- **Linux / macOS**: automatic detection of bash, zsh, ksh, dash, ash, sh (including BusyBox sh) and `pwsh`; `auto` prefers `$SHELL`, then bash, zsh, ksh and plain POSIX sh. fish, cmd.exe and Nushell are grouped under **Other shells**: selectable, run in their own syntax, and the model gets the matching dialect note.
- **Persistent background jobs**: processes started with `bg_start` keep running after the tool call; read logs and stop them in the official conversation panel or the optional dsh-better-sidebar sidebar.
- **Session consent**: Git Bash / MSYS2 / Cygwin and WSL cannot start inside the Windows restricted sandbox. The first restricted use asks once for session consent; once approved, that shell is not asked again in the same session.

## How to use

- Default shell: **Settings → Shell → Shell selector**.
- Current conversation: the Shell selector in the composer tool row (turn it on in Settings → Shell if hidden).
- Background jobs: ask the model to call `bg_start`, then manage them with `bg_output` / `bg_list` / `bg_kill`.
- Full documentation, screenshots and troubleshooting: [GitHub repository](https://github.com/tianxingdao/dsh-shell-switch).
