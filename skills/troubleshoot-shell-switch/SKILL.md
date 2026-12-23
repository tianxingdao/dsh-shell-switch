---
name: troubleshoot-shell-switch
description: '排查 dsh-shell-switch 的 Shell 选择、启动预检、手动路径、内置 Niubash 与后台任务问题。Diagnose dsh-shell-switch shell selection, launch preflight, manual shell paths, bundled Niubash and background jobs on DSH. Use when bash or pwsh is missing or uses the wrong shell, a command is refused before start, Niubash install or update fails, bg_start is refused, or background job logs are missing, garbled or unstoppable.'
---

# 排查 dsh-shell-switch

按“先看事实，再定位一层，最后给最小处理”的顺序排查。先分清是**选错/没生效**、**启动前被拦**，还是**后台任务或权限问题**，不要一上来就改配置或重启。

修改设置优先让用户在设置页操作。改插件配置或 Host 代码后需要重载或重启 DSH；只改 `client.js` 才只需要刷新页面。不要直接编辑 `shell-switch.json`、`shell-switch-jobs/index.json` 或 `embedded-niubash/current`，除非用户明确要求。

## 先收集这几项（只读）

1. **实际生效的 Shell**：让用户看 设置 → Shell → 状态详情。那里同时显示“已保存”和“实际生效”；发生回退时还会显示“原因”和检查过的位置。也可以只读查看设置文件：
   - Windows：`%USERPROFILE%\.dsh\shell-switch.json`，设置了 `DSH_HOME` 时是 `%DSH_HOME%\shell-switch.json`；
   - Linux / macOS：`~/.dsh/shell-switch.json` 或 `$DSH_HOME/shell-switch.json`。
   其中 `shell` 是保存的选择，`customPaths` 是手动添加的路径，`shellConfigs` 是按 Shell 保存的高级设置，`embeddedSource` 是内置 Niubash 下载源。
2. **插件配置**：profile 的 `cordis.patch.yml` 中 `shell-switch` 行的配置（`shell`、`shellPath`、`timeoutMs`、`promoteOnTimeout`、`background.*`、`embedded.*` 等）。
3. **调试日志**：系统临时目录下的 `dsh-shell-switch-debug.log`（Windows 通常是 `%TEMP%`，Linux / macOS 是 `$TMPDIR` 或 `/tmp`）。搜这些标签：`attach-threw`、`tool-active`、`tool-failed`、`discover`、`embedded`、`bg-tool`、`job-registry`、`skill-registered`。日志只保留最近一段，先从末尾看。
4. **当前会话权限**：`read-only` / `workspace-write` 下前台命令套沙箱，后台任务默认拒绝；`danger-full-access` 不套沙箱。不要把预期中的沙箱拒绝当成插件故障。

## 选择规则（避免猜错）

- 优先级：设置页保存的选择 → 配置里的 `shellPath` → 配置里的 `shell` 预设 → 自动选择。
- 自动选择优先顺序：内置 Niubash → 本机 bash（Niubash / Git Bash / MSYS2 / Cygwin）→ WSL → PowerShell；同一安装里优先 `usr\bin\bash.exe`，而不是 `bin\bash.exe` 启动器。
- 选 bash 系列时，模型工具列表使用 `bash`，`pwsh` 被隐藏；选 PowerShell 系列时 `bash` 被隐藏，使用官方 `pwsh`。切换在下一次模型请求或新会话才生效，当前这一轮的工具列表不会立刻改变。
- `cmd.exe` 和 Niubash 的 `winuxsh.exe` 只显示、不能选；没有 bash 的 WSL 发行版（例如 `docker-desktop`）不能选。
- 某个 Shell 的“隐藏”只影响设置页下拉框，不代表隐藏模型工具。
- 刚装好的 Shell 没出现：让用户点「重新扫描」。版本探测有十分钟缓存，不要手工删缓存文件。

## 问题一：工具缺失或用的是错误 Shell

- 先看状态详情的“实际生效”和“原因”。保存的选择失效时会自动回退到其他可用 Shell；不要只看保存值或下拉框标签。
- 切了 PowerShell / bash 但工具没换：让用户发起下一轮对话或新开会话；同时确认插件已启用、没有加载错误。
- `bash` 和 `pwsh` 都缺失：查配置行是否加载、日志里的 `attach-threw` / `tool-failed` / `tool-active`。如果日志说找不到 DSH，设置环境变量 `DSH_INSTALL` 指向 DSH 安装目录后重启 Host。
- 设置里完全没有 Shell 选择器：先刷新页面；仍然没有就重启 DSH，并检查插件是否启用。

## 问题二：命令在启动前被拦

这些属于插件主动预检，命令没有真正启动，按报错改输入即可，不要反复重试同一条：

- **工作目录不可用**：目录必须存在、是文件夹、可进入。相对路径按会话工作区解析（前台 `bash` 和 `bg_start` 都是）。路径里的 `%VAR%`、`$VAR`、`~` 不会被展开，要改填真实路径。Windows 上给 WSL 填 `workdir` 时必须填本机 Windows 路径（如 `D:\work\proj`），不能填 `/home/...`。
- **Niubash 命令过长**：Windows 命令行有大约 32K 字符上限，Niubash 的命令还要转成 Base64，长度会增加。接近上限时插件会提前拒绝。把长命令写进一个临时 `.sh` 文件，再用 `bash` 执行这个文件，不要把整段脚本塞进一条命令。PowerShell 5.1 的长命令也可能受命令行长度限制，同样写进 `.ps1` 文件执行。
- **提示 `Win32 5` / `SetNamedSecurityInfoW` / `WRITE_DAC` / `icacls`**：这是 Windows 文件夹权限挡住了 DSH 的沙箱准备，跟选择的 Shell 无关。先加载内置技能 `diagnose-windows-sandbox-acl` 处理；或者按错误信息里的修复步骤给工作区目录授权；临时也可以把整个会话切到完全权限，但会失去隔离。
- 如果错误里还提示可以“只放行这一次”：先向用户说明会弹窗请求当前这一条命令免沙箱，用户愿意时再原样重试同一条命令，带上 `sandbox_permissions: "danger-full-access"` 和一句用户语言的 `justification`。由用户在 DSH 弹窗里确认；拒绝或没有审批通道时命令不会执行。
- 沙箱生效后写入工作区外的文件被拒绝，是预期行为，不是插件问题；不要引导用户绕过。

## 问题三：手动添加的 Shell 路径

- 手动路径必须是真实可执行文件的绝对路径；`%VAR%`、`$VAR`、`~` 不会展开。Windows 上少写 `.exe` 也能识别同名可执行文件。
- 文件夹、普通文件、非 Shell 文件会被拒绝，并列出检查过的位置。Linux / macOS 还会检查执行权限。
- 后来失效的手动项会留在设置页「手动添加」区域，显示原因和「移除」按钮；让用户点移除即可，不要删除整个 `shell-switch.json`。
- 手动添加只是放进列表，不会自动选中；还需要在选择器里选它并保存。

## 问题四：内置 Niubash

- 插件默认打包的内置版本是 1.5.8，设置页会显示实际安装的版本；最低建议版本是 1.5.7。低于 1.5.7 时设置页会显示红色升级建议（1.5.7 修复了空操作数导致当前目录被删的问题），但不会拦截使用。
- 下载源可选 GitHub 官方或 `gh-proxy.com`；如果插件配置了 `embedded.baseUrl` / `embedded.releasesApi`，以配置为准。安装/更新失败先看日志里的 `embedded` 标签；网络问题可让用户在设置页切换下载源后重试。
- 安装和升级会校验 SHA256 并做启动自检；失败时旧版本继续可用。升级只保留上一版用于回退。不要在用户不知情时手工删除版本目录或改 `current` 指针；用设置页的升级、回退、移除。
- 内置 `niu.exe` 没有代码签名，首次运行可能触发 SmartScreen；这是预期情况，不要让用户关闭杀毒软件。
- 内置 Niubash 尚未安装时不能启动；让用户在设置页点安装或「重新扫描」，不要手工指定未安装的占位路径。

## 问题五：后台任务（`bg_start` 等）

- 受限模式和一次性放行规则对所有 Shell 一视同仁：不会出现某个 Shell 需要额外同意、另一个不需要的区别。
- **受限模式下 `bg_start` 被拒**：这是设计行为。后台进程是脱离沙箱的持久进程，`read-only` / `workspace-write` 下必须先由用户逐次同意。向用户解释原因；用户同意后，原样重试同一次调用，并带 `sandbox_permissions: "danger-full-access"` 和用户语言的 `justification`。用户拒绝或宿主没有审批服务时不会启动；同意只对当次有效，不能批量或提前批准。
- 前台 `bash` 超时（默认 120 秒）会转成后台任务继续跑；这类任务随 DSH 关闭而结束，需要跨重启请一开始就用 `bg_start`。不想要超时转后台时，可让用户在配置把 `promoteOnTimeout` 设为 `false` 并重载 Host。
- 任务和日志在 `%DSH_HOME%\shell-switch-jobs\`（默认 `%USERPROFILE%\.dsh\shell-switch-jobs\`）：`index.json` 是任务记录，每个任务是 `<id>.log`，旁边可能有 `.sh` / `.cmd` / `.ps1` / `.pid` 辅助文件。用 `bg_list` 返回的任务 id 和 `logPath`，不要自己猜 id 或手动改 `index.json`。
- 用 `bg_output` 读增量日志，等待用 `follow` 和 `timeout_ms`，不要用循环睡眠轮询；停止用 `bg_kill`（会结束整棵进程树）。任务 id 在接入官方任务面板后可能变成官方 id，但 `bg_list` / `bg_output` 都能用。
- **任务看不到**：停止时完全没有写过日志的任务会被移除，不会出现在列表里（刚返回的 id 短时间内仍能查询）；成功且默认 15 秒内结束的任务算“快速结束”（`quickSuccessSeconds`，0 关闭），侧栏可以隐藏，官方会话面板不保留它们，失败且有输出的任务会保留。一次性命令（构建、测试、echo、git）不要用 `bg_start`，用前台 `bash`。
- 官方会话面板只登记宿主提供官方任务服务时的任务；每个会话默认只保留最近 20 个已结束任务（设置项 `officialRetain`，0 表示不保留）。没有安装 `dsh-better-sidebar` 时没有侧栏任务标签；这是可选项。
- DSH 重启后仍活着的旧任务会显示为已接管（adopted），仍可用 `bg_kill` 停止。自动清理默认只保留最近 50 个已结束任务，日志上限 8 MB；超限会裁掉旧内容。不要通过清空整个任务目录来“修复”，先看日志和清理设置。
- **日志为空或乱码**：Host 会按行尝试 UTF-8 和 GB18030 解码。仍有乱码时，先确认 Host 已重载到当前代码，再让用户提供任务日志和调试日志；不要靠改 `chcp` 解决子进程自己的编码问题。

## PowerShell 与 WSL 的差异

- 选择 PowerShell 系列后，模型用的是官方 `pwsh` 工具。默认不加载用户 profile（`loadProfile: false`），所以 profile 里的别名和函数不可用；需要时让用户在配置设 `loadProfile: true` 并重载 Host，不要擅自整段加载用户的 profile。
- Windows PowerShell 5.1 的命令串在 `-Command` 里传递，特别长会撞命令行长度限制；改用 `.ps1` 脚本执行。
- WSL 每个发行版单独一项，通过 `wsl.exe -d <发行版>` 进入。插件会把命令里的 Windows 绝对路径和 `workdir` 转成 `/mnt/<盘符>/...`，但运行时由环境变量拼出来的路径不会转换。WSL 里如果命令像是落在用户主目录执行，说明转换后的目录进不去（命令里 `cd` 失败会退回 `~`）；让用户确认发行版里该路径可访问。WSL 内部路径不要直接填进 `workdir`。

## 快速对照表

| 现象 | 最可能原因 | 下一步 |
|---|---|---|
| 工具列表没有 `bash` | 选了 PowerShell、插件没启用，或 Host 还没重载 | 看状态详情“实际生效”和日志 `tool-active` / `tool-failed` |
| 改了 Shell 没变化 | 还没发起下一轮请求，或保存项失效已回退 | 新一轮对话；看状态详情“原因” |
| 提示命令过长 | Niubash Base64 后接近 32K 上限 | 写进 `.sh` 或 `.ps1` 脚本再运行 |
| 提示工作目录不可用 | 目录不存在、不是文件夹、含未展开变量，或 WSL 填了内部路径 | 改填真实本机路径 |
| 报 `Win32 5` | 文件夹权限挡住沙箱准备 | 加载 `diagnose-windows-sandbox-acl` |
| `bg_start` 被拒 | 会话在受限模式 | 先解释，用户同意后带理由重试一次 |
| 后台任务不在列表 | 没有输出已被移除、太快且成功被隐藏/不保留，或超过保留数量 | 看 `bg_list`、`index.json`、官方保留设置 |
| 后台日志乱码 | 旧 Host 未重载，或子进程编码特殊 | 重载 Host，收集日志；不要改 `chcp` |

## 边界

- 只做诊断和最小修复；不要主动改文件夹权限、结束不相关进程、删除用户文件、切换整个会话权限，或伪造审批。
- 涉及授权、免沙箱、改权限或重启 Host 时，先向用户说明影响并等用户同意。
- 不要把环境变量值、密钥或完整日志未经筛选发到公开位置；只引用必要片段。
