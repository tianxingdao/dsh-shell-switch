# dsh-shell-switch

[![DSH](https://img.shields.io/badge/DSH-0.2.1--rc.2%2B-blue)](https://github.com/deepseek-ai/deepseek-harness) [![npm](https://img.shields.io/npm/v/dsh-shell-switch?color=cb3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-shell-switch) [![downloads](https://img.shields.io/npm/dm/dsh-shell-switch?color=2ea44f&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-shell-switch) [![platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey)](README.md#环境要求) [![license](https://img.shields.io/github/license/tianxingdao/dsh-shell-switch?color=green)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/tianxingdao/dsh-shell-switch?logo=github)](https://github.com/tianxingdao/dsh-shell-switch)

[English](README.en.md) | 简体中文

> 给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）换上自选的 Shell（Niubash、Git Bash、MSYS2、Cygwin、WSL、PowerShell 等）；可通过插件在线安装/升级/回滚的 [Niubash](https://github.com/unixwin/niubash)，Niubash 在 Windows 下自动安装，Linux 下默认不安装；提供**持久后台任务**：工具调用结束后仍继续运行，重启 DSH 后仍可查看，可在 DSH 官方会话面板或可选侧栏 `dsh-better-sidebar` 中管理。

## 截图

**设置 → Shell 选择器**：一个下拉框列出本机的 shell，按「内置 bash / 手动添加 / Bash 系列 / PowerShell 系列 / 其它 Shell / 已检测到但不可选」分组，并显示版本和路径。

![Shell 选择器](docs/screenshots/shell-picker.png)

**内置 Niubash**：Windows 开箱即用，支持在线检查更新、升级、回退上一版和移除。

![内置 bash 卡片](docs/screenshots/embedded-update.png)

**官方会话面板里的后台任务**：分组默认展开，点任务直接打开全屏日志；装了 `dsh-better-sidebar` 时还有「详情」按钮跳到侧栏。

![官方会话面板里的后台任务](docs/screenshots/official-panel-detail-right.png)

**后台任务侧栏（可选，需要 `dsh-better-sidebar`）**：按本会话 / 全部会话查看任务，看终端风格的流式日志，一键停止。

![后台任务侧栏](docs/screenshots/bg-jobs-panel.png)

## 功能

- **自选 Shell**：在设置里选本机已有的 bash 或 PowerShell，下一条命令立即使用新选择。
- **对话输入框切换**：输入框工具行有一个紧凑的 Shell 选择器，只切换当前会话使用的 Shell，不影响其他会话或全局默认。
- **内置 Niubash**：Windows 默认启用（系统本身不带 bash）；支持在线安装、升级和回退。
- **持久后台任务**：用 `bg_start` 启动，工具调用结束、DSH 重启后进程仍在运行；支持增量读日志、结束整棵进程树。
- **官方会话面板集成**：后台任务会出现在 DSH 会话面板的「后台任务」分组里，和 `job_output` / `job_kill`、完成通知、停止按钮使用同一个任务。
- **可选的侧栏面板**：安装 `dsh-better-sidebar` 后，可以在侧栏里按会话查看后台任务、看流式日志和停止任务；不安装也不影响其他功能。
- **可选的侧边终端跟随**：安装 `dsh-better-sidebar` 后，新建侧边终端默认使用当前选择的 shell，已有终端不受影响。
- **按需故障排查技能**：宿主提供技能（Skill）功能时，会自动带一个内置技能 `troubleshoot-shell-switch`。平时只在技能目录里显示名称和一行说明；遇到 Shell 选错、启动失败、内置 Niubash 或后台任务问题时，模型或用户再加载完整排查步骤。

## 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10/11；Linux、macOS 同样支持（自动检测 bash、zsh、ksh、POSIX sh、PowerShell；fish、cmd.exe、Nushell 按各自语法支持） |
| DSH | `>=0.2.1-rc.2` |
| Node | `>=20`（DSH 自带，无需单独安装） |
| 本机 shell | Windows：至少有一个 bash 兼容的 shell（内置 Niubash、Git Bash、MSYS2、Cygwin、WSL 等），或 pwsh / Windows PowerShell；Linux、macOS：PATH 或常见 bin 目录里有 bash、zsh、ksh、POSIX sh（dash、ash、BusyBox sh）之一即可，pwsh 也可用。fish、cmd.exe、Nushell 可选，按各自语法执行 |

## 安装

```bash
dsh plugin add dsh-shell-switch
```

也可以在 DSH 会话里让助手执行：

```text
plugin_manager install_bundle  target = dsh-shell-switch
```

安装后，新会话的工具列表里会出现 `bash`（或 `pwsh`），**设置 → Shell** 里会出现 Shell 选择器。如果设置页没有出现，先刷新页面；仍然没有就重启 DSH。

## 使用

### 选一个 Shell

打开 **设置 → Shell → Shell 选择器**，选一个 shell 并保存，下一条命令就会使用它。

- 下拉列表按类型分组：**内置 bash**、**手动添加**、**Bash 系列**（Windows 上是 Niubash、Git Bash、MSYS2、Cygwin、WSL bash；Linux / macOS 上是 bash、zsh、ksh、dash、ash、sh）、**PowerShell 系列**（`pwsh.exe`、Microsoft Store 别名、Windows PowerShell 5.1；Linux / macOS 上的 `pwsh`）、**其它 Shell**（fish、cmd.exe、Nushell：可以选中，命令按该 shell 自己的语法执行，模型会收到对应的方言提示）和**已检测到但不可选**（Niubash 的 `winuxsh.exe`、没有 bash 的 WSL 发行版）。
- Linux、macOS 上按 PATH 和常见 bin 目录（`/bin`、`/usr/bin`、`/usr/local/bin`、`/opt/homebrew/bin` 等）自动发现 shell，按真实路径去重（`/bin/sh` 指向 dash 时只列出一条 dash）；`auto` 优先用 `$SHELL` 指定的登录 shell，其次 bash、zsh、ksh、POSIX sh。选中 POSIX sh（dash、ash、BusyBox sh）时命令仍以 `-c` 执行，但只能跑 POSIX 语法，bash 专有写法（数组、`[[ ]]`、`source`、`set -o pipefail` 等）会报错；选择器旁会显示这条提示。fish 和 Nushell 会出现在「其它 Shell」组里：可以选中，命令按各自语法执行（fish 默认用 `--no-config`，不加载 `~/.config/fish/config.fish`，需要时可在高级里打开 `loadProfile`），插件仍是 bash 工具，模型依靠方言提示按 fish / Nushell 语法写命令，偶尔写错时按报错改写即可。Windows 上的 `cmd.exe` 同样在「其它 Shell」组里，按 cmd 语法执行。
- 自动检测找不到某个 shell 时，点「手动添加」填入路径；校验通过后它会出现在下拉框里。路径不存在、是文件夹、含有未展开的变量（如 `%USERPROFILE%`、`$HOME`、`~`）或不是 shell 时会直接说明原因并列出检查过的位置；后来失效的手动项会留在列表里标出原因，可直接移除。
- 点「高级」可以为当前下拉框里的 shell 单独设置显示名、是否隐藏、附加参数、环境变量和 PATH 前缀，各 shell 互不影响。
- 选中的 shell 不是普通 bash 时，插件会给模型的系统提示补一段方言说明：zsh（未匹配的通配符会报错、数组从 1 开始、不读 `~/.zshrc` 等）、ksh、POSIX sh（只能写 POSIX 语法，`[[ ]]`、数组、`source`、`set -o pipefail` 等都不行）和 Windows PowerShell 5.1（不能用 PowerShell 7 的 `&&`、`??`、三元运算等）。说明按会话当前选择的 shell 每轮更新；选普通 bash 或 PowerShell 7 时不加任何内容。
- 选择 PowerShell 系列后，模型可用的工具会从 `bash` 换成官方 `pwsh`；此时命令需要是 PowerShell 语法。选回 bash 系列会换回来。切换时插件会直接更换已挂载的工具，不需要新开会话；PowerShell 的前台命令同样有实时输出，超时也会转后台。
- 设置页里的 Shell 选择是所有会话的全局默认，保存到 `shell-switch.json`。对话输入框工具行的选择器只改当前会话：选一个 Shell 只影响这个会话，选「跟随全局」就恢复跟随全局。会话覆盖只记在内存里，关闭会话或重载 Host 后自动回到全局默认；后台任务、Shell 环境变量和侧栏终端跟随也会按当前会话的选择解析。不想要这个选择器时可以从工具行菜单里隐藏，之后在设置里重新打开。
- 安装了 `dsh-better-sidebar` 时，设置里还会出现「新建侧边终端跟随这里的 Shell 选择」开关（默认开启）；它只影响之后新建的终端，已有终端保持原样。

### 内置 Niubash

Windows 上 DSH 默认没有 bash，插件自带一份 [Niubash](https://github.com/unixwin/niubash)（基于 bash 5.3）：

- Windows 默认启用，首次使用时自动下载**最新版本**并安装到 `%DSH_HOME%\embedded-niubash\`（查不到最新版本或该版本没有当前平台的安装包时，回退到内置基线版 `1.5.8`）；还没保存过任何选择时，默认使用它。
- 在设置页的「内置 Niubash」卡片里可以安装、检查更新、升级、回退到上一版或移除。
- 下载源默认是 **自动**：首次下载前会同时测速 GitHub 官方和国内加速（gh-proxy.com），选快的那个并记住为默认下载源，之后安装、更新检查、升级和校验都直接走它；如果选中的源下载失败或校验不通过，会自动换另一个源重试。也可以在设置里手动固定 **GitHub 官方** 或 **国内加速**。国内加速通过第三方代理访问 GitHub；插件配置里填写了 `embedded.baseUrl` / `embedded.releasesApi` 时以配置为准。
- 升级会校验下载内容并做安装自检，失败时旧版本继续可用；不会把已安装的新版本降级。
- 启动时可以自动检查更新，但只做提示，不会自动下载或切换版本。
- Linux / macOS 默认不启用（系统 shell 会被自动发现）；如果机器上只有 sh 且想要完整 bash，可以在配置里设置 `embedded.enabled: true`，安装包同样提供 Linux / macOS 版本。

> 内置的 `niu.exe` 目前没有代码签名，个别环境首次运行可能看到 SmartScreen 提示。

### 后台任务

用 `bg_start` 启动的任务是由 shell 启动的持久化后台进程，适合开发服务器、监听器、守护进程这类不能跟着工具调用结束的进程。

| 工具 | 作用 |
|---|---|
| `bg_start` | 用当前选择的 shell 启动一个后台进程，立即返回 `jobId` |
| `bg_output` | 增量读取任务日志；`follow: true` 时最多等待 `timeout_ms` |
| `bg_list` | 列出任务；`this_conversation: true` 时只看当前会话 |
| `bg_kill` | 结束任务及其整棵进程树 |

- **后台常驻**：进程以 detached 方式启动，输出写到 `%DSH_HOME%\shell-switch-jobs\<id>.log`。工具调用结束、DSH 重启后进程仍在运行；重启后仍然存活的任务会标成 `orphan`，仍可停止。选 PowerShell 时后台入口也统一为 `bg_start` / `bg_output` / `bg_list` / `bg_kill`，官方 `pwsh` 自带的 `run_in_background` 已关闭，避免出现两套任务列表。
- **自动清理**：所有会话合计只保留最近 50 个已结束任务；单个任务日志上限 8 MB，任务总数上限 50 个。停止时仍然没有任何日志的任务会被丢弃，不会出现在列表里。
- **启动前预检**：工作目录不存在、不是文件夹、路径含有未展开的变量或 `~` 时，前台 `bash` 和 `bg_start` 会在启动前给出明确原因（`bg_start` 的相对路径按会话工作区解析）。Windows 上 Niubash 命令经 Base64 传递后还会变长，接近约 32K 字符的命令行上限时会提前提示把长命令写成脚本文件再执行；Windows PowerShell 5.1 和后台方式启动的 PowerShell 命令也会检查同样的上限。
- **超时转后台**：前台命令运行超过 `timeoutMs`（默认 120 秒）时不会被直接杀掉，而是转成一个后台任务继续运行，结果最后一行是 `[still running after <毫秒>ms; moved to background job <id>]`（与 DSH 0.4 官方格式一致，界面显示“超时接管”而不显示退出码）；之后用 `bg_output` 读输出，或用 `bg_kill` 停止。不想这样可以在配置里关闭 `promoteOnTimeout`。被接管的进程由 DSH 托管，DSH 重启时会结束；要跨重启请直接用 `bg_start`。
- **沙箱与一次性授权**：受限模式（`read-only` / `workspace-write`）下 `bg_start` 默认拒绝——detached 进程无法被文件沙箱包裹。确需持久后台进程时，模型可带 `sandbox_permissions: "danger-full-access"` 和 `justification` 重试同一调用，由 DSH 弹出审批；用户同意后才以当前用户权限启动，不受会话沙箱限制，并在 `bg_start` 结果、`bg_list` 和侧栏任务行标记「经授权免沙箱」；拒绝或宿主无审批通道时不启动。每次 `bg_start` 单独授权，不落盘。前台 `bash` 默认遵守会话沙箱策略；如果 Windows 文件夹权限导致沙箱准备失败，错误信息会说明具体原因，并在宿主支持审批时提示模型原样重试同一条命令、带上 `sandbox_permissions: "danger-full-access"` 和 `justification`，由 DSH 弹窗确认后只放行这一次。Git Bash / MSYS2 / Cygwin 和 WSL 无法在 Windows 受限沙箱里启动；受限会话首次用它们时，DSH 会直接弹一次会话授权，同意后当场执行，不用模型再重试。同意后本会话内该 Shell 后续命令都不再询问、也不再套 Windows 沙箱，结果标记「本会话未套沙箱」；授权只记在内存里，关闭会话或重载 Host 后失效。拒绝则不执行。WSL 的提示会写明它可通过 `/mnt` 访问 Windows 文件。Niubash 和 PowerShell 不受影响，正常命令仍在沙箱里跑、无需审批。超时提升的进程仍遵守会话沙箱策略。

#### 官方会话面板

在支持官方后台任务的 DSH 里，`bg_start` 启动的任务会自动登记：同一个任务既能在会话面板里看到，也能用官方的 `job_output` / `job_kill`、完成通知和停止按钮操作。

- 会话面板里的「后台任务」分组默认展开；点任务行会打开**全屏日志**（支持跟随、搜索、复制、下载），而不是展开行内小日志。
- 每个会话默认只保留最近 20 个已结束任务，可在 Shell 设置里修改（0 表示不保留）。没有日志的任务和很快结束的一次性命令不会被记录；其他来源的官方后台任务不会被计数或移除。
- 正常退出显示完成勾，非零退出显示失败。
- 安装了 `dsh-better-sidebar` 时，「后台任务」标题右侧有「详情」按钮，可以直接打开侧栏对应标签；同时会话面板会收起。

#### 可选：侧栏面板

安装 [`dsh-better-sidebar`](https://github.com/omdsh-dev/DSH-better-sidebar) 后，插件会向它注册一个「后台任务」标签页：

- 可以按**本会话 / 全部会话**查看，按状态（全部 / 运行中 / 失败）筛选；任务行显示名称和实际执行命令，点开后是终端风格的流式日志（行号、颜色、跟随、搜索、复制、下载、全屏），运行中的任务可以一键停止。
- 设置里的「后台任务侧栏默认查看」决定标签打开时的初始筛选，可选「全部 / 运行中 / 失败」，默认「全部」。
- 没有安装 `dsh-better-sidebar` 时不会注册这个标签，其他功能照常使用。

## 配置

在 profile 的插件配置里调整 `shell-switch` 条目：

```yaml
- id: shell-switch
  name: dsh-shell-switch
  config:
    shell: auto
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `shell` | `auto` | 预设 shell：`niubash`、`git-bash`、`msys2`、`cygwin`、`bash`、`wsl` 等；`auto` 自动选一个可用的 bash |
| `shellPath` | 空 | 显式指定 shell 路径，优先于 `shell` |
| `timeoutMs` | `120000` | 前台命令超时（毫秒） |
| `maxTimeoutMs` | `600000` | 单次调用的 `timeoutMs` 上限 |
| `maxOutputBytes` | `64000` | 单次命令在内存中保留的输出上限，超出部分转存到 spill 文件 |
| `maxSpillBytes` | `67108864` | spill 文件大小上限 |
| `graceMs` | `3000` | 结束进程时，从请求终止到强制结束的宽限时间 |
| `promoteOnTimeout` | `true` | 前台命令超时后转成后台任务继续运行 |
| `loadProfile` | `false` | 选择 PowerShell 时是否加载用户的 `$PROFILE` |
| `background.enabled` | `true` | 是否启用持久后台任务 |
| `background.maxLogBytes` | `8388608` | 单个后台任务日志上限，超出后从头部丢弃 |
| `background.maxJobs` | `50` | 保留的后台任务条数上限 |
| `background.autoCleanup` | `true` | 自动清理所有会话的已结束任务 |
| `background.autoCleanupKeep` | `50` | 自动清理时保留的已结束任务数量 |
| `embedded.enabled` | Windows `true`，其他平台 `false` | 是否提供内置 Niubash |
| `embedded.autoInstall` | `true` | 首次启动且未安装时自动下载最新版内置 bash（查询失败时用基线版） |
| `embedded.baseUrl` | Niubash 官方 Release 下载地址 | 自定义下载地址；填写后优先于设置页的下载源 |
| `embedded.releasesApi` | Niubash 官方 Release API | 自定义更新检查地址；填写后优先于设置页的下载源 |
| `embedded.checkOnStartup` | `true` | 启动时检查一次更新（只提示，不下载） |

选择优先级：设置页保存的选择 → `shellPath` → `shell` → 自动检测。设置页保存的内容位于 `%DSH_HOME%\shell-switch.json`。

## 注意事项

- **WSL**：每个发行版单独列为一项，使用发行版内部的 `bash`；插件会把工作目录和命令行中的绝对 Windows 路径转换成 `/mnt/<盘符>/...`，但不会探测运行时由环境变量产生的路径。没有 bash 的发行版（例如 `docker-desktop`）不能选择。
- **只支持 bash 和 PowerShell**：`cmd.exe`只会显示，不能选。
- **一个会话同一时间只有一个 shell 工具**：选 bash 系列时隐藏 `pwsh`，选 PowerShell 系列时隐藏 `bash`；切换时插件会直接更换已挂载的 shell 工具，下一次模型请求即生效。停用插件会恢复官方工具，保存的设置不会丢失。
- **侧边终端**：只在新建时跟随当前选择；已经有终端运行的话不会被切换，终端下拉里手动指定的 shell 仍然优先。
- **WSL 与路径**：Linux 侧的权限、行尾和路径大小写遵循 Linux 语义。

## 常见问题

| 现象 | 处理 |
|---|---|
| 设置里没有 Shell | 刷新页面；仍然没有就重启 DSH |
| 工具列表里没有 `bash` | 确认 `shell-switch` 已启用且没有报错；查看 `%TEMP%\dsh-shell-switch-debug.log` |
| 提示找不到 DSH | 设置环境变量 `DSH_INSTALL` 指向 DSH 安装目录后重启 |
| 提示没有可用的 bash | 在设置里选一个 shell，或安装 Niubash / Git Bash / MSYS2 后点「重新扫描」 |
| 某个 WSL 发行版显示「无 bash」 | 该发行版里没有 bash，换一个发行版或改用 Niubash / Git Bash |
| 刚装好的 shell 没出现 | 点「重新扫描」；Scoop 安装的 Git 需要能找到 `$SCOOP` 或默认 scoop 目录 |
| 选了 PowerShell 后 `bash` 不见了 | 这是正常行为：此时使用官方 `pwsh`，`bash` 会被隐藏；选回 bash 系列即可 |
| `pwsh` 还在工具列表里 | 切换还没完成或宿主过滤失败时，等下一次模型请求；仍不对就看状态详情和 Host 日志 |
| 改了插件配置但没反应 | Host 侧改动需要重启（重新加载 bundle）；只改客户端 `client.js` 时刷新页面即可 |
| 提示 Niubash 命令过长 | 把命令写入一个临时 `.sh` 脚本，再用 `bash` 执行该脚本 |
| 提示工作目录不可用 | 确认路径存在且是文件夹；去掉 `%VAR%` / `$VAR` / `~` 等未展开写法；WSL 的工作目录要填本机 Windows 路径 |
| 提示 Git Bash / MSYS2 的 `couldn't create signal pipe, Win32 error 5` | 这是 MSYS2/Cygwin 运行时无法在 Windows 受限沙箱中启动，不是文件夹权限或命令错误。受限会话首次使用会弹一次会话授权；同意后本会话内不再套沙箱，拒绝则改用 Niubash / PowerShell 或切到完全权限 |
| 提示 WSL 无法启动 / `Wsl/E_ACCESSDENIED` | Windows 受限模式下 WSL 无法在受限沙箱中启动，输出可能带一串空格或乱码。首次使用会弹一次会话授权；提示里会写明 `/mnt` 可访问 Windows 文件，同意后本会话不再询问 |
| 想让模型系统排查本插件的问题 | 让助手加载内置技能 `troubleshoot-shell-switch` |

### Windows：命令报 `Win32 5` / `SetNamedSecurityInfoW`

这通常是当前账户对会话工作区目录没有修改 ACL 的权限，不是 shell 的问题。给该目录你的账户加上完全控制即可：

```cmd
takeown /F "你的工作区目录" /R /D Y
icacls "你的工作区目录" /grant "%USERNAME%":(OI)(CI)F /T
```

也可以让 Agent 使用 DSH 内置技能 `diagnose-windows-sandbox-acl` 诊断并修复。临时把会话切到「完全权限 / `danger-full-access`」也可以绕过，但会失去沙箱隔离。

如果不想改目录权限，也不想把整个会话切到完全权限，可以在报错后让模型带理由重试同一条命令：错误里会提示 `sandbox_permissions: "danger-full-access"`，DSH 会弹窗让你确认，同意后只放行这一次；拒绝则命令不执行。

如果用的是 Git Bash / MSYS2 / Cygwin，并在受限模式下看到 `couldn't create signal pipe, Win32 error 5`（退出码 `0xC0000142`），这不是文件夹权限问题，而是 MSYS2/Cygwin 运行时无法在受限令牌下启动。受限会话**首次**使用该 Shell 时，插件会直接弹一次会话授权；同意后本会话内该 Shell 不再询问、也不再套 Windows 沙箱，结果标记「本会话未套沙箱」；拒绝则命令不执行。内置 Niubash 不受影响。

WSL 在受限模式下也可能报 `Wsl/E_ACCESSDENIED`，输出通常是带空格的英文或乱码。这不是命令写错，而是 Windows 受限沙箱无法启动 WSL；同时 WSL 里的进程不受 Windows 文件沙箱约束，还能通过 `/mnt/<盘符>` 访问和修改 Windows 文件。受限会话首次使用 WSL 时同样直接弹一次会话授权，弹窗里会写明 `/mnt` 这个风险；同意后本会话不再询问，拒绝则命令不执行。

## 卸载

停用 `shell-switch` 条目或移除插件后：

- `bash` 工具消失，DSH 恢复官方工具集（Windows 上恢复 `pwsh`）；
- `%DSH_HOME%\shell-switch.json` 会保留，重新启用插件后仍然有效；不需要时可以手动删除。

## 开发

- `npm run check`：语法检查、打包完整性检查和测试；
- 调试日志：`%TEMP%\dsh-shell-switch-debug.log`。

## 相关项目

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：本插件运行的宿主，为它提供 Shell 选择和持久后台任务。
- [Niubash](https://github.com/unixwin/niubash)：插件内置的 bash 发行版，让 Windows 开箱即用。
- [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)：可选侧栏；安装后可以使用后台任务侧栏和侧边终端跟随。

## 贡献者

感谢所有为本项目做出贡献的人。

[![Contributors](https://contrib.rocks/image?repo=tianxingdao/dsh-shell-switch)](https://github.com/tianxingdao/dsh-shell-switch/graphs/contributors)

## Star 曲线

[![Star History Chart](https://api.star-history.com/svg?repos=tianxingdao/dsh-shell-switch&type=Date)](https://star-history.com/#tianxingdao/dsh-shell-switch&Date)

## 收录声明

本项目授权 [DSH Plugin](https://github.com/dshplugin/dsh-plugin-hub)、[awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 和 [dsh-plugin-index](https://github.com/polang233/dsh-plugin-index) 收录本仓库并展示其插件信息。

## License

MIT
