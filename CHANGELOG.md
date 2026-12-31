# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/) and this project adheres to
[Semantic Versioning](https://semver.org/).

## [0.5.3] — 2026-12-31

### Changed

- Timeout promotion now presents the way DSH 0.4's own bash tool does. The result text ends with the shipped marker line `[still running after <n>ms; moved to background job <id>]` as its last line; partial stderr, any truncation notice and the `[shell: …]`/`[shell-path: …]` identity markers are folded in before it, so both DSH's own `PROMOTED_MARKER` check and the plugin's card recognise the result as having no exit status. The shell card shows the "超时接管 / took over on timeout" badge (tooltip: job id) instead of a misleading `exit 0`, and `bg_output`/`bg_kill` descriptions and the troubleshooting skill explain how to continue from the job id.
- Background jobs now forward the model's short `label` to DSH 0.4's job record as `description`, so the official session panel shows that heading instead of the raw command. This applies both to jobs started with `bg_start` and to jobs re-registered after adoption or a reload; a missing label, or one identical to the command, is omitted so the panel keeps its own fallback. Covered by `test/job-registry.test.mjs`.

### Added

- Shells with their own syntax are now selectable instead of hidden as "not selectable": fish (Linux/macOS), cmd.exe (Windows) and Nushell are grouped under **Other shells**, run in their own dialect (`fish --no-config -c`, `cmd.exe /d /s /c`, `nu -c`), tagged in the picker and in the status payload (`native: false`), and `auto` still prefers native shells. `cmd.exe` can also be added manually on Windows. Their syntax is the model's job: each gets its own dialect note (see below).
- `dsh-better-sidebar` integration for its **任务管理 / Task Manager** drawer: rows merged from this plugin's jobs (matched by official job id or by command) open the plugin's own full-screen log instead of the sidebar viewer, and merged history survives panel switches and reloads. A 「更多 / More」 button sits at the right of the drawer header, immediately left of the collapse chevron, and switches to — or opens — the Background jobs tab inside the same tab strip. The enhancement applies to both Task Manager instances (right split pane and bottom workbench). The `/jobs` endpoint can skip the title lookup and caches titles.
- Model-facing dialect guidance: when the selected shell is zsh, ksh, POSIX sh (dash/ash/BusyBox), fish, cmd.exe, Nushell or Windows PowerShell 5.1, the plugin registers a dynamic system-prompt section (`tool:shell-switch-dialect`) naming the dialect and the bash-only / PowerShell 7-only syntax that fails, so the model rewrites commands instead of retrying them verbatim. The text is evaluated on every prompt assembly against the conversation's current selection (global or per-session) and is empty — withdrawn — for plain bash and PowerShell 7. It depends only on the dialect, so switching between two copies of the same shell does not churn the prompt. Covered by `test/shell-guidance.test.mjs`.
- Linux and macOS now have real shell discovery instead of an empty picker: `posix-shells.js` scans PATH and common bin directories (`/bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, …) for bash, zsh, ksh, mksh, dash, ash, sh, PowerShell 7 (`pwsh`), fish and Nushell, de-duplicating by real path so `/bin/sh -> dash` is one row. `auto` prefers the login shell named by `$SHELL`, then bash, zsh, ksh and plain POSIX sh; a minimal host that only ships `sh`/dash or BusyBox still gets a usable entry (BusyBox keeps its applet symlink path, since `/bin/busybox -c` is not a shell call). fish and Nushell are detected as selectable entries in the **Other shells** group (see above); POSIX sh entries carry a syntax caveat shown beside the selector. Shell versions are probed for zsh and ksh too, and the picker group is renamed **Bash 系列**.

### Fixed

- The plugin now finds the running DSH installation when `dsh` is started through a global-install symlink (the normal layout of `npm i -g` and pnpm on Linux/macOS, where `bin/dsh` points at `lib/bin.js`). `dshRequire()` probes both `process.argv[1]` and its resolved real path, instead of failing with “cannot locate the DeepSeek Harness installation”.
- Manually adding a BusyBox applet symlink (for example `/tmp/ash -> /bin/busybox`) is no longer rejected after `/bin/busybox` was refused in the same session: the manual-shell classification cache key now includes the invoked name, since BusyBox dispatches on `argv[0]`.
- A saved default shell that points at an older bundled-Niubash directory now follows the active install: an install, upgrade or rollback rewrites the stored selection to the new path immediately when the active version changes (shell discovery does the same as a fallback for an edited store). Resolution also returns the current embedded entry when a stale path is still in memory. Settings, job terminal labels and transcript markers show the new version instead of a bare `niu.exe`.

## [0.5.2] — 2026-12-24

### Added

- The plugin detail page in Plugins → Installed now shows a concise introduction (from `locale/*.json` `meta.detail` → `docs/detail.*.md`) followed by the same Shell settings section as Settings → Shell, instead of rendering the full README.
- A fresh embedded-Niubash install now resolves the newest upstream release
  from the Releases API and downloads that version, so a new Niubash release no
  longer requires bumping a version constant in the plugin. When the lookup
  fails (offline, rate-limited, malformed response), the release has no asset
  for this platform, or its tag is older than the pinned baseline, the pinned
  `1.5.8` baseline is installed instead. Explicit updates and rollbacks keep
  their exact target tags.
- The built-in Niubash download source now defaults to Automatic. Before the
  first download the plugin probes both the GitHub release asset and the China
  mirror (`gh-proxy.com`) in parallel, picks the faster working source,
  falls back to the other source when the archive download or checksum fails,
  and remembers the working source in `shell-switch.json` so later installs,
  update checks and upgrades reuse it without probing. The release-API lookup
  also races GitHub and the mirror when the source is Automatic. The Settings
  selector offers Automatic, GitHub and the China mirror; older settings files
  that only carry the previous default `github` migrate to Automatic.
- Shell-path and directory preflight: `bash` and `bg_start` reject a missing or
  non-directory working directory, unexpanded `%VAR%` / `$VAR` / `~` paths and
  overlong Niubash commands before starting; `bg_start` resolves relative
  working directories against the session workspace.
- Manual shell paths report missing files, directories, unexpanded variables and
  non-shell files with every checked location; entries that stop working remain
  listed with their reason and a Remove button, and a saved selection that falls
  back shows the reason and checked locations.
- A Windows ACL sandbox-preparation failure on foreground `bash` now tells the
  model it may retry the exact command once with
  `sandbox_permissions: "danger-full-access"` and a justification when the host
  can ask for approval; the existing DSH approval prompt then allows only that
  one call outside the sandbox without switching the whole session.
- An on-demand bundled skill `troubleshoot-shell-switch` is registered when the
  host provides `ctx.skills`. Only its name and short description enter a
  session's skill catalog; loading it returns a concise guide covering shell
  selection, launch preflight, manual paths, bundled Niubash, WSL/PowerShell
  and background jobs. Hosts without a skill registry are unaffected.
- Per-conversation shell overrides: the composer selector now changes only
  the current conversation (memory only, cleared when the conversation
  closes or the Host reloads), while the Settings page remains the global
  default for new and non-overridden conversations. Foreground commands,
  `bg_start`, shell environment facts and terminal following resolve the
  conversation's own choice first.
- On Windows, Git Bash / MSYS2 / Cygwin and WSL cannot run inside DSH's
  restricted-token sandbox (Cygwin aborts on its private signal pipe;
  `wsl.exe` returns `Wsl/E_ACCESSDENIED`). The first restricted-mode
  foreground call for such a shell now asks DSH's approval service once for
  that session + shell + sandbox mode, directly inside the call: approval
  runs the command and later commands in that session outside the Windows
  sandbox (memory only, marked `*-unconfined-consented` and
  `[sandbox: session-consent: ...]`; the WSL prompt spells out `/mnt`
  access to Windows files), while rejection, cancellation or a missing
  approval channel blocks without spawning. Niubash and PowerShell keep the
  native sandbox untouched.
- PowerShell now mirrors the bash tool inside this plugin: settings changes
  between bash and PowerShell swap the mounted `bash` / `pwsh` tool in place
  (no new conversation needed), foreground PowerShell commands stream live
  output, and timeout promotion uses the same background manager. The
  official `pwsh` tool's `run_in_background` and own timeout promotion are
  disabled so `bg_start` / `bg_output` / `bg_list` / `bg_kill` remain the only
  background entry for both dialects.
- Windows PowerShell 5.1 and detached PowerShell commands are checked against
  the Windows ~32K command-line limit before spawn, with the same `.ps1`
  script-file guidance as the Niubash preflight.
- GitHub Actions runs `npm run check` and `npm pack --dry-run` on every
  push and pull request, across Ubuntu and Windows with Node 20, 22 and 24.
- CI actions use `actions/checkout@v7` and `actions/setup-node@v7` (Node 24
  action runtime).

### Fixed

- The shell tool offered to the model now follows the stored choice even when
  it changes outside this plugin's Settings page (a hand-edited
  `shell-switch.json`, a backup copied over it, or another DSH host sharing
  the same home): the mounted dialect is re-checked before every model step
  and swapped (`bash` ↔ `pwsh`) on a mismatch, so the offered tool no longer
  stays `pwsh` while commands run in bash (or the reverse) until the Host
  restarts. A command that arrives while the mount is still stale is refused
  with a clear message instead of running in the wrong shell.
- Opening a new conversation that had no saved background-job history no longer
  triggers a React #185 (maximum update depth) crash in the UI; the official
  job-history bridge now notifies subscribers only when history actually exists
  or changes.
- The job-registry suite passes on Node 20 and 22 as well as Node 24: while
  waiting for an `unref()`ed detached child to settle, the test now keeps a
  referenced timer in the race (also turning a real hang into a readable
  timeout). Node 20/22 no longer cancel the test for an empty event loop.
- Background-job elapsed times follow the active UI language everywhere
  (Chinese `2小时25分` / `20分14秒` / `18秒`, English `2h 25m` / `20m 14s` /
  `18s`): the jobs sidebar and log view use the same wording as the official
  session panel, and the official panel's live timer is no longer rewritten
  from the DOM in a second format. Live rows adopted after a plugin reload keep
  the manager's real start time in the official snapshot, so the timer no
  longer alternates between `小时`/`h` and `秒`/`s` or restarts on reload.

## [0.5.1] — 2026-12-22

### Added

- Foreground `bash` calls show live output in the tool card while running, and
  `bg_start` calls render as expandable job cards with streaming logs and a final
  output snapshot. A conversation card keeps its snapshot after the sidebar clears
  the job.
- Sidebar job rows have a **Log** button that opens the detail modal directly, with
  a fullscreen toggle and job metadata (status, pid, elapsed time, working
  directory, start time).
- The Shell settings page adds a **Quick finish threshold** setting (default 15
  seconds, 0 disables it); the background-jobs tab has a gear button that opens
  Shell settings.
- In a restricted sandbox, `bg_start` can request a one-shot approval with
  `sandbox_permissions: "danger-full-access"` and `justification`; nothing starts
  without approval, each call is approved separately and nothing is persisted.
  Approved jobs are marked as running outside the sandbox.
- Embedded Niubash downloads and updates can be stopped midway, and the built-in
  card can be hidden after removing the embedded bash and restored later.

### Changed

- Official-panel and sidebar job records stay in sync: clearing finished jobs or
  letting retention drop them removes the matching sidebar records and log files;
  reopening a conversation merges finished history back in.
- Running jobs in the official panel use the manager's start time, so both views
  show the same elapsed time; the approved-outside-sandbox marker in sidebar rows
  now follows the running status.
- Built-in Niubash below 1.5.7 shows an upgrade advisory; 1.5.8 remains the default
  for fresh installs.
- Log details are cleaned of color codes, hyperlinks, titles and other control
  sequences before display, copy or download; paged log reads stop on complete
  UTF-8 character boundaries.

### Fixed

- Plugin reloads re-register still-running jobs in the official registry and clean
  up duplicate terminal rows left by earlier registrations; stale terminal rows no
  longer delete the current manager record or its log.
- Startup pruning no longer removes a still-live adopted/orphan job, an orphaned
  job is watched after a restart, stopping an adopted job settles once its
  process exits, and a disposed plugin instance no longer overwrites the shared
  job index.
- Running logs are not truncated while the shell still writes to them; finished
  logs are trimmed to the 8MB cap, and orphan cleanup protects files referenced by
  another live host.
- Background-job list requests discard stale replies after switching sessions or
  views, log polling waits for the previous request, card polling retries transient
  failures, and the official-panel enhancer applies refresh results in order.
- Fixed Shell settings opening from the account menu or shortcuts on DSH 0.3, Git
  Bash coreutils PATH not reaching foreground commands, hidden shells not being
  configurable, a removed shell lingering in the picker draft, and Collapse all not
  including the current conversation.

## [0.5.0] — 2026-12-18

### Added

- Built-in Niubash downloads now have a selectable source: GitHub (default) or the China mirror `gh-proxy.com`. The choice is stored in `shell-switch.json` and applies to install, update checks, archive downloads and checksum fetches; explicit `embedded.baseUrl` / `embedded.releasesApi` config still overrides it.
- DSH 0.3.x: publish the shell chosen in the selector to every shell tool
  call through `ctx.shellEnv` as `DSH_SHELL_SWITCH_SHELL` and
  `DSH_SHELL_SWITCH_SHELL_PATH`; hosts without the service keep working.
- The official Shell settings page now appends the dsh-shell-switch selector
  through the public `plugins.detail.section` slot.
- A compact shell switch in the composer tool row
  (`conversation.input.left`): the pill shows the shell commands actually run
  in and picking another applies it to the next command, so switching no longer
  costs a trip through Settings. It ticks the saved choice and offers
  **Follow global setting** for the automatic pick. The menu opens
  with a "Shell switch" caption, and its last row (**Hide from this box**) hides
  the switch; Settings → Shell carries a
  "Show the shell switch in the composer" checkbox (on by default) as the only
  way back, served by `POST /api/dsh-shell-switch/ui`.
- The Shell selector now notes that the official Terminal page's command
  timeout and per-stream output cap belong to the official terminal executor
  only, and that dsh-shell-switch's own timeoutMs / maxOutputBytes are a
  separate setting.
- Background jobs now register with the official DSH job registry when the
  host provides `ctx.jobs`. `bg_start` uses the registry-issued id, so the
  conversation panel, `job_output` / `job_kill`, completion notices, and the
  stop button all see the same job as `bg_output` / `bg_kill` and the sidebar.
  Jobs that survive a host restart are re-registered when their conversation
  opens; owner teardown settles only the registry record and leaves the
  detached process running. The registry's per-owner limit now surfaces as a
  readable `bg_start` error. Without the registry the detached tools keep
  working unchanged.
- The official conversation panel keeps only the newest N finished jobs per
  conversation (default 20, configurable on the Shell settings page; 0 keeps none).
  Finished jobs with no log and quick successful one-shots are not recorded there,
  and records from other producers are left alone. A normally completed job shows
  the completed check mark; a nonzero exit remains failed.
- The background-jobs section of the official conversation panel now starts
  unfolded, and clicking one of this plugin's rows opens the sidebar's fullscreen
  log (follow, search, copy command/log, download; Esc or ✕ to close) instead of
  the small inline drawer. The redundant row-end chevron is hidden for those rows;
  official native job rows keep their built-in expand.
- When `dsh-better-sidebar` is installed, the official background-jobs heading
  carries a **详情 / Details** control at the right edge of the heading row (beside
  the drag handle); it opens the sidebar's Background jobs tab for the same
  conversation, switches an already-open tab back to "this
  conversation", and closes the session panel so the sidebar is unobstructed.

### Changed

- The plugin no longer caps the DSH version: `engines.dsh` and the DSH peer dependency
  ranges now set only a minimum version.
- While an embedded Niubash install, update or rollback is in progress, the action row
  shows only the button for that running operation; the other actions are hidden.
- The Shell settings page adds a **Default sidebar job filter** dropdown (All / Running /
  Failed, default All) that selects the filter the sidebar's background-jobs tab opens
  with; the in-tab filter buttons still override it for the current view.
- The Shell settings page puts the sandbox/pwsh caveats and the official-panel
  retention rules into `!` hover/focus bubbles next to the Shell selector and the
  official panel retention label; the sidebar-follow row names `(dsh-better-sidebar)`
  and remains hidden without that plugin.
- Sidebar background-job rows now show the actual command under the label (one line,
  ellipsis, full text on hover) and no longer show the internal job id; pid, status
  and elapsed time remain.
- The Shell settings page is one page (no tabs) laid out like the host's own
  settings: a muted group heading over a rounded card of label/description rows
  with the control on the right, and switches instead of bare checkboxes. The
  groups are Shell (dropdown, Save, Advanced, Add manually, Rescan), Behaviour
  (sidebar-terminal following, the composer switch), Status details, Built-in
  Niubash, and Plugin info.
- The status card lists only the shell in effect and its path; the saved choice
  appears only when it differs from the effective one, so automatic mode is not
  reported as a discrepancy. Sandbox mode, fallback config and notes were
  dropped: they are session or internal state, not something to read here.
- The **Advanced** form is a disclosure inside the Shell group, not a tab:
  each shell keeps its own arguments, environment and PATH prefix, and the form
  always edits whichever shell the dropdown shows (its title names that shell).
- **Manual path** moved behind an **Add manually** button, and the input only
  appears on demand; added paths stay listed there and can be removed again.
- The bundled bash card sits at the bottom of the page: current version first,
  then remove / check / update / roll back, with the target version on the
  update and roll-back buttons instead of a separate version list, and the
  "this is a bundled bash" sentence last.
- Settings route host admission reads the optional connection service via
  `ctx.get('connection')` (adopted #3) instead of requiring `connection` in the
  `inject` list: the plugin keeps loading on a host without a connection
  service and falls back to the same-origin check.
- The embedded Niubash baseline (`EMBEDDED_VERSION`) is now **1.5.8** (was
  1.5.3): fresh installs and the first-download fallback use the latest
  upstream release; existing installs keep the version they run.
- The background-jobs panel now follows the host settings design. Its toolbar holds
  the This conversation / All conversations switch, a count pill, an All / Running /
  Failed filter, expand-or-collapse-all (in All conversations) and compact
  清理已结束 / 刷新 buttons on one row at normal dock widths; the group heading
  action 前往会话 uses the same neutral bordered button. The options row carries
  the 自动清理已结束任务 switch with 保留最近 N 条, and the 隐藏快速结束的一次性命令
  switch whose quick-job count stays on its label even when the switch is off.
  Groups are titled with the originating conversation's title (resolved through
  `sessionQuery.readTitleSnapshots`, falling back to directory·short id when
  unavailable), and the empty-session link to other conversations shows only
  when this conversation has no visible jobs.
- Job rows put the label over an id/pid/status/elapsed line: 重启后接续 is gone; every
  non-running job reads 已结束 followed by 手动停止, 调用结束, 正常退出 or 失败终止
  (a non-zero exit also shows its code). Only running (green) and failed (red) carry
  colour; all other states and the elapsed time stay neutral. Each row has 复制命令,
  日志 (or an accented 收起日志 when open), 停止 (red, live only) and 清理, all sharing
  the same bordered pill geometry; copying briefly reads 已复制.
- The log viewer shows the launched command (`$ …`) as its first line, aligned with
  the numbered output and in the terminal's normal text colour, followed by the
  terminal-style stream. Expanding a log shows its terminal and working directory;
  the toolbar keeps follow-latest, search with an inline clear ×, 复制日志, download
  and fullscreen. The fullscreen view portals to the page, fills the window with
  comfortable padding, repeats terminal/working-directory metadata and offers
  复制命令 before 复制日志; the only close control is the header ✕.

### Fixed

- Closing Settings while the built-in Niubash download is running no longer loses it: the progress stays on the host, and reopening Settings shows the same download/extract progress (or the result, if it finished meanwhile) instead of going blank.
- Changing a Shell settings preference (download source, sidebar-terminal following,
  composer switch, official-panel retention, default sidebar filter) now returns the
  saved state immediately instead of waiting for a shell rescan; the confirmation is
  shown under that row and clears itself. Checking for updates shows a visible
  "checking" line, and an up-to-date or freshly updated built-in Niubash is marked
  `(最新)` next to the current version instead of showing a separate result line.
- Background jobs that stop without producing a single log byte are no
  longer recorded: the record is removed from the job index and the panel
  (and `bg_list`), its empty log file is deleted, and zero-log records left
  by earlier versions are dropped on load. A running job is still listed
  before its first output line; a job that wrote output is kept after it
  stops.

## [0.4.10] — 2026-12-16

### Changed

- **DSH 0.3.x is supported.** `engines.dsh` is now `>=0.2.1-rc.2 <0.4.0`
  (previously `<0.3.0`, which made the plugin market flag the plugin as
  incompatible on 0.3.x), and the DSH peer ranges accept `0.3.0-rc.1` and
  above.

### Fixed

- Settings routes get host-level authentication on DSH 0.3.x through the
  WebServer's own route auth (default `required`, decided by the connection
  plugin's `webserver/authorize` listener): 0.3.x removed
  `ctx.connection.requestRejection`, so the handler falls through to its
  same-origin check. 0.2.x keeps the previous path.
- The Settings API no longer fails with `cannot get property "connection"
  without inject` where the connection service is not already on the
  context — the plugin now declares `connection` in its `inject` list. This
  was what broke the background-jobs page's list read (读取任务列表失败).

## [0.4.9] — 2026-12-09

### Security

- The Settings HTTP surface now goes through the host's connection admission
  (`ctx.connection.requestRejection`) before its own same-origin check: the
  same Host/Origin validation and browser-session/API authentication every
  Host API route gets, answered 401 (unauthenticated) or 403 (untrusted
  origin). Hosts that predate the API (older than 0.2.1-rc.5) keep the
  existing same-origin check as the fallback.

## [0.4.8] — 2026-12-08

### Added

- **SHA256 verification of every embedded-bash download.** Install and update
  now fetch the upstream `SHA256SUMS` manifest from the same release and hash
  the archive before extracting it. A corrupt or incomplete download — or a
  tampered one — fails loudly with the expected and actual hashes and the
  archive is deleted, instead of a half-installed shell surfacing later as an
  odd runtime error. A release without a manifest for the asset also fails
  closed; only an asset name without a parseable version skips the check.
- **Install/update progress in the Settings page.** The host now exposes
  `GET /embedded/progress`, which reports what a running embedded install or
  update is doing (downloading with byte counts and percent, verifying the
  checksum, extracting, self-check). The page polls it while the action is in
  flight and shows a live status line, instead of a bare "working…" label for
  the whole multi-minute download.

### Changed

- The pinned embedded Niubash for fresh installs and the update check's
  fallback is now **1.5.3** (previously 1.5.1). Existing installs keep the
  version they run until updated.

- `test/embedded.test.mjs` pins the checksum verification: matching hash
  passes, a corrupted archive fails with the mismatch message, an asset the
  manifest does not list is rejected, an asset name without a version skips
  the check, and a missing manifest fails the install.

## [0.4.7] — 2026-12-02

### Fixed

- **The bundled bash could not be installed or updated on any machine whose
  PATH resolves `tar` to a GNU build.** Extraction ran
  `tar -xzf C:\…\niubash-v1.5.1-win-x64.tar.gz -C C:\…\v1.5.1`. GNU tar — the
  build Git for Windows, MSYS2 and Cygwin ship — reads the `C:` as `host:path`
  and shells out to rsh, so the call died with
  `tar (child): Cannot connect to C: resolve failed` / `gzip: stdin: unexpected
  end of file` / `Child returned status 128` and unpacked nothing. bsdtar (the
  `tar` in Windows 10 1803+) has no such rule, which is why the plain call
  worked everywhere it had been tried. Removing the old version and reinstalling
  then left the user with no bundled shell at all. Extraction now uses the
  system bsdtar by absolute path, and falls back to bare names with a working
  directory — no argument carrying a colon — when it is absent; a target on
  another volume gets an absolute path plus `--force-local`.
- **A package that unpacked but was not usable only failed on the first
  command**, as an unexplained `niu: 拒绝访问。 (os error 5)` with no output at
  all. Install and update now self-check before the `current` pointer moves:
  the launcher and the `winuxcmd\bin` payload must both exist, and the shell is
  run once (`-c ':'`) so its first-run setup — which materializes
  `winuxcmd\usr\bin` and its state file next to the executable — happens in the
  host process instead of inside the sandboxed first command. A tree that fails
  that check is reported at install time, naming what is missing, and the
  previously working version stays active. The update path now uses this same
  check instead of the narrower "does `--version` answer" probe.

### Added

- `test/embedded.test.mjs` pins both behaviours: where `tar` is taken from
  (system bsdtar by absolute path, colon-free arguments otherwise,
  `--force-local` for a cross-volume target), a real extract round-trip from an
  archive that sits on a Windows drive, the failure message naming the tar that
  actually ran, and the self-check verdicts for a missing launcher, an
  incomplete package, and a real install.

## [0.4.6] — 2026-12-01

### Added

- **Timeout promotion: a foreground command that runs out of time is no longer
  killed.** At the deadline the still-running process is handed to this plugin's
  own background manager, the call returns
  `[still running after 120000ms; moved to background job bg-xxxx]`, and the
  work continues — readable with `bg_output`, stoppable with `bg_kill`, visible
  in the sidebar panel tagged "took over on timeout". Two-minute builds and test
  runs that used to die at 120 s now finish. A promoted job rides on DSH's
  managed subprocess, so unlike `bg_start` it does not outlive the host; the new
  `promoteOnTimeout` config (default on) turns it off.
- `npm test` (`node:test`) covers the adoption path: the job record, the output
  mirror (flushed on read and on its own interval), what the model already saw
  not being repeated, settlement, kill, and restart reconciliation. It runs from
  `npm run check` too, so a release cannot ship a broken job manager.
- **Advanced settings per shell.** Every picker entry carries its own display
  name, a hide-from-the-list flag, extra arguments, extra environment variables
  and PATH prefixes. Settings are stored per `path#distro` and apply to
  foreground calls, `bg_start` jobs and promoted jobs alike; the arguments land
  where each dialect expects them (before `--ec` for the bundled Niubash, before
  `-c` for bash, after `bash` inside WSL, before `-NoLogo` for PowerShell).
  Every value is capped and an invalid `KEY` is dropped, so a mistyped setting
  cannot make a shell unusable.
- **A shell × sandbox × execution-path matrix** (`test/matrix.test.mjs`): every
  dialect on the foreground, background and promoted paths, with the sandbox
  mode asserted to leave the invocation untouched; payload fidelity for quotes,
  metacharacters and non-ASCII; the sandbox-failure message per mode; where each
  advanced setting lands; and a real run through the built argv for the shells
  this machine actually has.
- `POST /api/dsh-shell-switch/shell/config` stores one shell's advanced settings.

### Fixed

- **The Shell settings page rendered blank.** The effect that refills the
  per-shell advanced form closed over the dropdown's active value, which was
  declared *after* the early return for "state not loaded yet" — on a cold visit
  that binding was still uninitialized when the effect ran, so the page died
  with a `ReferenceError` and the settings pane stayed empty. The value is now
  computed above the early return.
- **`bg_list` failed with "value is not lossless JSON" whenever a promoted job
  existed.** A promoted job has no pid of its own and the tool payload passed
  `pid: undefined`, which the tool-result validator rejects. The key is now
  omitted instead of set to undefined, in the manager's snapshot and in both
  tool payloads, and a regression test drives `bg_list` over a promoted job to
  assert the whole result round-trips through JSON.
- **Windows PowerShell 5.1 produced no output at all.** Its source travelled on
  stdin as base64, but the UTF-8 prologue initializes `[Console]`, after which a
  redirected `Console.In` no longer yields the piped program — the bootstrap
  decoded an empty string and the command ran as nothing. 5.1 now carries the
  source in `-Command`; PowerShell 7 keeps the stdin handoff, which has no
  command-line length limit. Found by the new matrix, which executes the real
  5.1 on this machine rather than inspecting the argv.

### Changed

- **The Shell settings page opens immediately.** It used to sit on "detecting
  local shells" for seconds because the host probed synchronously — one `reg
  query /s` per hive (~3 s), a stopped WSL distro's first `bash -c` (4.7 s
  measured) and each shell's `--version` all ran on the event loop, so even the
  already-computed response could not be written until the last probe finished.
  Every probe now spawns asynchronously, the HTTP surface only reads a cache,
  and the reply reports what it had to leave out (`pending`) so the page comes
  back for it. The same page now answers in ~45 ms cold and ~4 ms warm; the
  first load of the day also starts from the previous run's results, which are
  persisted in `$DSH_HOME/shell-switch-scan.json`.
- **The page no longer flashes an empty screen.** It paints the last list this
  browser rendered (kept in `localStorage`) and replaces it with the live one as
  soon as it arrives.
- **Saving a shell no longer triggers a full rescan** of the registry (the
  rescan button still does). The path came from the list the page had just
  rendered, so the ~3 s was spent for nothing.
- **Manually-added shell paths are validated once**, not on every page load: the
  `--version` probe that guards against a bogus binary is memoised against the
  file's mtime and size.
- **One module decides how a shell is invoked** (`argv.js`). The argv builders
  and the dialect predicates used to live inside the host half; the `bash` tool
  and the background manager now share them, which is what makes those two paths
  testable together.
- `npm run check` runs the test suite, so a release cannot skip it.

## [0.4.5] — 2026-11-30

### Fixed

- **The 0.4.4 npm tarball was incomplete.** `index.js` imports `./terminal.js`,
  but `files` did not list it, so a 0.4.4 installed from npm failed to load.
  0.4.5 ships `terminal.js` and `acl-hint.js`, and `npm run check` now verifies
  that every relative import of every shipped module is itself shipped — a
  missing module fails the check instead of the release.
- **"Hide quick one-shot commands" was bound to an inverted state**: the row
  filtered by default while the checkbox rendered unchecked. It is now checked
  by default and matches its label.

### Added

- **Tool cards show the execution facts.** Each `bash`/`pwsh` row displays the
  shell that actually ran the command (plus cwd and exit status) and expands to
  the command and output with copy actions. The shell is captured when the run
  starts, so changing the selection later never rewrites history.
- **Windows ACL failures explain themselves.** When the sandbox cannot add its
  access rules, the error now carries the check (`icacls`, owner), the one-time
  repair (`takeown` + `icacls /grant`), a pointer to the bundled
  `diagnose-windows-sandbox-acl` skill, and the `danger-full-access` fallback.
  A failure on the `%TEMP%\dsh-acl-locks` lock file gets its own TEMP guidance
  instead of the workspace one.
- **Troubleshooting section** (both READMEs) for the `Win32 5` workspace-grant
  failure, including why `Authenticated Users:(M)` and an unfiltered
  `Administrators:(F)` are not enough.

### Changed

- **The background panel no longer lists one-shot commands.** A job that exited
  0 within 15 seconds was started in the background by mistake; it is hidden by
  default behind a checkbox that reports how many rows it holds. Failures,
  stopped jobs and long runs always stay visible.
- **`bg_start`'s description** now limits it to long-running processes (dev
  servers, watchers, daemons) and names `bash` for one-shot commands.

## [0.4.4] — 2026-11-27

### Added

- **Sidebar terminal integration** — the optional terminal-controller bridge
  feeds the same detected shells into the terminal dropdown, including separate
  WSL distributions with the correct `-d <distro> bash` launch arguments. When
  `dsh-better-sidebar` is installed, Settings → Shell shows **New sidebar
  terminals follow this shell selection** (on by default). The preference is
  persisted; only newly opened terminals follow, and an explicit choice in the
  terminal dropdown always wins. Missing or late-installed optional plugins are
  handled without changing the model-facing bash/background-job behavior.
- **Terminal follow preference route** — `POST /terminal/follow` accepts
  `{ "follow": boolean }`; the current terminal-facing path is exposed in the
  Settings state.

### Changed

- **Automatic background-job cleanup is now on by default**, globally across
  all conversations: keep the newest **50 stopped jobs** and remove older
  records and logs. Running/stopping jobs are never removed. The panel's on/off
  choice and retention count now persist in `shell-switch.json` across restarts.
- **Chinese and English READMEs refreshed** for terminal following, manual
  paths, global cleanup, current defaults and the latest HTTP surface.

### Fixed

- **Empty job logs no longer stay on "Loading…" forever** — the client now
  distinguishes the initial request from a successfully-read empty log and
  shows "No output" for stopped commands that produced none.

## [0.4.3] — 2026-11-26

### Added

- **Manually add a shell path** — besides auto-detection, the Settings → Shell
  page now has a "或手动输入 shell 路径 / Or enter a shell path manually" field.
  Type any executable path (e.g. a custom bash build, or a shell in an unusual
  location) and click "添加此路径 / Add this path": the path is validated (it must
  exist and be a bash-family shell or PowerShell — `cmd.exe`, `notepad.exe`, or a
  random binary is rejected with a clear error), its version is probed, and it is
  **added as a new option in the dropdown** under a "手动添加 / Manually added"
  group. You then pick it in the dropdown and Save as usual. Manually-added
  paths can be removed again from the same card.

## [0.4.2] — 2026-11-25

### Added

- **Embedded Niubash online update** — the built-in bash card now supports
  **check-for-update / one-click upgrade / rollback**:
  - *Check update* queries the GitHub Releases API and compares the latest tag
    to the installed version with a real semantic comparison (`1.10.0 > 1.9.0`);
  - *Upgrade* downloads the new version into its own directory, runs
    `niu --version` to verify it executes, then atomically flips a `current`
    pointer (a failed upgrade leaves the old version usable);
  - *Rollback* keeps the most recent previous version and offers a one-click
    rollback (an explicit pointer rewrite, not blocked by the downgrade guard);
  - **Downgrade guard**: `updateEmbedded` refuses to install an older version
    than the current one (unless `allowDowngrade`), so a future plugin build
    that pins a lower fallback `EMBEDDED_VERSION` can never downgrade a user who
    already upgraded;
  - *Startup check* (`embedded.checkOnStartup`, default on) notifies only, never
    downloads or switches;
  - New routes `POST /embedded/check`, `/embedded/update`, `/embedded/rollback`;
    config `embedded.{releasesApi,checkOnStartup}`.
- **Network-resilient downloads** — the embedded-bash download now streams to
  disk with resume-on-reset retries (up to 5 attempts, resuming from already
  received bytes via HTTP Range), so it completes on flaky links that reset
  (`ECONNRESET`) — verified against the real GitHub release asset.

### Fixed

- **Windows shell-detection cleanup** — `System32\bash.exe` and the Store
  `WindowsApps\bash.exe` are the legacy WSL launchers (they hardcode
  `/bin/bash`, absent on usrmerge distros like Ubuntu 24.04); they are no longer
  listed as broken "bash" rows next to the real `wsl.exe -d <distro>` entry.
- **WSL distro-name mojibake** — a UTF-16LE value misread as UTF-8 produced
  garbage like `WÖ°ØLÖ…`; distribution names are now sanitized and bad decodes
  dropped. The WSL row shows the distro's own bash version (e.g. `5.2.21`), and
  the picker option no longer inlines the long note.

- **Background jobs now work for every shell** (previously only the bundled
  Niubash produced logs when detached):
  - **Git Bash / MSYS2** — a detached launch now gets its own `usr/bin` +
    `mingw64/bin` on PATH, so `sleep`/`ls`/`date` resolve;
  - **WSL** — the command is written to a `.sh` and run as
    `wsl.exe -d <distro> bash <file>` (a `-lc "<cmd>"` argument mangles `$i`
    and `$(...)`, and without `-d` it fails with `exit 127 /bin/sh: bash: not
    found`); the distro is auto-resolved when not supplied; WSL detection no
    longer misclassifies a Git Bash `bash.exe` as WSL;
  - **PowerShell 7 / 5.1** — `spawn(detached)` exits without running the command
    on Windows, so PowerShell jobs launch through `cmd /c start "" /b` (which
    keeps a console context) and adopt the real `pwsh` PID from a pid file.
  All five shells (embedded Niubash, Git Bash, WSL, PowerShell 7, PowerShell
  5.1) now produce streaming background logs — verified on a live host.

### Changed

- README / README.en / package description / locale updated to cover the
  bundled bash, online update, and the background-jobs panel, with screenshots
  under `docs/screenshots/`.

## [0.4.1] — 2026-11-24

First public release of the embedded-bash feature. (0.4.0 was withdrawn before
publication and its version number is retired, so this ships as 0.4.1.)

### Added

- **Embedded Niubash** — the plugin can ship a self-contained bash so a machine
  with no bash (Windows) works out of the box. On Windows it is on by default;
  on Linux/macOS it is off by default (a system bash already exists) but
  selectable. It downloads the official Niubash (MIT) release for the current
  platform (win/linux/macos × x64/arm64) into `%DSH_HOME%/embedded-niubash` and
  runs commands via the project's `--ec` encoded-command handoff.
- **First-run default**: with no saved choice and the embedded bash installed,
  `auto` picks the embedded Niubash (ready out of the box); once you pick any
  shell and save, your choice wins and is never overridden.
- Settings: a "Built-in bash (bundled)" picker group and a download/remove card;
  new routes `GET /api/dsh-shell-switch/embedded`, `POST /embedded/install`,
  `POST /embedded/remove`.
- Config `embedded.{enabled,autoInstall,baseUrl}`.

### Changed

- A not-yet-installed embedded shell is never an automatic default
  (`firstUsable`): it must be selected explicitly, and only after install.
- The picker gives the embedded bash its own group; a locally-installed Niubash
  stays in the normal "can run bash" group alongside Git Bash / WSL.

### Fixed

- **WSL now works on modern distros**: the plugin launched WSL via the legacy
  `System32\bash.exe`, which hardcodes `/bin/bash` and fails on usrmerge distros
  (Ubuntu 24.04+) with `execvpe(/bin/bash): No such file or directory`. WSL
  entries now run through `System32\wsl.exe` as `wsl -d <distro> bash -lc <cmd>`.
  Verified on Ubuntu 24.04.

## [0.3.0] — 2026-11-18

### Added

- **Persistent background sessions** — a self-contained alternative to
  `@deepseek-ai/dsh-tool-jobs`. Four model tools (`bg_start`, `bg_output`,
  `bg_list`, `bg_kill`) spawn **real detached processes** (surviving the tool
  call and a harness restart), stream their output from a per-job log file, and
  stop the whole process tree. No dependency on the DSH job packages.
- **Background-jobs sidebar tab** in `dsh-better-sidebar` (optional): this
  conversation / all conversations views, tree grouped by conversation, a
  readable session label with an **Open conversation** jump button, and a
  per-job streaming log.
- **Terminal-style log viewer**: dark palette, line-number gutter, ANSI SGR
  color parsing (java/Spring logs render in their real colors), light syntax
  tints and error/warning row highlighting for plain logs, plus follow-latest,
  search-highlight, copy, download, and fullscreen.
- HTTP surface for the panel: `GET /jobs`, `GET /jobs/:id/log`,
  `POST /jobs/:id/kill`.

### Changed

- The `bash` tool no longer exposes `run_in_background` (disabled on purpose);
  background work is unified on the plugin's own `bg_*` tools.
- `background.{enabled,maxLogBytes,maxJobs}` config added.

### Fixed

- `Config` failed to construct because `background` was a volatile object with
  volatile fields (schemastery rejects that), which made the whole plugin fail
  to load and every route return 404.
- The jobs tab never registered because the optional `betterSidebar` service was
  looked up with a racing `ctx.get`; it now uses `ctx.inject`.
- The "Go to" button opened the subagent Tasks page; it now opens the owning
  conversation via the workspace face's `openSession`.

## [0.2.2] — 2026-11-06

- De-duplicate detected shells to one row per installation (not per file).
- WSL distribution probing and Git Bash detection.
- PowerShell selection runs commands through the official `pwsh` tool.

## [0.2.0]

- Settings → Shell selector; hide the shipped `pwsh` tool while active.
- Shell detection: registry, Scoop, standard paths, PATH, WSL.

## [0.1.0]

- Initial release: run the `bash` tool through a locally selected shell.
