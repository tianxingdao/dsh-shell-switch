选择 bash 工具实际调用的本机 Shell（内置 Niubash、Git Bash、MSYS2、Cygwin、WSL、PowerShell 等）。切换 Shell 不会改变当前会话的访问权限，受限模式下仍按会话的权限设置执行。

## 能做什么

- **全局与当前会话**：设置里的 Shell 选择是所有会话的默认值；对话框工具行里的 Shell 选择器只改当前会话，选「跟随全局」恢复跟全局。
- **内置 Niubash**：Windows 默认自带，首次安装会自动获取最新版本，并在 GitHub 官方与国内加速之间测速，选最快的并记住；支持检查更新、回退和移除。
- **PowerShell**：选 PowerShell 系列后，模型可用的工具会从 `bash` 换成官方 `pwsh`；前台命令有实时输出，超时自动转后台。
- **方言提示**：选中 zsh、ksh、POSIX sh、fish、cmd.exe、Nushell 或 Windows PowerShell 5.1 时，系统提示里会写明当前方言和写法限制，减少模型写出该 shell 不支持的语法；选普通 bash 或 PowerShell 7 时不添加内容。
- **Linux / macOS**：自动检测 bash、zsh、ksh、dash、ash、sh（含 BusyBox sh）和 `pwsh`，默认优先 `$SHELL`，其次是 bash、zsh、ksh、POSIX sh；fish、cmd.exe、Nushell 归入「其它 Shell」，可选中，命令按各自语法执行，模型会收到对应语法提示。
- **持久后台任务**：用 `bg_start` 启动的进程不会随工具调用结束而退出，可以在官方会话面板或可选的侧栏（dsh-better-sidebar）里看日志、停止任务。
- **会话级授权**：Git Bash / MSYS2 / Cygwin 和 WSL 在 Windows 受限沙箱里无法启动，受限会话首次使用时会弹一次会话授权，同意后本会话内该 Shell 不再询问。

## 怎么用

- 默认 Shell：**设置 → Shell → Shell 选择器**。
- 当前会话：输入框工具行的 Shell 选择器（未显示时可在 设置 → Shell 里打开）。
- 后台任务：让模型调用 `bg_start`，之后用 `bg_output` / `bg_list` / `bg_kill` 查看或停止。
- 更完整的说明、截图和常见问题见 [GitHub 仓库](https://github.com/tianxingdao/dsh-shell-switch)。
