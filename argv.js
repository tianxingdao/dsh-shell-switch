/**
 * dsh-shell-switch — shell argv builders, and the per-shell advanced config
 * they consume.
 *
 * Everything here is pure: no Cordis context, no process spawning, no file
 * system. That is deliberate. The "which argv runs this command in which shell"
 * decision is the part most likely to regress, and the part a stuck user is
 * least able to see, so it is kept importable from a test and covered by
 * `test/argv.test.mjs` across the shell × sandbox × execution-path matrix.
 *
 * @module dsh-shell-switch/argv
 */

import path from 'node:path';

/**
 * Bootstrap that reads UTF-8 source from stdin and runs it in a script block.
 *
 * The source never appears on the command line: a quoting mistake becomes a
 * syntax error instead of executing part of the command, and non-ASCII text
 * survives intact. `-EncodedCommand` is not used because it would need UTF-16.
 */
export const POWERSHELL_STDIN_BOOTSTRAP =
  "$__dsh_source = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([Console]::In.ReadToEnd())); "
  + '& ([ScriptBlock]::Create($__dsh_source))';

/**
 * Prologue that makes PowerShell's output and native-command encoding UTF-8.
 *
 * Without it, output from a non-ASCII path or a native program is decoded as
 * the OEM code page and arrives as mojibake. `UTF8Encoding($false)` keeps a BOM
 * off any stdin a native child would receive.
 */
export const POWERSHELL_UTF8_PREFACE =
  "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
  + "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }";

/** Is this shell a PowerShell dialect rather than bash? */
export function isPowerShell(shell) {
  return shell?.dialect === 'powershell' || shell?.kind === 'powershell';
}

/**
 * Is this the WSL launcher (`%SystemRoot%\System32\wsl.exe`)?
 *
 * That binary does not run bash on Windows: it starts bash inside the default
 * WSL distro, where `C:\` does not exist. Everything Windows passes it must be
 * rewritten first.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @returns {boolean} true when the command has to be translated for WSL.
 */
export function isWslLauncher(shell) {
  if (shell?.id === 'wsl') return true;
  const resolved = String(shell?.path ?? '').replace(/\\/g, '/').toLowerCase();
  return /\/windows\/system32\/bash\.exe$/.test(resolved) || /\/windows\/system32\/wsl\.exe$/.test(resolved);
}

/**
 * Is this the embedded Niubash launcher? It runs bash, but its argv is the
 * encoded-command handoff `[niu, '--ec', base64]` instead of `-c`, which the
 * project documents as the agent-safe way to pass a command through layers.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @returns {boolean} whether to use the `--ec` form.
 */
export function isNiu(shell) {
  return shell?.dialect === 'niu' || shell?.id === 'embedded-niu';
}

/**
 * Is this a Niubash shell — the bundled `--ec` launcher or a local Niubash
 * install's bash? Both share Windows' ~32K command-line limit; the local one
 * receives the command directly via `-c`, the bundled one as base64.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @returns {boolean} whether Niubash length preflight applies.
 */
export function isNiubashShell(shell) {
  return isNiu(shell) || shell?.id === 'niubash';
}

/** Is this fish? Selectable, but non-native: the model gets a fish syntax note. */
export function isFish(shell) {
  return shell?.family === 'fish' || shell?.kind === 'fish' || shell?.dialect === 'fish';
}

/** Is this cmd.exe? Selectable, but non-native: cmd syntax differs from bash. */
export function isCmd(shell) {
  return shell?.family === 'cmd' || shell?.kind === 'cmd' || shell?.dialect === 'cmd';
}

/** Is this Nushell? Selectable, but non-native: nu syntax differs from bash. */
export function isNu(shell) {
  return shell?.family === 'nu' || shell?.kind === 'nu' || shell?.dialect === 'nu';
}

/**
 * Is this a Git Bash / MSYS2 / Cygwin shell that carries the MSYS2/Cygwin
 * runtime? That runtime cannot start under DSH's Windows restricted-token
 * sandbox (it dies trying to create its signal pipe), so restricted-mode
 * failures need a specific hint and one-shot approval route.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @returns {boolean} whether this shell uses the MSYS2/Cygwin runtime.
 */
export function isCygwinFamily(shell) {
  if (isPowerShell(shell) || isNiubashShell(shell) || isWslLauncher(shell)) return false;
  const id = String(shell?.id ?? '').toLowerCase();
  if (id === 'git' || id === 'git-bash' || id === 'msys2' || id === 'cygwin') return true;
  const normalized = String(shell?.path ?? '').replace(/\\/g, '/').toLowerCase();
  if (/(^|\/)git-bash\.exe$/.test(normalized)) return true;
  return /(^|\/)(?:git[^/]*|msys[^/]*|cygwin[^/]*)\//.test(normalized)
    && /(^|\/)(?:usr\/)?bin\/bash\.exe$/.test(normalized);
}

/**
 * Translate a Windows path to its WSL form: `C:\a\b` becomes `/mnt/c/a/b`.
 * Already-POSIX paths, UNC paths and anything unparsable pass through unchanged.
 * @param {string} value - the Windows path.
 * @returns {string} the path usable inside WSL.
 */
export function toWslPath(value) {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(value);
  if (match === null) return value;
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`;
}

/**
 * The bin directories a Windows bash needs on PATH when launched detached (its
 * `usr/bin` holds the coreutils, `mingw64/bin` the winpty/helpers). Derived from
 * `<root>/usr/bin/bash.exe` → [`<root>/usr/bin`, `<root>/mingw64/bin`]. Returns
 * undefined for a path that does not look like a Git/MSYS tree.
 * @param {string} bashPath - the bash.exe path.
 * @returns {string[] | undefined} extra PATH directories.
 */
export function bashExtraPath(bashPath) {
  const normalized = String(bashPath ?? '');
  const match = /^(.*)[\\/]usr[\\/]bin[\\/]bash\.exe$/i.exec(normalized);
  if (match === null) return undefined;
  // A Windows bash path can be inspected on any host (tests and cross-host
  // tooling); use the matching path flavour instead of the host's.
  const p = /^[A-Za-z]:[\\/]/.test(normalized) ? path.win32 : path;
  const binDir = p.dirname(normalized);
  const root = p.dirname(p.dirname(binDir)); // <root>
  return [binDir, p.join(root, 'mingw64', 'bin')];
}

/** The key one shell's advanced config is stored under (`path#distro`). */
export function shellConfigKey(shell) {
  return `${String(shell?.path ?? '').toLowerCase()}#${String(shell?.distro ?? '').toLowerCase()}`;
}

/** Limits on one shell's advanced config; a typo cannot make a spawn unusable. */
const MAX_ARGS = 16;
const MAX_ARG_LENGTH = 500;
const MAX_ENV_ENTRIES = 32;
const MAX_ENV_VALUE = 4000;
const MAX_PATH_DIRS = 12;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Coerce a stored (or posted) advanced config into its canonical shape.
 *
 * Only what is understood survives; anything else is dropped rather than passed
 * to a spawn. Every list is trimmed and capped, environment keys must look like
 * environment keys, and a display label is capped at what a picker row can show.
 * @param {unknown} raw - the stored or posted value.
 * @returns {{label: string, hidden: boolean, args: string[], env: Record<string, string>, pathPrepend: string[]}} the canonical config.
 */
export function normalizeShellConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const strings = (value, max) => (Array.isArray(value)
    ? value
      .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim().slice(0, MAX_ARG_LENGTH))
      .slice(0, max)
    : []);
  const env = {};
  const rawEnv = source.env !== null && typeof source.env === 'object' && !Array.isArray(source.env) ? source.env : {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (Object.keys(env).length >= MAX_ENV_ENTRIES) break;
    if (typeof key !== 'string' || !ENV_KEY.test(key)) continue;
    if (typeof value !== 'string') continue;
    env[key] = value.slice(0, MAX_ENV_VALUE);
  }
  return {
    label: typeof source.label === 'string' ? source.label.trim().slice(0, 120) : '',
    hidden: source.hidden === true,
    args: strings(source.args, MAX_ARGS),
    env,
    pathPrepend: strings(source.pathPrepend, MAX_PATH_DIRS),
  };
}

/** Does this config change anything (i.e. is it worth storing)? */
export function isEmptyShellConfig(config) {
  const value = normalizeShellConfig(config);
  return value.label.length === 0
    && value.hidden === false
    && value.args.length === 0
    && Object.keys(value.env).length === 0
    && value.pathPrepend.length === 0;
}

/** Find `PATH` in an env map without caring about its casing (`Path` on Windows). */
function pathKeyOf(env) {
  return Object.keys(env ?? {}).find((key) => key.toLowerCase() === 'path');
}

/**
 * The environment one shell runs with: the caller's env, this shell's extra
 * variables, and its PATH prefix.
 *
 * A prepended directory is joined with the machine's separator and lands in the
 * existing `PATH` entry whatever its casing, because Windows treats `Path` and
 * `PATH` as the same variable but a plain object does not.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {unknown} config - its advanced config (unnormalized is fine).
 * @param {Record<string, string>} [base] - the env to layer on top of.
 * @returns {Record<string, string>} the merged env.
 */
export function shellEnv(shell, config, base = {}) {
  const advanced = normalizeShellConfig(config);
  const merged = { ...(base ?? {}), ...advanced.env };
  if (advanced.pathPrepend.length === 0) return merged;
  const key = pathKeyOf(merged) ?? 'PATH';
  const current = String(merged[key] ?? '');
  merged[key] = current.length > 0
    ? `${advanced.pathPrepend.join(path.delimiter)}${path.delimiter}${current}`
    : advanced.pathPrepend.join(path.delimiter);
  return merged;
}

/**
 * The environment a foreground command spawns with: this shell's advanced
 * variables and PATH prefix, plus the directories a Windows bash needs for its
 * own coreutils (Git Bash's `usr/bin` is not on the host PATH).
 *
 * The PATH is computed against the ambient environment, because the caller's
 * map only carries explicit overrides — setting PATH from just the prefixes
 * would drop every system directory.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {unknown} config - its advanced config.
 * @param {Record<string, string>} [base] - explicit env overrides for this call.
 * @returns {Record<string, string>} env entries to layer over the ambient env.
 */
export function shellRunEnv(shell, config, base = {}) {
  const advanced = normalizeShellConfig(config);
  const extraPath = bashExtraPath(shell?.path) ?? [];
  const prefixed = [...extraPath, ...advanced.pathPrepend];
  if (prefixed.length === 0) return shellEnv(shell, advanced, base);
  const baseKey = pathKeyOf(base);
  const key = baseKey ?? pathKeyOf(process.env) ?? 'PATH';
  const current = String(baseKey !== undefined ? base[baseKey] : process.env[key] ?? '');
  return {
    ...(base ?? {}),
    ...advanced.env,
    [key]: current.length > 0
      ? `${prefixed.join(path.delimiter)}${path.delimiter}${current}`
      : prefixed.join(path.delimiter),
  };
}

/**
 * The environment entries for a detached background job: the foreground shell
 * env (`shellRunEnv`: extra variables, PATH prefix, Windows bash coreutils)
 * plus the trusted DSH_* snapshot collected for this execution. The DSH_*
 * snapshot wins last, matching the foreground executor's spawn layering.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {unknown} config - its advanced config.
 * @param {Record<string, string>} [dshEnv] - `ctx.shellEnv.collect(exec)` snapshot.
 * @returns {Record<string, string>} env entries to layer over the ambient env.
 */
export function backgroundShellEnv(shell, config, dshEnv = {}) {
  return {
    ...shellRunEnv(shell, config, {}),
    ...(dshEnv !== null && typeof dshEnv === 'object' ? dshEnv : {}),
  };
}

/**
 * The DSH_* environment facts dsh-shell-switch contributes for the chosen shell.
 *
 * They go through DSH 0.3's `ctx.shellEnv` registry, so each managed shell call
 * can tell which shell the selector chose without parsing its prompt. Returns
 * an empty map when no shell has been resolved yet.
 * @param {Record<string, unknown> | undefined} shell - the resolved shell entry.
 * @returns {{ DSH_SHELL_SWITCH_SHELL?: string, DSH_SHELL_SWITCH_SHELL_PATH?: string }} declared values.
 */
export function shellSwitchEnvFacts(shell) {
  const shellPath = typeof shell?.path === 'string' ? shell.path : '';
  if (shellPath.length === 0) return {};
  const p = /^[A-Za-z]:[\\/]/.test(shellPath) ? path.win32 : path;
  const label = typeof shell?.label === 'string' && shell.label.length > 0 ? shell.label : p.basename(shellPath);
  return { DSH_SHELL_SWITCH_SHELL: label, DSH_SHELL_SWITCH_SHELL_PATH: shellPath };
}

/**
 * Build the argv that runs one command through WSL.
 *
 * Two translations are required, because the child process is inside the
 * distro: the command itself (absolute Windows paths written in the command
 * must become `/mnt/<drive>/...`), and the working directory, which Windows
 * resolves but Linux cannot. `-l` gives a login shell so the distro's PATH and
 * aliases are present, matching what a terminal in WSL would see.
 * @param {string} shellPath - the WSL launcher path.
 * @param {string} command - the bash command source.
 * @param {string} workdir - the host working directory.
 * @param {string} [distro] - a specific distribution (`wsl -d`), or the default.
 * @param {string[]} [extraArgs] - bash arguments inside the distro.
 * @param {Record<string, string>} [env] - variables to set inside the distro.
 * @returns {string[]} argv for the launcher.
 */
export function wslCommand(shellPath, command, workdir, distro, extraArgs = [], env = {}) {
  const translated = command.replace(
    /(^|[^\w:])([A-Za-z]):[\\/]([^\s'"`;|&<>()]*)/g,
    (_match, prefix, drive, rest) => `${prefix}/mnt/${drive.toLowerCase()}/${rest.replace(/\\/g, '/')}`,
  );
  const cd = `cd ${JSON.stringify(toWslPath(workdir))} 2>/dev/null || cd ~`;
  const target = typeof distro === 'string' && distro.length > 0 ? ['-d', distro] : [];
  const vars = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  // Run the distro's bash explicitly as a login shell: `bash -lc <cmd>`.
  // Do NOT pass `-l` to the WSL launcher itself — `wsl.exe -l` means "list
  // distributions" and rejects `-c` with E_INVALIDARG. The `-l/-c` flags belong
  // to bash inside the distro, so they go after `bash`.
  // Extra variables go through `-e env`, which sets them for bash itself rather
  // than only for a child of it.
  const launcher = [...target, ...(vars.length > 0 ? ['-e', 'env', ...vars] : [])];
  return [shellPath, ...launcher, 'bash', ...extraArgs, '-lc', `${cd} && ${translated}`];
}

/**
 * The argv for one command under the embedded Niubash: UTF-8 source, base64,
 * passed as `--ec`. This has no quoting layer, so a command can contain any
 * shell metacharacter or quote and arrive verbatim.
 * @param {string} exePath - the niu launcher.
 * @param {string} command - the bash command source.
 * @param {string[]} [extraArgs] - arguments inserted before `--ec`.
 * @returns {string[]} argv.
 */
export function niuCommand(exePath, command, extraArgs = []) {
  return [exePath, ...extraArgs, '--ec', Buffer.from(command, 'utf8').toString('base64')];
}

/**
 * Build the argv and stdin for one PowerShell command.
 *
 * The source travels as base64 on stdin and is rebuilt into a script block, so
 * a command can carry any quote or non-ASCII text without a quoting layer. The
 * `-NoLogo -NoProfile -NonInteractive` flags keep a managed shell out of
 * interactive and profile behaviour; `-NoProfile` is dropped when the user asks
 * for their profile.
 * A detached process has no stdin pipe, so its source is folded into
 * `-Command` as base64 instead.
 * @param {Record<string, unknown>} shell - the resolved PowerShell.
 * @param {string} command - the PowerShell source.
 * @param {{loadProfile?: boolean, extraArgs?: string[], detached?: boolean}} [options] - invocation shape.
 * @returns {{argv: string[], stdin?: string}} the invocation.
 */
export function powershellCommand(shell, command, options = {}) {
  const loadProfile = options.loadProfile === true;
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const source = `${POWERSHELL_UTF8_PREFACE}\n${command}`;
  const flags = ['-NoLogo', loadProfile ? null : '-NoProfile', '-NonInteractive'].filter((flag) => flag !== null);
  // Windows PowerShell 5.1: once the UTF-8 prologue has touched `[Console]`, its
  // redirected `Console.In` no longer yields the piped source, and the bootstrap
  // decodes an empty string. The 5.1 line therefore always carries the source in
  // the command line; PowerShell 7 keeps the stdin handoff (no command-line
  // length limit).
  const embed = options.detached === true || /(^|[\\/])powershell\.exe$/i.test(String(shell.path ?? ''));
  if (embed) {
    const encoded = Buffer.from(source, 'utf8').toString('base64');
    const bootstrap = `$__dsh_src = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}')); `
      + '& ([ScriptBlock]::Create($__dsh_src))';
    return { argv: [shell.path, ...extraArgs, ...flags, '-Command', bootstrap] };
  }
  return {
    argv: [shell.path, ...extraArgs, ...flags, '-Command', POWERSHELL_STDIN_BOOTSTRAP],
    stdin: Buffer.from(source, 'utf8').toString('base64'),
  };
}

/**
 * The argv, stdin and detached-launch facts for one command in one shell.
 *
 * This is the single place that decides how a shell is invoked. The executor
 * (`bash` tool) and the background manager (`bg_start`) both go through it, so a
 * shell behaves the same in the foreground and in the background; the matrix in
 * `test/argv.test.mjs` covers every dialect on both paths.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {string} command - the command source.
 * @param {object} [options] - invocation context.
 * @param {string} [options.workdir] - working directory (translated for WSL).
 * @param {boolean} [options.loadProfile] - keep the PowerShell profile.
 * @param {boolean} [options.detached] - build a form that needs no stdin pipe.
 * @param {unknown} [options.config] - this shell's advanced config.
 * @param {string} [options.niuExe] - the embedded launcher, when it differs from `shell.path`.
 * @returns {{argv: string[], stdin?: string, dialect: string, selfRedirect: boolean, extraPath?: string[], wslDistro?: string, wslLauncher?: string}} the invocation.
 */
export function shellArgv(shell, command, options = {}) {
  const advanced = normalizeShellConfig(options.config);
  const dir = options.workdir ?? process.cwd();
  if (isPowerShell(shell)) {
    const invocation = powershellCommand(shell, command, {
      loadProfile: options.loadProfile === true,
      extraArgs: advanced.args,
      detached: options.detached === true,
    });
    return { ...invocation, dialect: 'powershell', selfRedirect: true };
  }
  if (isWslLauncher(shell)) {
    return {
      argv: wslCommand(shell.path, command, dir, shell.distro, advanced.args, advanced.env),
      dialect: 'wsl',
      selfRedirect: true,
      wslDistro: shell.distro,
      wslLauncher: shell.path,
    };
  }
  if (isNiu(shell)) {
    const exe = typeof options.niuExe === 'string' && options.niuExe.length > 0 ? options.niuExe : shell.path;
    // Bundled Niu reliably writes to an inherited detached fd — no self-redirect.
    return { argv: niuCommand(exe, command, advanced.args), dialect: 'niu', selfRedirect: false };
  }
  if (isCmd(shell)) {
    // cmd.exe takes the command after `/d /s /c`; the model writes cmd syntax.
    // cmd writes to inherited handles, so a detached job needs no self-redirect.
    return {
      argv: [shell.path, '/d', '/s', ...advanced.args, '/c', command],
      dialect: 'cmd',
      selfRedirect: false,
    };
  }
  if (isFish(shell)) {
    // fish reads ~/.config/fish/config.fish even for `-c`; skip it unless the
    // user explicitly asked for their profile (same contract as PowerShell).
    const noConfig = options.loadProfile === true ? [] : ['--no-config'];
    return {
      argv: [shell.path, ...advanced.args, ...noConfig, '-c', command],
      dialect: 'fish',
      selfRedirect: false,
    };
  }
  if (isNu(shell)) {
    return {
      argv: [shell.path, ...advanced.args, '-c', command],
      dialect: 'nu',
      selfRedirect: false,
    };
  }
  // Plain bash-family (Git Bash / MSYS2 / Cygwin). These need self-redirect
  // (they don't write to an inherited detached fd), and a detached Git Bash
  // needs its own coreutils dirs on PATH or `sleep`/`ls`/`date` go missing.
  return {
    argv: [shell.path, ...advanced.args, '-c', command],
    dialect: 'bash',
    selfRedirect: true,
    extraPath: bashExtraPath(shell.path),
  };
}

// ---------------------------------------------------------------------------
// Windows command-line length preflight
// ---------------------------------------------------------------------------

/** Windows CreateProcess command-line maximum, including the terminating NUL. */
export const WINDOWS_COMMAND_LINE_MAX = 32767;

/**
 * Safe preflight budget for a Niubash command before a sandbox runner prefix
 * is added. The official Niubash guidance is a ~32K-character command line
 * (~24K of script after base64 inflation); leave room for the runner prefix.
 */
export const NIUBASH_COMMAND_LINE_BUDGET = 32000;

/**
 * Length Windows will need for one argv, applying the standard MSVC/Node
 * argument quoting. Used only for the preflight budget, never to build the
 * command line itself.
 * @param {unknown} argv - program and arguments.
 * @returns {number} the estimated UTF-16 code-unit count (including separators).
 */
export function windowsCommandLineLength(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return 0;
  let total = 0;
  for (let index = 0; index < argv.length; index += 1) {
    if (index > 0) total += 1;
    const arg = String(argv[index] ?? '');
    const needsQuote = arg.length === 0 || /[\s"]/.test(arg);
    if (!needsQuote) {
      total += arg.length;
      continue;
    }
    let extra = 2; // wrapping quotes
    let backslashes = 0;
    for (const char of arg) {
      if (char === '\\') {
        backslashes += 1;
      } else if (char === '"') {
        extra += backslashes;
        backslashes = 0;
      } else {
        backslashes = 0;
      }
    }
    extra += backslashes; // trailing backslashes double before the closing quote
    total += arg.length + extra;
  }
  return total;
}

/**
 * Explain why a built Niubash argv cannot fit on a Windows command line.
 *
 * The `--ec` handoff keeps the script out of the quoting layer, but base64
 * still inflates it by about a third; Windows caps the whole command line at
 * ~32K characters. Checked before spawn so the model gets an actionable
 * message (write a script file) instead of a cryptic Win32 failure.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {string[]} argv - the exact argv the shell would be spawned with.
 * @param {string} command - the original command source.
 * @param {{windows?: boolean, budget?: number}} [options] - platform/budget override.
 * @returns {string | undefined} an actionable error, or undefined when it fits.
 */
export function niubashArgvLengthError(shell, argv, command, options = {}) {
  const windows = options.windows ?? process.platform === 'win32';
  if (!windows || !isNiubashShell(shell)) return undefined;
  const budget = Number.isFinite(options.budget) ? Number(options.budget) : NIUBASH_COMMAND_LINE_BUDGET;
  const lineLength = windowsCommandLineLength(argv);
  if (lineLength <= budget) return undefined;
  const scriptBytes = Buffer.byteLength(String(command ?? ''), 'utf8');
  const encodedLength = Buffer.from(String(command ?? ''), 'utf8').toString('base64').length;
  const scriptDetail = isNiu(shell)
    ? `脚本 ${scriptBytes} 字节（Base64 后约 ${encodedLength} 字符），`
    : `脚本 ${scriptBytes} 字节，`;
  const hardLimit = budget < WINDOWS_COMMAND_LINE_MAX
    ? `（硬上限 ${WINDOWS_COMMAND_LINE_MAX}，沙箱运行前缀还会占用额度）`
    : '';
  return `Niubash 命令过长：${scriptDetail}`
    + `连同 shell 参数共约 ${lineLength} 字符，超过 Windows 命令行 ${budget} 字符的安全上限${hardLimit}。`
    + '请先把命令写入脚本文件（例如用 bash 写一个临时 .sh），再用 bash 执行该脚本。';
}


/** Safe preflight budget for PowerShell command lines that carry the script in argv. */
export const POWERSHELL_COMMAND_LINE_BUDGET = 32000;

/**
 * Explain why a PowerShell invocation that embeds its base64 script in argv
 * cannot fit on a Windows command line.
 *
 * Windows PowerShell 5.1 always embeds the script in `-Command`; PowerShell 7
 * only does so for a detached launch (foreground hands the source over stdin),
 * so a short foreground argv is not refused here. The limit is checked before
 * spawn so the model is told to write a `.ps1` file instead of hitting a
 * cryptic CreateProcess failure.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {string[]} argv - the exact argv the shell would be spawned with.
 * @param {string} command - the original command source.
 * @param {{windows?: boolean, budget?: number}} [options] - platform/budget override.
 * @returns {string | undefined} an actionable error, or undefined when it fits.
 */
export function powershellArgvLengthError(shell, argv, command, options = {}) {
  const windows = options.windows ?? process.platform === 'win32';
  if (!windows || !isPowerShell(shell)) return undefined;
  const budget = Number.isFinite(options.budget) ? Number(options.budget) : POWERSHELL_COMMAND_LINE_BUDGET;
  const lineLength = windowsCommandLineLength(argv);
  if (lineLength <= budget) return undefined;
  const source = String(command ?? '');
  const scriptBytes = Buffer.byteLength(source, 'utf8');
  const encodedLength = Buffer.from(source, 'utf8').toString('base64').length;
  const label = /(^|[\\/])powershell\.exe$/i.test(String(shell.path ?? ''))
    ? 'Windows PowerShell 5.1'
    : 'PowerShell';
  const hardLimit = budget < WINDOWS_COMMAND_LINE_MAX
    ? `（硬上限 ${WINDOWS_COMMAND_LINE_MAX}，沙箱运行前缀还会占用额度）`
    : '';
  return `${label} 命令过长：脚本 ${scriptBytes} 字节（Base64 后约 ${encodedLength} 字符），`
    + `连同 shell 参数共约 ${lineLength} 字符，超过 Windows 命令行 ${budget} 字符的安全上限${hardLimit}。`
    + '请先把命令写入一个 .ps1 脚本文件，再用 PowerShell 执行该脚本。';
}

/**
 * Preflight one PowerShell command by building its argv without spawning.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {string} command - the command source.
 * @param {object} [options] - shellArgv options plus `windows` / `budget`.
 * @returns {string | undefined} an actionable error, or undefined when it fits.
 */
export function powershellCommandLengthError(shell, command, options = {}) {
  const windows = options.windows ?? process.platform === 'win32';
  if (!windows || !isPowerShell(shell)) return undefined;
  const invocation = shellArgv(shell, command, options);
  return powershellArgvLengthError(shell, invocation.argv, command, options);
}

/**
 * Preflight one command for Niubash by building its argv without spawning.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @param {string} command - the command source.
 * @param {object} [options] - shellArgv options plus `windows` / `budget`.
 * @returns {string | undefined} an actionable error, or undefined when it fits.
 */
export function niubashCommandLengthError(shell, command, options = {}) {
  const windows = options.windows ?? process.platform === 'win32';
  if (!windows || !isNiubashShell(shell)) return undefined;
  const invocation = shellArgv(shell, command, options);
  return niubashArgvLengthError(shell, invocation.argv, command, options);
}
