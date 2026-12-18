# dsh-shell-switch

[English](README.en.md) | 简体中文

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）加一个 **`bash` 工具**和一个 **设置 → Shell 选择器** 页面：bash 命令直接在本机真实存在的 shell（Niubash / Git Bash / MSYS2 / Cygwin / WSL / PATH 里的 `bash.exe`）里执行，插件默认启用自带的Windows开箱即用、可在线更新升级的 [Niubash](https://github.com/unixwin/niubash) bash,另外可通过扩展better-sidebar支持常驻进程、流式看日志，默认终端改为所选bash。

```
之前：模型想跑 ls → 必须写成 Get-ChildItem（pwsh 工具），或依赖其他插件自带的 MSYS bash（沙箱里经常起不来）
之后：模型跑 ls → 直接在 Niubash bash 5.3 里执行，输出、退出码、spill 与官方 bash 工具一致；常驻后台进程走插件自带的 bg_* 工具
```

## 截图

**设置 → Shell 选择器**：一个下拉框列出本机所有 shell，分「内置 bash（插件自带）/ 可用于 bash / PowerShell系列 / 已检测到但不可选」四组，每项带版本号。

![Shell 选择器](docs/screenshots/shell-picker.png)

**内置 bash（插件自带）**：插件可自带一份 Niubash bash，Windows 开箱即用；支持**在线检查更新、一键升级到新版、回退旧版**（详见下文「内置 Niubash」）。

![内置 bash 卡片（当前版本 / 更新 → 新版本 / 回退 → 旧版本）](docs/screenshots/embedded-update.png)

**后台任务侧栏（依赖 `dsh-better-sidebar`）**：本会话 / 全部会话视图，运行中 / 已结束分组；点开任务看**终端风格流式日志**（行号、ANSI 颜色、跟随最新、搜索、复制、下载、全屏），一键停止。

![后台任务面板](docs/screenshots/bg-jobs-panel.png)

---

## 目录

- [为什么需要它](#为什么需要它)
- [功能](#功能)
- [环境要求](#环境要求)
- [安装](#安装)
- [使用](#使用)
  - [后台任务（持久后台会话）](#后台任务持久后台会话)
- [工作原理](#工作原理)
- [配置](#配置)
- [HTTP 接口](#http-接口)
- [Shell 检测与兼容性](#shell-检测与兼容性)
- [沙箱与权限](#沙箱与权限)
- [已知限制](#已知限制)
- [卸载与恢复-pwsh](#卸载与恢复-pwsh)
- [故障排查](#故障排查)
- [开发](#开发)
- [License](#license)

---

## 为什么需要它

Windows 上的 DSH 默认有两条 shell 路径：

1. **官方 `pwsh` 工具** —— 模型必须把命令写成 PowerShell 语法；对习惯 bash 的模型/提示词来说，这是持续的翻译成本。
2. **其他插件方式自带的 MSYS bash** —— 在 DSH 的 Windows 受限令牌沙箱里，cygwin 初始化会失败（`NtSetInformationToken` / `CreateFileMapping ... Win32 error 5`），这类 bash 往往直接不可用。

同时，Windows 上装了 Niubash、Git Bash、MSYS2 的用户，这些 bash 明明能正常跑（实测 Niubash 的 `bash.exe` 在 DSH 受限令牌下工作正常），但 DSH 并没有「选择本机 shell」的能力。

本插件补上这一层：**检测本机所有 shell → 在设置页选一个 → 官方 `bash` 工具就用它执行**。

## 功能

- **`bash` 工具**：复用官方 `@deepseek-ai/dsh-tool-bash` 与 `@deepseek-ai/dsh-bash-sandbox`，只把执行文件换成你选的 shell。因此超时、输出 spill、沙箱升级、`[exit code: N]` 标记等行为与官方一致。
- **超时转后台**：跑到 `timeoutMs` 的前台命令不会被杀，而是交给后台管理器继续跑（工具返回 `jobId`，可用 `bg_output` / `bg_kill` 接管）。
- **持久后台会话**：自带 `bg_start` / `bg_output` / `bg_list` / `bg_kill` 四个工具，启动**真正 detach 的常驻进程**（工具调用结束、harness 重启后仍在跑），可增量读日志、按整棵进程树停止。宿主提供官方 `ctx.jobs`（`dsh-jobs-local`）时，同一任务还会自动登记进去：`bg_start` 返回官方任务 id，会话面板、`job_output` / `job_kill`、完成通知和停止按钮都看得到它；没有官方 registry 也能独立工作。装了 `dsh-better-sidebar` 时还会注册一个「后台任务」侧栏页（本会话 / 全部、树形分组、流式日志、一键停止）。
- **设置 → Shell 选择器**：下拉框列出本机所有 shell（含版本、路径），支持保存、恢复默认、重新扫描；也可手动输入 shell 路径，校验后加入独立分组。保存后**下一条命令即生效**，无需重启。
- **侧边终端联动**：终端下拉使用同一份检测到的 shell 列表，包括各个 WSL 发行版。安装了 `dsh-better-sidebar` 时，设置页会显示「跟随这里的 Shell 选择」勾选框（默认开启）；新建终端默认使用当前选择，终端下拉里手动指定的 shell 仍优先。已有终端保持运行，不受影响。
- **内置 Niubash（自带 bash）**：插件可内置一份 [Niubash](https://github.com/unixwin/niubash)（MIT，Rust 重写的原生 bash 5.3）。**Windows 默认开启、开箱即用**（系统本身没有 bash）；**Linux/macOS 默认不启用**（系统已有 bash，作为可选项）。首次按当前平台从官方 release 下载解压到 `%DSH_HOME%/embedded-niubash`，命令经官方 `--ec`（编码命令）通道执行，天然免引号穿透。详见下文。
- **Windows 下隐藏 `pwsh`**：官方 `pwsh` 工具无法卸载，但只要本插件启用，就对每个 Agent 加作用域级屏蔽，`bash` 成为唯一 shell 工具；停用插件即恢复。
- **不破坏现有能力**：不改宿主的 `ctx.shell` 执行器，`pwsh` 执行器行原样保留；其他预设工具（文件、搜索、子代理等）不受影响。
- **尊重沙箱**：`bash` 命令始终按当前会话的 `ctx.sandboxPolicy` 执行，插件不提供任何绕过（**例外**：`bg_start` 起的脱离后台进程不受沙箱约束，见下文）。

## 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10/11（主要目标；非 Windows 会退化为不过滤 `pwsh`，检测逻辑也面向 Windows） |
| DSH | `>=0.2.1-rc.2 <0.3.0`（见 `package.json` 的 `engines.dsh`；开发与验证于 `0.2.1-rc.5`） |
| Node | `>=20`（DSH 自带，无需单独安装） |
| 本机 shell | 至少一个 bash 兼容 shell：Niubash、Git Bash、MSYS2、Cygwin，或 PATH 上的 `bash.exe` |

### 兼容性声明

manifest 同时写入两处声明，市场与安装前检查都会读取：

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

- `engines.dsh` 说明支持的 DSH 版本线（`0.2.1` 系列），超出范围时市场会直接标记为不兼容；
- peer 只声明、不安装：这些包由宿主 DSH 提供，插件运行时通过宿主安装目录解析（见[工作原理](#工作原理)），所以全部标为 `optional`，避免被复制进 profile 造成两份实例；
- 升级到 DSH `0.3.x` 时需要同步放宽这两个范围后再发布新版本。

## 安装

### 方式一：从 npm 安装（推荐）

```bash
dsh plugin add dsh-shell-switch
```

或在 DSH 的 Agent 会话里：

```text
plugin_manager install_bundle  target = dsh-shell-switch
```

预构建包不需要构建授权，安装后为 `node_modules/dsh-shell-switch`。

### 方式二：从本地目录安装（开发 / 自用）

```text
plugin_manager install_bundle  target = <本仓库的绝对路径>
```

例如在 DSH 的 Agent 会话里：

```text
install_bundle: /path/to/dsh-shell-switch
```

安装后 profile 的 `dsh.profile.bundles` 会增加 `dsh-shell-switch`，`node_modules/dsh-shell-switch` 指向该目录（link），行 id 为 `shell-switch`。

### 方式三：从 GitHub 克隆后安装

```bash
git clone https://github.com/tianxingdao/dsh-shell-switch.git
```

然后把克隆出来的目录作为 `target`，按方式二安装。

### 安装后确认

- 新会话的工具列表里出现 `bash`；
- **更多 → 设置 → Shell** 出现「Shell 选择器」；
- （Windows）`pwsh` 不再出现在工具列表。

> 客户端页面在 Harness 启动时注册。安装后若设置页未出现，先刷新页面；仍未出现则重启一次 DSH。

## 使用

### `bash` 工具

```text
bash: {
  command:  "git status --short && npm test",
  workdir:  "<项目目录>",   // 可选，默认会话工作目录
  timeoutMs: 120000          // 可选，受配置上限约束
}
```

- 每次调用都是全新 shell，`cd` / 变量 / 函数不跨调用保留；
- 结果末尾是机器可读标记：`[exit code: N]`、`[killed by signal]` 或 `[timeout after N ms]`；
- 输出超限会截断并提示，完整流在 spill 文件里；
- 与官方 bash 工具一样支持 `run_in_background`（配合 `job_output` / `job_kill`）。

### 对话输入框里的终端切换

输入框工具行（`conversation.input.left`，`完全权限` 左边）有一个紧凑的终端选择器：`>_ 内置 Niubash ▾`，显示**当前命令实际在哪个 shell 里跑**。点开后最上面一行写着「Shell 选择」——不写这一行，用户只看到一个 shell 名字，猜不到这是干什么的；下面是可选 shell 列表，选中即刻生效，下一条命令就用它，不需要重启，也不用进设置。

- 每行前面打 ✓ 的是**已保存的选择**；没有保存过时 ✓ 落在「跟随全局」上，右侧列始终显示版本号（信息不重复）；
- 「跟随全局」= 清掉这里的覆盖，跟随插件自身的配置与自动检测；它与设置页的「恢复默认」是同一件事，只是说法更贴合上下文；
- 最后一行「不再显示」把这个选择器从对话输入框里收起来，之后只在**设置 → Shell** 的「在对话框中显示 Shell 选择器」里能重新打开（默认开启）——否则关掉就再也找不回来；
- 与设置页共用同一份选择：一边改了另一边刷新即可看到，不会各说各话；
- 弹层用和权限、模型菜单一致的白底卡片样式，不额外上色。

### 设置 → Shell 选择器

只有一页，没有标签页，排版沿用 DSH 原生设置页的形状：一行灰色小标题分组，每组是一张圆角卡片，卡内每行左边是名称（可带一行浅色说明）、右边是控件，行与行之间一条分隔线。分组依次是**常规**（选 shell、保存、高级、手动添加、重新扫描）、**行为**（终端跟随、Shell 选择器、官方面板保留数量、后台任务侧栏默认查看）、**状态详情**、**内置 Niubash**、**插件信息**（保存位置）。装/换自带 bash 本来就是选 shell 的一部分；说明性文字不铺在行下：`Shell 选择` 与 `官方面板保留已结束任务` 标题后的 `!` 图标悬停/聚焦时显示气泡（沙箱与 pwsh 说明、保留规则）。

`保存`右边的 `高级` 按钮展开了**当前下拉框里那个 shell** 的配置（显示名、隐藏、附加参数、环境变量、PATH 前缀），左边标题会写出是哪个 shell；换下拉框就换成另一个 shell 的配置，各 shell 互不影响——所以它不能单独做一个标签，那样看不出在改谁。

- 下拉框分组为：**内置 bash**、**手动添加**、**可用于 bash**（Git Bash、Niubash、MSYS2、Cygwin、WSL bash）、**PowerShell系列**（`pwsh.exe`、Microsoft Store 别名、Windows PowerShell 5.1）、**已检测到但不可选**（`cmd.exe`、Niubash 的 `winuxsh.exe`、没有 bash 的 WSL 发行版）；
- **手动路径**：自动检测遗漏时点「常规 → 手动添加」，输入框才会出现；插件校验文件存在且为 bash 方言或 PowerShell，加入下拉框但不自动切换，仍需选中并保存。手动条目可移除；
- 每一项显示版本与完整路径；
- 「状态详情」整组只在**回退**时出现：保存的 shell 已不存在、实际跑的是另一个，这时三行把差别摊开（已保存的选择 / 当前生效 / 路径）。正常情况（自动模式，或保存的正是当前这个）整组不显示——下拉框已经说明在跑什么，再复述一遍只会让人以为哪里不对；沙箱、回退配置、备注、版本也都不单列：沙箱属于会话策略、回退配置是内部行为、备注与版本已含在 shell 名和下拉项里；
- **保存**：写入 `%DSH_HOME%\shell-switch.json`，下一条命令生效；
- **恢复默认**：清除选择，回落到插件配置的 `shell` / `shellPath` / 自动检测；
- **重新扫描**：完整重扫注册表并刷新版本（装了新 shell 后点一下；这一次会等待扫描完成，其余时刻都走缓存）。

安装 `dsh-better-sidebar` 后，**行为**分组会出现「**新建侧边终端跟随这里的 Shell 选择(dsh-better-sidebar)**」开关，默认打开（只有标题，不附说明文字）。终端下拉列出同一份检测结果（含独立的 WSL 发行版）；跟随只影响新建终端，在终端下拉里手动选择仍优先。未安装 better-sidebar 时勾选框隐藏，其余功能不受影响；之后再安装会自动接入。「**后台任务侧栏默认查看**」下拉框（全部 / 运行中 / 失败，默认全部）也只在安装后出现；它决定标签打开时的初始筛选，标签内手动切换只影响当前视图。

### 每个 shell 的高级配置

点「常规」分组里 `保存` 右侧的 `高级` 按钮展开，作用于**下拉框当前显示的那一个** shell（标题会带上该 shell 的名字，避免改错对象），按 `路径#发行版` 单独保存，互不影响；前台命令、后台任务、超时接管一视同仁。它不单独占一个标签：每个 shell 的参数、环境变量、PATH 前缀都不一样，脱离选择器单独放反而看不出改的是谁。

| 项目 | 作用 | 例子 |
|---|---|---|
| 显示名 | 改掉选择器里显示的名字（留空则用检测到的） | `JDK 17 bash` |
| 在选择器中隐藏 | 条目从列表里收起，但已保存的选择仍然生效 | 藏掉 `cmd.exe` / Windows PowerShell |
| 附加参数 | 插到该方言约定的位置（见下） | `--noprofile`、`--norc`、`-l` |
| 环境变量 | `KEY=VALUE`，一行一个，合并进该 shell 的进程环境 | `MSYS=winsymlinks:nativestrict`、`JAVA_HOME=...` |
| PATH 前缀 | 一行一个目录，追加到 `PATH` 最前面（大小写不敏感） | `C:\tools\bin` |

附加参数的落点按方言区分：内置 Niubash 在 `--ec` 之前，普通 bash 在 `-c` 之前，WSL 在发行版内的 `bash` 之后（并同时用 `env` 生效环境变量），PowerShell 在 `-NoLogo` 之前。设错了不会让 shell 起不来：所有值都会裁剪（参数 16 条、环境变量 32 条、PATH 12 条），非法 `KEY` 直接丢弃。

高级配置存在 `%DSH_HOME%\shell-switch.json` 的 `shellConfigs` 字段里；「清除」即删除该条目。

### 内置 Niubash（自带 bash，跨平台）

插件可以**自带一份 bash**，让机器上没装任何 bash 也能开箱即用：

- **Windows：默认开启**——系统本身没有 bash，内置的 Niubash 就是"开箱即用"的首选项。首次按 `process.platform`/`arch` 从官方 release 下载对应包（win-x64 / win-arm64），解压到 `%DSH_HOME%/embedded-niubash/v<版本>/`；选择器顶部多一个「内置」分组，选中即可用。
- **首次默认内置、之后自由切换**：全新安装（尚未保存过任何选择）且内置已下载完成时，`auto` 会自动选用内置 Niubash，开箱即用；一旦你在选择器里手动选了别的 shell 并保存，之后就一直用你的选择（插件不会覆盖）。内置尚未下载完之前，`auto` 会先用系统里现成的 bash。
- **Linux / macOS：默认不启用**——系统已有 bash，内置只是可选项（默认隐藏，可在配置 `embedded.enabled: true` 打开）。
- **命令通道**：内置 Niubash 走官方 `--ec <base64>`（`-EncodedCommand` 的 bash 版），命令原样传递、天然免引号穿透；退出码、UTF-8 输出与普通 bash 一致。
- **解压固定用系统的 bsdtar**：优先绝对路径调用 `%SystemRoot%\System32\tar.exe`；没有时改为「相对路径 + 工作目录」调用 PATH 里的 `tar`，参数里不出现盘符冒号。这样即使 PATH 里排前面的是 Git Bash / MSYS2 / Cygwin 的 GNU tar（它会把 `C:\…` 当成 `主机:路径` 而去连 rsh，报 `tar (child): Cannot connect to C: resolve failed`），安装与升级也不会失败。
- **装完自检**：解压后先校验包是否完整（`niu.exe` + `winuxcmd\bin\bash.exe`/`sh.exe`），再在宿主进程里跑一次 `niu -c ':'` 完成首次运行要铺的 `winuxcmd` 目录与状态文件；两项都通过才把 `current` 指针切过去。这样"包是坏的"会在安装时报错，而不是等到第一条命令才冒出 `os error 5`。
- **安装/移除**：设置页「Shell 选择器」的**内置 Niubash** 标签里有「内置 Niubash」区块——未安装时显示「下载内置 bash」，已安装时显示「移除内置 bash」。`embedded.autoInstall` 为真时首启也会在后台自动下载。
- **在线检查更新 / 一键升级 / 回退**（见上图卡片）：
  - **检查更新**：点「检查更新」查询 [GitHub Releases API](https://api.github.com/repos/unixwin/niubash/releases/latest) 拿最新 tag，与本地已装版本做**语义化版本比较**（`1.10.0 > 1.9.0`，不是字符串比较），显示「已是最新」；有新版本时直接以按钮给出（「更新 → v X.Y.Z」），正文不再重复版本号。
  - **一键升级**：有新版本时出现「更新」按钮，下载新版本到独立目录 → **解压后自检**（完整性 + 预热跑一次）→ 校验通过才把 `current` 指针切到新版（原子切换，失败则旧版继续可用）。
  - **回退**：只保留**最近一个**旧版本，回退按钮上直接写出目标版本（「回退 → v X.Y.Z」）。回退是显式的指针改写，**不受降级保护限制**。
  - **不降级**：`updateEmbedded` 带**降级防护**——目标版本低于当前已装版本时**拒绝**（除非显式 `allowDowngrade`）。因此即使将来某个插件版本的兜底 `EMBEDDED_VERSION` 低于用户已升级到的版本，也**绝不会把用户降级**；解析优先级是 `current` 指针 → 已装最新版 → 兜底常量。
  - **启动自动检查（只提示不下载）**：`embedded.checkOnStartup` 为真时，启动后非阻塞查一次，有新版本只在卡片标注，**绝不自动下载或切换**。
  - **网络失败容错**：检查更新是只读、软失败（返回 `unknown` 不抛错不阻塞）；下载采用**流式写盘 + 断点续传重试**（最多 5 次，失败从已下字节用 HTTP Range 续传），在受限网络（频繁 `ECONNRESET`）下仍能完成。
- **版本与许可**：兜底版本由插件固定的 `EMBEDDED_VERSION` 决定（仅用于"从未安装"时的首次下载）；已安装后以 `current` 指针/磁盘版本为准，可在线升级到任意更新版本。Niubash 为 **MIT** 许可，可随插件再分发。体积约：压缩包 Windows ~11 MB（解压 ~16 MB）、Linux ~8 MB。
- **平台映射**：`win32`(x64/arm64)、`linux`(x64/arm64)、`darwin`(arm64/x64)；不支持的平台不出现该项。`embedded.baseUrl` 可指向镜像，`embedded.releasesApi` 可换 API 源。

> 说明：内置的 `niu.exe` 官方尚未做代码签名，个别环境首次运行可能触发 SmartScreen 提示；从插件目录直接 spawn 一般无碍。

### 选择 PowerShell（Windows）

下拉框第二组「PowerShell系列」里可以选择 PowerShell。此时**由官方 `pwsh` 工具执行命令**（不是换掉 `bash` 的执行器）：

- 选中 PowerShell 后，插件在 Agent 上挂载官方 `@deepseek-ai/dsh-tool-pwsh`，并隐藏 `bash`；选中 bash 系列时反过来，挂载 `bash` 并隐藏 `pwsh`。模型始终只看到一个 shell 工具；
- 命令走官方 `pwsh` 工具，因此参数、沙箱事实、提示词说明都是 PowerShell 原生的，不会有「工具叫 bash 却要写 PowerShell」的错位；
- **命令必须是 PowerShell 语法**。`echo hi` 可用（别名），但 `pwd` 是 `Get-Location` 的表对象、`ls` 是 `Get-ChildItem`；
- 支持 PowerShell 7（`pwsh.exe`，含 Microsoft Store 应用别名）与 Windows PowerShell 5.1；未装 7 时 5.1 也能选，但缺 `&&` 等新特性；
- 想保留自己的 `$PROFILE`：把插件配置 `loadProfile` 设为 `true`（默认 `false`，以免个人配置影响工具输出）。该设置作用于插件自带的执行器；官方 `pwsh` 工具按它自己的约定加载配置。

切换用法：

```text
设置 → Shell → PowerShell系列 → 选一个 → 保存
```

切换是即时的：保存后插件会重新给现有 Agent 安装工具筛选，下一条模型请求就能看到新的工具。

### 工具可见性（Windows）

同一时刻只保留一个 shell 工具：

| 当前选择 | 挂载并可见 | 隐藏 |
|---|---|---|
| Git Bash / Niubash / MSYS2 / Cygwin / WSL bash | `bash` | `pwsh` |
| PowerShell系列 | `pwsh`（官方） | `bash` |

- 现存与新建 Agent 都生效，下一条模型请求即可看到新工具列表；
- `pwsh` 的隐藏是 Agent 作用域上的一条 deny 过滤，随插件卸载/停用释放；
- 未选择时（`auto`）按可用项自动选一个 bash 系列，因此默认隐藏 `pwsh`。

### 后台任务（持久后台会话）

插件自带一套**持久后台会话**，让「用完即走」的工具调用也能跑常驻进程（开发服务器、监听器、守护进程）。它自己起真正 detach 的进程，**不要求**宿主安装官方 job registry；宿主提供 `ctx.jobs` 时，还会把每个任务登记过去，让官方会话面板、`job_*` 工具和完成通知看到同一任务：

| 工具 | 作用 |
|---|---|
| `bg_start` | 用当前选中的 shell（bash / WSL / PowerShell 语法各自适配）启动一个**分离进程**，立即返回 `jobId` |
| `bg_output` | 按 offset 增量读取该任务的日志；`follow:true` 时最多等待 `timeout_ms`，不无限阻塞 |
| `bg_list` | 列出任务（默认全部，`this_conversation:true` 仅本会话） |
| `bg_kill` | 结束任务及其**整棵进程树**（Windows `taskkill /T /F`，POSIX 信号进程组） |

关键点：

- **真正的后台常驻**：进程以 `detached` 方式启动并 `unref()`，输出重定向到 `%DSH_HOME%\shell-switch-jobs\<id>.log`。工具调用结束、甚至 harness 重启后，它仍在运行；重启后仍活着的任务标为 `orphan`，仍可 `bg_kill` 清理。
- **任务名称语言**：`bg_start` 的 `label` 会按用户当前对话的语言来起名（中文对话里是中文，如「预览服务器 8097」），不再固定用英文；没传 `label` 时仍回退成命令原文。
- **官方 job registry 联动**：有 `ctx.jobs` 时，`bg_start` 用官方 id（`bash-…` / `pwsh-…`）启动，并登记输出源、可变输出环和终止钩子。同一个 id 既能用于 `job_output` / `job_kill`，也能用于 `bg_output` / `bg_kill`；会话面板、官方停止按钮和模型完成通知会自动接入，侧栏仍保留跨会话历史视图。宿主重启后仍活着的任务会在原会话重新打开时自动重新登记（旧 `bg-*` id 通过别名继续有效）。会话/owner 销毁时只结清官方登记，**不杀后台进程**；每个 owner 的官方并发上限（默认 10）会把 `bg_start` 变成可读错误，而不是静默失败或留下未登记的进程。官方面板每个会话默认只保留最近 20 条已结束任务（Shell 设置页可改，0 表示不保留）；无日志和快速结束的一次性命令不保留，其他来源的官方后台任务不计数也不移除；正常退出显示完成勾，非零退出仍显示失败。官方面板的后台任务分组默认展开；点击本插件登记的任务行会打开与侧栏一致的全屏日志（支持搜索、跟随、复制、下载，Esc 或 ✕ 关闭），而不是只展开行内小日志；这些行右侧多余的展开箭头已隐藏。装了 `dsh-better-sidebar` 时，分组标题行右侧还有 **详情** 按钮（拖动手柄左侧），直接打开侧栏的「后台任务」标签并定位到当前会话列表（已打开的标签会切回「本会话」），同时收起会话面板。
- **不受沙箱约束**：`bg_start` 启动的是脱离进程，**不受**会话文件沙箱限制（后台常驻与只读沙箱语义冲突）。它已脱离受管的 `ctx.subprocess`，以其用户权限运行——工具描述里也明确标注了这一点。
- **`run_in_background` 已关闭**：`bash` 工具不再暴露 `run_in_background` 参数，后台工作统一走 `bg_*`，并在这条路径上接入官方 job registry，避免同一任务出现两条后台路径。
- **超时转后台（promotion）**：前台命令跑到 `timeoutMs`（默认 2 分钟）时不再被杀掉，而是把这个**还活着的进程交给本插件自己的后台管理器**，工具立刻返回
  `[still running after 120000ms; moved to background job <id>]`，之后用 `bg_output <id>` 继续读、`bg_kill <id>` 收掉；连接了官方 registry 时，它也会出现在会话面板里（标「超时接管」）。
  典型场景：`npm install` / `docker build` / `mvn package` 只差几十秒，以前到点被 SIGTERM→SIGKILL，现在继续跑完。
  两点要知道：① 被接管的进程属于 DSH 受管的 `ctx.subprocess`，**宿主重启时会随之结束**（想要跨重启存活，用 `bg_start` 起）；② 关掉 `background.enabled` 或设 `promoteOnTimeout: false` 就回到「到点即杀」的旧行为。
- **日志轮转**：每个任务日志上限 `maxLogBytes`（默认 8 MB），超出从头部丢弃；保留任务数上限 `maxJobs`（默认 50），先淘汰最旧的已结束任务。
- **自动清理默认开启**：对**所有会话合计**只保留最新 **50 个已结束任务**，更早的记录和日志自动删除；运行中或停止中的任务不会被清理。开关和保留数量会持久化，重启后仍有效。
- **停止后无日志不记录**：任务**停止时**如果日志仍然是空的（一个字节都没有），它会被直接丢弃：不写入任务索引、不在侧栏或 `bg_list` 出现，空日志文件也会被删除；升级时旧的无日志记录同样会被清掉。运行中的任务即使暂时没有输出仍会显示；有输出的任务停止后保留。

#### 侧栏面板（依赖 `dsh-better-sidebar`）

若安装了 [`dsh-better-sidebar`](https://github.com/omdsh-dev/DSH-better-sidebar)，插件会向它注册一个「后台任务」页（`ctx.betterSidebar.registerTab`）：

- **本会话 / 全部会话**两个视图：本会话视图只列本会话任务（其它会话另有提示可一键切到全部），全部视图按会话分组、本会话置顶、可折叠；
- 每组/每行显示**可读的会话标签**（工作目录名 + 短 id），并提供「**前往会话**」按钮直接跳到该任务所属的会话；
- 任务行以任务名为主标题，下一行直接显示**实际执行的命令**（过长时单行省略，悬停可看全文）；不再显示对用户无意义的内部任务 id，保留 pid、状态和耗时；
- 点开某任务展开**流式日志**（1.5s 增量），日志区是**终端风格**（深色背景、行号、ANSI 颜色/语法着色、错误行高亮），支持**跟随最新**、**搜索高亮**、**复制**、**下载**、**全屏**；运行中可一键**停止**；
- 未安装 `dsh-better-sidebar` 时该页静默不注册，其余功能不受影响。

> 提示：`bg_*` 工具与侧栏页都来自 Host 侧，**改动本插件后需重启 DSH（重新加载该 bundle）生效**；客户端 `client.js` 由 `/plugins/<id>/client.js` 按需从磁盘读取，改后刷新页面即可。

## 工作原理

```text
Agent 创建
  └─ agent.ctx.isolate('shell')                 每个 Agent 一个独立 shell 作用域
       ├─ ShellSwitchExecutor                   继承官方 SandboxBashExecutor
       │    ├─ confine(cmd) → ctx.sandbox.confine(argvFor(...), policy)
       │    ├─ argvFor()    → 普通 bash: [shell, '-c', cmd]
       │    │                  WSL 启动器: [shell, '-l', '-c', 'cd /mnt/c/... && <已翻译 cmd>']
       │    └─ execute()   → 自带受限/全权限两条路径（与官方执行器同构）
       └─ @deepseek-ai/dsh-tool-bash            官方工具，注册进该 Agent 的 tools 层
```

几个关键点：

1. **为什么每个 Agent 一份**：Web 端每个会话挂的是 agent preset，工具注册在 Agent 自己的作用域里；全局注册对 Session 不可见。所以插件监听 `agent/created`，并为已存在的 Agent 补挂。
2. **为什么不动 `ctx.shell`**：`ctx.shell` 是单例服务，替换它会连带破坏 `pwsh` 工具。这里改为在隔离作用域里提供自己的 `shell`，只有挂载的官方 bash 工具能看到它。
3. **为什么能加载官方包**：profile 里的插件无法直接 `import '@deepseek-ai/dsh-*'`。插件以宿主进程入口（`process.argv[1]`）为锚点 `createRequire`，再 `import()` 官方包的真实路径；解析失败时可用 `DSH_INSTALL` 指定安装根目录。
4. **为什么切换不用重启**：选择存在 `%DSH_HOME%\shell-switch.json`（按 mtime 缓存），执行器每次 `resolve()` 重新解析，所以保存后下一条命令就换 shell。

### 目录结构

```text
.
├─ index.js              Host 半：shell 检测、执行器、按 Agent 挂载、pwsh 屏蔽、设置/任务 API
├─ background.js         持久后台会话管理器（detached 进程、日志落盘、索引、orphan 扫描）
├─ background-jobs.js    官方 ctx.jobs 桥接（统一 id、输出源、owner 生命周期与重启重登记）
├─ background-tools.js   bg_start / bg_output / bg_list / bg_kill 工具定义
├─ embedded.js           内置 Niubash：下载/解压/多版本、检查更新、升级、回退、断点续传
├─ terminal.js           可选终端控制器集成：检测列表进入终端下拉 + 跟随当前选择
├─ client.js             Client 半：设置 → Shell 选择器 + better-sidebar「后台任务」页
├─ cordis.patch.yml      bundle 补丁，只插入一行 shell-switch
├─ locale/               插件清单里的标题与描述（zh / en）
├─ icon.svg              插件图标
├─ docs/screenshots/     README 用的界面截图
├─ package.json          bundle 清单（dsh.bundle.patch + dsh.client）
├─ README.md             中文说明
└─ README.en.md          英文说明
```

## 配置

profile patch 中的 `shell-switch` 行：

`timeoutMs`、`maxTimeoutMs`、`maxOutputBytes`、`maxSpillBytes`、`graceMs` 属于本插件自己的
shell 执行预算，和「插件 → 终端」页里面向官方终端执行器的「命令超时」「单流输出上限」
是两套独立配置，互不影响。

```yaml
- id: shell-switch
  name: dsh-shell-switch
  config:
    shell: auto
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `shell` | `auto` | 预设 shell id：`niubash`、`git-bash`、`msys2`、`cygwin`、`bash`、`wsl` 等；`auto` 取第一个 bash 兼容项 |
| `shellPath` | 空 | 显式可执行文件路径，优先于 `shell` |
| `timeoutMs` | `120000` | 前台命令默认超时 |
| `maxTimeoutMs` | `600000` | 单次 `timeoutMs` 上限 |
| `maxOutputBytes` | `64000` | 单流输出内存上限，超出转存 spill 文件 |
| `maxSpillBytes` | `67108864` | spill 文件上限 |
| `graceMs` | `3000` | 终止到强杀的宽限期 |
| `promoteOnTimeout` | `true` | 前台命令超时时转成一个后台任务继续跑（`bg_output` / `bg_kill` 接管），而不是杀掉 |
| `loadProfile` | `false` | 选择 PowerShell 时是否加载用户的 `$PROFILE` |
| `background.enabled` | `true` | 是否启用持久后台会话（`bg_*` 工具与侧栏页） |
| `background.maxLogBytes` | `8388608` | 单个后台任务日志上限（超出从头丢弃） |
| `background.maxJobs` | `50` | 保留的后台任务条数（先淘汰最旧的已结束任务） |
| `background.autoCleanup` | `true` | 全局自动清理已结束任务（所有会话合计只保留最近 `autoCleanupKeep` 个） |
| `background.autoCleanupKeep` | `50` | 自动清理开启时，所有会话合计保留的已结束任务数；运行中任务不受影响 |
| `embedded.enabled` | Windows `true` / 其他 `false` | 是否在选择器提供「内置 Niubash」 |
| `embedded.autoInstall` | `true` | 缺失时首启是否后台自动下载内置 bash |
| `embedded.baseUrl` | `https://github.com/unixwin/niubash/releases/download` | 内置 bash 的下载源（可指向镜像） |
| `embedded.releasesApi` | `https://api.github.com/repos/unixwin/niubash/releases` | 检查更新用的 GitHub Releases API 源（可指向镜像） |
| `embedded.checkOnStartup` | `true` | 启动后是否非阻塞检查一次更新（只提示，不下载） |

选择优先级：设置页保存的路径 → `shellPath` → `shell` → 自动检测。

`%DSH_HOME%\shell-switch.json`（设置页保存的值）：

```json
{
  "shell": {
    "path": "<bash.exe 的绝对路径>",
    "at": "2026-01-01T00:00:00.000Z"
  },
  "followTerminal": true,
  "autoCleanup": true,
  "autoCleanupKeep": 50,
  "shellConfigs": {
    "<shell 路径>#<发行版>": {
      "label": "JDK 17 bash",
      "hidden": false,
      "args": ["--noprofile"],
      "env": { "JAVA_HOME": "C:\\jdk17" },
      "pathPrepend": ["C:\\tools\\bin"]
    }
  }
}
```

`%DSH_HOME%\shell-switch-scan.json` 是检测缓存（注册表卸载项、WSL 发行版、各 shell 版本），
只用来让设置页秒开：每次探测都要起进程（`reg query /s` 约 3 s、停着的 WSL 发行版首次
`bash -c` 实测 4.7 s），缓存 10 分钟后在后台重扫。删掉它只是让下一次打开多等一次探测，
不影响任何选择。

## HTTP 接口

Host 内部接口，仅同源页面可访问（供设置页使用；通过局域网 IP 或反向代理打开 GUI 同样可用）：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/dsh-shell-switch/state` | 检测列表、当前选择、生效项、沙箱模式、pwsh 状态 |
| `POST` | `/api/dsh-shell-switch/select` | `{ "path": "…" }` 选择；`{ "action": "reset" }` 恢复默认 |
| `POST` | `/api/dsh-shell-switch/custom/add` | `{ "path": "…" }` 校验并添加手动路径到选择器，不自动选中 |
| `POST` | `/api/dsh-shell-switch/custom/remove` | `{ "path": "…" }` 移除手动添加的选择器条目 |
| `POST` | `/api/dsh-shell-switch/shell/config` | `{ "path": "…", "distro": "…", "config": { "label", "hidden", "args", "env", "pathPrepend" } }` 保存某个 shell 的高级配置；`config` 为空即清除 |
| `POST` | `/api/dsh-shell-switch/terminal/follow` | `{ "follow": true }` 开关终端跟随；重启后仍有效 |
| `POST` | `/api/dsh-shell-switch/ui` | `{ "composerPicker": false }` 收起/显示对话输入框里的 Shell 选择器（默认显示） |
| `GET` | `/api/dsh-shell-switch/jobs?session=<id>` | 本会话 + 其它会话分组的后台任务 |
| `GET` | `/api/dsh-shell-switch/jobs?all=1` | 全部后台任务（扁平列表） |
| `GET` | `/api/dsh-shell-switch/jobs/<id>/log?offset=N&limit=M` | 从字节 offset 增量读取某任务日志 |
| `POST` | `/api/dsh-shell-switch/jobs/<id>/kill` | `{ "reason": "…" }` 结束任务及其进程树（需 JSON 内容类型） |
| `POST` | `/api/dsh-shell-switch/jobs/auto-cleanup` | `{ "enabled": true, "keep": 50 }` 设置并持久化全局已结束任务清理策略 |
| `GET` | `/api/dsh-shell-switch/embedded` | 内置 bash 状态（是否启用/支持/已安装、版本、平台、已装版本列表） |
| `POST` | `/api/dsh-shell-switch/embedded/install` | 下载并安装内置 bash |
| `POST` | `/api/dsh-shell-switch/embedded/remove` | 移除内置 bash |
| `POST` | `/api/dsh-shell-switch/embedded/check` | 检查更新（查 GitHub Releases，返回 `up-to-date` / `update-available` / `unknown`） |
| `POST` | `/api/dsh-shell-switch/embedded/update` | 升级到指定/最新版本（校验可执行后原子切换，带降级防护） |
| `POST` | `/api/dsh-shell-switch/embedded/rollback` | 回退到已装的上一版本 |

`/state` 示例（截断）：

```json
{
  "ok": true,
  "shells": [
    { "path": "<bash.exe 的绝对路径>", "label": "Niubash bash",
      "version": "5.3.0", "compatible": true, "source": "registry" }
  ],
  "selected": null,
  "effective": { "label": "Niubash bash", "version": "5.3.0" },
  "sandbox": { "mode": "workspace-write", "workspaceRoot": "<会话工作目录>" },
  "pwsh": { "hidden": true, "restrictedAgents": 1, "errorCode": null },
  "pending": { "scan": false, "versions": false }
}
```

`pending` 说明这次回复缺了什么、后台还在补：`scan` 表示注册表/WSL 扫描仍在跑（约 3 s），
`versions` 表示还有 shell 没探到版本。设置页据此自行再读一次，所以接口本身永远不等探测
——冷启动首次约 45 ms，热态几毫秒。

## Shell 检测与兼容性

检测顺序（按真实路径去重）：

1. 注册表 `...\CurrentVersion\Uninstall`：`DisplayName` 含 `Niubash` / `Winuxsh` 的 `InstallLocation` → `winuxcmd\usr\bin\bash.exe` 等；`DisplayName` 为 `Git version x.y.z`（Git for Windows 的注册名）的 `InstallLocation` → `bin\bash.exe`、`usr\bin\bash.exe`、`git-bash.exe`；
2. Git for Windows 常见位置（`Program Files`、`Program Files (x86)`、`LocalAppData\Programs`）；
3. **Scoop / 便携安装**：`$SCOOP\apps\git\<版本>\bin\bash.exe`（Scoop 的 git 既不在标准路径、也常常没有卸载项，因此按目录直接探测；`$SCOOP` 未设置时还会试 `~/scoop`、`%SystemDrive%\scoop`、`%SystemDrive%\software\scoop`）；
4. `%SystemDrive%\msys64`、`msys32`、`cygwin64`、`cygwin`；
5. `PATH` 里的 `bash.exe`、`pwsh.exe`、`nu.exe`；
6. **WSL 发行版**：执行 `wsl -l -v` 为每个发行版生成一项（`WSL · Ubuntu` 等），并探测该发行版里是否真的存在 `bash`；`docker-desktop` 这类工具 VM 自动跳过；
7. PowerShell 7 / 7-preview（含 Microsoft Store 的 `pwsh.exe` 别名）与 Windows PowerShell 5.1 单独成组、可选中；
8. 其余方言只列出并禁用：Niubash 的 `winuxsh.exe`、`cmd.exe`，以及探测出没有 bash 的 WSL 发行版。

兼容性说明：

- **Niubash** 的 `bash.exe` 在 DSH 受限令牌沙箱内实测可用（bash 5.3.0）；
- **WSL bash**（`%SystemRoot%\System32\bash.exe`）是 bash 方言，但它是 WSL 启动器：bash 跑在发行版里，`C:\` 在那里不存在。选中它时插件会做两件事——把工作目录和命令中出现的绝对 Windows 路径翻译成 `/mnt/<盘符>/...`，并用 `-l` 登录 shell 启动。因此命令能正常执行，但：
  - 只能用命令行里写死的路径，插件不翻译 `workdir` 之外的运行时值（如环境变量里的路径）；
  - 文件权限、行尾、路径大小写遵循 Linux 语义；
  - 每个发行版独立成项（走 `wsl -d <名称> -e bash`），列表里会标注是否运行中；
  - 插件会探测发行版里有没有 `bash`：没有的（例如只有 `docker-desktop`）标注「无 bash」并禁止选择，而不是等到执行时才报 `execvpe(/bin/bash) ... No such file or directory`；
  - 装了新发行版后点「重新扫描」即可出现（重扫会清空 WSL 与注册表缓存）。
- 选中非 bash 方言会被接口拒绝（该工具只接受 bash 语法）。

## 沙箱与权限

- 命令按**当前会话**的权限预设执行：`read-only` / `workspace-write` / `danger-full-access`；
- 受限模式通过 `ctx.sandbox.confine(argv, policy)`（Windows 上为 ACL 受限令牌链）包装后才启动进程；
- 文件被拒绝时会在 stderr 出现拒绝信息，并带上沙箱模式说明；
- 插件本身不改变权限、不提供绕过，也不缓存特权结果。

**`bg_start` 的例外**：`bg_start` 启动的是**脱离进程**（detached + `unref()`），它不属于受管的 `ctx.subprocess`，因此**不受**会话沙箱约束，以当前用户权限运行。这是有意为之——后台常驻进程（开发服务器、守护进程）与只读沙箱的语义本就冲突；工具描述中也明确标注了这一点。`bash` 工具的前台命令则始终受沙箱约束。

## 已知限制

- 模型侧 `bash` 工具会立即切换；**侧边终端**只在新建时跟随，已有终端进程保持原 shell，终端下拉里手动选择会覆盖跟随。
- 支持 bash 方言（含 WSL 发行版，要求其内部有 bash）与 PowerShell（7 或 5.1）；`cmd.exe`、`winuxsh.exe` 只能展示，不能选。
- 选择 PowerShell 后，模型侧工具名改为 `pwsh`（隐藏 `bash`），语法为 PowerShell。
- `pwsh` 屏蔽依赖 Agent 作用域的 `tools.restrict`，所以：
  - 对**已存在的会话**在下一条模型请求生效（不是当前正在流式输出的那条）；
  - 插件被停用/卸载后自动恢复。
- 客户端设置页在 DSH 启动时注册；插件热装后需要刷新页面（必要时重启 DSH）。
- 非 Windows 平台不做 `pwsh` 过滤（那些平台本来也不会组合 `pwsh`）。
- 首次打开设置页时版本号可能短暂为空：版本探测和注册表扫描都在后台预热，页面约 1 秒后自动刷新补上；显式点「重新扫描」会同步等扫描完成。
- 注册表扫描（`reg query /s` 三个主键）在真实机器上要数秒，因此结果缓存 10 分钟，且只在首次使用时等一次。

## 卸载与恢复 pwsh

```text
plugin_manager remove_bundle  target = dsh-shell-switch
```

或停用条目 `shell-switch`。停用后：

- `bash` 工具消失（会话恢复官方工具集）；
- Windows 下 `pwsh` 工具恢复；
- `%DSH_HOME%\shell-switch.json` 保留，重新启用后继续生效；不需要时可手动删除。

## 故障排查

| 现象 | 处理 |
|---|---|
| 设置页没有「Shell」 | 插件是启动后安装的：刷新页面；仍没有则重启 DSH |
| 工具列表里没有 `bash` | 确认行 `shell-switch` 处于启用状态且无报错；查看 `%TEMP%\dsh-shell-switch-debug.log` |
| 报错找不到 DSH 安装 | 设置环境变量 `DSH_INSTALL` 指向 DSH 安装根目录后重启 |
| 报错「没有可用的 bash shell」 | 在设置页选择，或安装 Niubash/Git Bash/MSYS2 后点「重新扫描」 |
| 选中项显示「不是 bash 方言」 | 换一个「可用于 bash」分组里的 shell |
| 某个 WSL 发行版标注「无 bash」且不能选 | 该发行版里没有 bash（例如 `docker-desktop`）；`wsl -d <名称> -e bash -c 'exit 0'` 会失败。换一个带 bash 的发行版，或改用 Niubash / Git Bash |
| 刚装的 Git Bash / WSL 发行版没出现 | 点「重新扫描」；Scoop 的 git 需要 `$SCOOP` 或默认 scoop 目录，WSL 需要 `wsl -l -v` 能列出它 |
| 命令报文件拒绝 | 属于会话沙箱策略，不是插件；按 DSH 的权限提示处理；若报 `SetNamedSecurityInfoW ... Win32 5`，见下方「工作区权限」 |
| pwsh 还在 | 该会话是在屏蔽前创建的：新开一个会话，或等下一次模型请求重算工具目录 |

### Windows：工作区权限导致命令不执行（`Win32 5`）

现象：

```text
sandbox-local: windows-acl workspace grant failed: Win32Error:
SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\_workspace\...).
The command did not run
```

**这不是 shell 或本插件的问题**：执行命令前，DSH 要先给你的**会话工作区目录**添加沙箱权限（写 ACL + 降完整性标签），而当前账户对该目录没有「更改权限」（`WRITE_DAC`），`Win32 5` 就是「拒绝访问」，所以命令根本没跑。换任何 shell（内置 Niubash / scoop niubash / Git Bash / WSL）都会一样。

插件会在这种报错**后面自动追加排查与修复命令**，通常直接照着做即可。要点：

- 需要**你自己的账户**在该目录上有一条显式 `(F)`（完全控制），或你是该目录的**所有者**（所有者天生带隐式 `WRITE_DAC`）；
- 只有 `BUILTIN\Authenticated Users:(M)` 不够 —— `Modify` 不含「更改权限」；`BUILTIN\Administrators:(F)` 在未提权的 UAC 令牌里是 deny-only，也不生效。

自查（普通终端）：

```cmd
icacls "D:\_workspace\你的目录"
powershell -c "(Get-Acl 'D:\_workspace\你的目录').Owner"
```

修复（管理员终端执行一次；`%USERNAME%` 换成你的账户名）：

```cmd
takeown /F "D:\_workspace\你的目录" /R /D Y
icacls "D:\_workspace\你的目录" /grant "%USERNAME%":(OI)(CI)F /T
```

也可以让 Agent 加载 DSH 内置技能 **`diagnose-windows-sandbox-acl`**：它用一条命令诊断并修复（会请求一次审批，不提权）。

修好后再跑一次命令。成功之后该目录会**多出三条 DSH 自己的授权记录**（`Everyone:(CI)(DENY)(DC)`、`S-1-4-...:(OI)(CI)(W,D,DC)`、`Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`）——这是正常现象，且后续调用走幂等检查，不再需要 `WRITE_DAC`。

> 临时绕过：把本会话访问模式切到 **完全权限 / `danger-full-access`**。该模式不做 ACL 授权，命令直接用你的用户权限执行，代价是没有沙箱隔离。

另有一种 `Win32 5` 出在 `%TEMP%\dsh-acl-locks` 的锁文件上（DSH 授权前先建锁）：那是 `TEMP` 目录不可写，或被杀毒/安全软件拦截，检查 `echo %TEMP%` 与 `icacls "%TEMP%"`，或把 `TEMP`/`TMP` 指回你自己的用户临时目录。

日志：`%TEMP%\dsh-shell-switch-debug.log`（只在挂载、工具激活、屏蔽时写入）。

## 测试

`npm test` 跑两个文件，`npm run check` 会把它们一起跑完再校验打包完整性。

**`test/matrix.test.mjs` ——「Shell × 沙箱 × 执行方式」矩阵**

| | 前台 `bash` | 后台 `bg_start` | 超时接管 |
|---|---|---|---|
| 内置 Niubash | `[exe, --ec, base64]`，命令逐字节还原 | 同左（可靠写继承 fd，无需自重定向） | 与前台同 argv，进程交给后台管理器 |
| Git Bash / MSYS2 / Cygwin | `[exe, -c, cmd]` | 同左 + 自重定向 + `usr/bin`、`mingw64/bin` 进 PATH | 同前台 |
| WSL 发行版 | `wsl [-d X] bash -lc`，命令与工作目录翻译成 `/mnt/<盘>/...` | 同左 | 同前台 |
| pwsh / Windows PowerShell | `-Command` + base64 走 stdin | base64 折进 `-Command`（无 stdin） | 同前台 |

沙箱模式（`read-only` / `workspace-write` / `danger-full-access`）不改变上面任何一格的 argv：模式只决定是否在命令外面套一层受限运行器，矩阵里显式断言了「三种模式下 argv 完全一致」，避免某一种模式跑出不同的 shell 语义。

矩阵同时覆盖：

- **命令载荷保真**：引号、元字符、`$(…)`、非 ASCII 在每种方言的两条执行路径上都逐字节还原；
- **沙箱失败的表述**：`SANDBOX_PREPARATION_FAILED` 被识别、路径被取出、提示里给出 `icacls` 检查、`takeown` 修复与 `danger-full-access` 退路，且同一条错误不会重复追加；临时锁文件失败走另一套 `TEMP` 提示；
- **高级配置的落点**：每种方言的参数插入位置、环境变量与 PATH 前缀的合并（`Path`/`PATH` 大小写不敏感）、裁剪与非法值丢弃；
- **真实执行冒烟**：在本机存在的 shell 上用构建出的 argv 真跑一条命令（前台与后台两种形态各一次），本机没有或当前环境禁止起进程时自动跳过并说明原因。

**`test/background.test.mjs`**：后台管理器的接管路径（日志镜像、已读输出不重复、正常/失败落定、`bg_kill`、宿主重启对账）。

Windows ACL 的实际内核强制不在矩阵里——那是 harness 沙箱自己的职责，本插件只负责失败时的识别与修复指引。

## 开发

- 修改后：`plugin_manager set_plugin` 先 `false` 再 `true` 触发热重载（客户端需刷新页面）；
- 语法检查：`npm run check`（语法 + 打包完整性 + `npm test`）；
- 测试：`npm test`；
- 调试端点：`GET /api/dsh-shell-switch/state`（在 DSH 进程所在机器上）。

## License

MIT
