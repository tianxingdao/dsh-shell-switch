// The shell × sandbox × execution-path matrix.
//
// Three axes, one file:
//
//   shell    embedded niu · local niubash · Git Bash/MSYS2 · WSL distro · pwsh 7 · Windows PowerShell
//   sandbox  read-only · workspace-write · danger-full-access
//   path     foreground call · detached job (bg_start) · timeout promotion
//
// The first two sections are pure and always run: how a command is handed to a
// shell, and what the plugin says when the sandbox cannot prepare its access
// rules. The third runs real shells that exist on this machine, so the argv is
// proven rather than inspected, and skips the rest.
//
// What this file deliberately does NOT test: the Windows ACL kernel enforcement
// itself. That belongs to the harness sandbox (its own bundle ships a one-shot
// diagnose/repair command); here the plugin's side of the contract is the
// classification, the target path and the repair guidance.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  backgroundShellEnv,
  bashExtraPath,
  isCmd,
  isCygwinFamily,
  isFish,
  isNiu,
  isNu,
  isPowerShell,
  isWslLauncher,
  isEmptyShellConfig,
  normalizeShellConfig,
  NIUBASH_COMMAND_LINE_BUDGET,
  niubashArgvLengthError,
  niubashCommandLengthError,
  POWERSHELL_COMMAND_LINE_BUDGET,
  powershellArgvLengthError,
  powershellCommandLengthError,
  niuCommand,
  shellArgv,
  shellConfigKey,
  shellEnv,
  shellRunEnv,
  shellSwitchEnvFacts,
  toWslPath,
  wslCommand,
} from '../argv.js';
import {
  augmentAclFailure,
  aclFailureTarget,
  isAclPreparationFailure,
} from '../acl-hint.js';

/** Decode the base64 payload a niu `--ec` argv carries. */
const niuPayload = (argv) => Buffer.from(argv[argv.length - 1], 'base64').toString('utf8');

/** Decode the base64 source a PowerShell invocation carries (stdin or -Command). */
function psPayload(invocation) {
  if (typeof invocation.stdin === 'string') return Buffer.from(invocation.stdin, 'base64').toString('utf8');
  const bootstrap = invocation.argv[invocation.argv.length - 1];
  const encoded = /FromBase64String\('([^']+)'\)/.exec(bootstrap)?.[1];
  assert.ok(encoded !== undefined, 'a detached PowerShell argv carries the source');
  return Buffer.from(encoded, 'base64').toString('utf8');
}

/** A shell entry as discovery produces it. */
const shellOf = (overrides) => ({ path: 'C:\\shells\\bash.exe', kind: 'bash', compatible: true, ...overrides });

const EMBEDDED = shellOf({
  path: 'C:\\Users\\x\\.dsh\\embedded-niubash\\v1.5.2\\niu.exe',
  id: 'embedded-niu',
  dialect: 'niu',
  label: 'embedded niu',
});
const LOCAL_NIU = shellOf({
  path: 'C:\\Program Files\\Niubash\\winuxcmd\\usr\\bin\\bash.exe',
  id: 'niubash',
  label: 'local niubash',
});
const GIT_BASH = shellOf({
  path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  id: 'git',
  label: 'git bash',
});
const WSL = shellOf({
  path: 'C:\\Windows\\System32\\wsl.exe',
  id: 'wsl',
  distro: 'Ubuntu-24.04',
  label: 'wsl ubuntu',
});
const PWSH7 = shellOf({
  path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  kind: 'powershell',
  dialect: 'powershell',
  label: 'pwsh 7',
});
const POWERSHELL51 = shellOf({
  path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  kind: 'powershell',
  dialect: 'powershell',
  label: 'windows powershell',
});

const FISH = shellOf({ path: '/usr/bin/fish', id: 'fish', kind: 'fish', family: 'fish', native: false, label: 'fish', version: '3.7.0' });
const CMD = shellOf({ path: 'C:\\Windows\\System32\\cmd.exe', id: 'cmd', kind: 'cmd', family: 'cmd', dialect: 'cmd', native: false, label: 'cmd.exe' });
const NUSHELL = shellOf({ path: '/usr/bin/nu', id: 'nushell', kind: 'nu', family: 'nu', native: false, label: 'Nushell' });

const SHELLS = [EMBEDDED, LOCAL_NIU, GIT_BASH, WSL, PWSH7, POWERSHELL51, FISH, CMD, NUSHELL];
const MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const PATHS = ['foreground', 'detached'];

// ---------------------------------------------------------------------------
// 1. Invocation matrix — shell × execution path × sandbox mode.
// ---------------------------------------------------------------------------

test('every shell carries the command verbatim on both execution paths', () => {
  // A command that would be mangled by any quoting layer it passes through.
  const command = "printf '%s\\n' \"a b\" 'c;d' $HOME `id` \\ 中文";
  for (const shell of SHELLS) {
    for (const executionPath of PATHS) {
      const detached = executionPath === 'detached';
      const invocation = shellArgv(shell, command, {
        workdir: 'C:\\work\\space',
        detached,
        niuExe: EMBEDDED.path,
      });
      assert.equal(invocation.argv[0], shell.path, `${shell.label}: argv[0] is the shell itself`);
      if (isNiu(shell)) {
        assert.equal(niuPayload(invocation.argv), command, `${shell.label}/${executionPath}: --ec payload`);
        assert.equal(invocation.selfRedirect, false, `${shell.label}: niu writes to an inherited fd`);
      } else if (isPowerShell(shell)) {
        assert.ok(psPayload(invocation).endsWith(command), `${shell.label}/${executionPath}: source is carried`);
        assert.ok(psPayload(invocation).startsWith('$OutputEncoding'), `${shell.label}: UTF-8 prologue first`);
        assert.equal(invocation.selfRedirect, true, `${shell.label}: a detached job redirects itself`);
        if (shell === POWERSHELL51) {
          assert.equal(invocation.stdin, undefined, `${shell.label}: never relies on stdin`);
        }
      } else if (isWslLauncher(shell)) {
        const script = invocation.argv[invocation.argv.length - 1];
        assert.ok(script.includes('-lc') === false, 'WSL flags go to bash, not the launcher');
        assert.ok(script.includes("printf '%s"), `${shell.label}: command reaches the distro`);
        assert.ok(!/[A-Za-z]:\\\\/.test(script.replace(/cd ".*?"/, '')), `${shell.label}: no Windows path survives`);
      } else if (isFish(shell) || isCmd(shell) || isNu(shell)) {
        assert.equal(invocation.argv.at(-1), command, `${shell.label}: command verbatim`);
        assert.equal(invocation.selfRedirect, false, `${shell.label}: writes to an inherited fd`);
        if (isFish(shell)) {
          assert.deepEqual(invocation.argv.slice(-3, -1), ['--no-config', '-c'], 'fish skips config by default');
        } else if (isCmd(shell)) {
          assert.deepEqual(invocation.argv.slice(1, 4), ['/d', '/s', '/c'], 'cmd uses /d /s /c');
        } else {
          assert.equal(invocation.argv.at(-2), '-c', 'nu uses -c');
        }
      } else {
        assert.equal(invocation.argv.at(-2), '-c', `${shell.label}: command follows -c`);
        assert.equal(invocation.argv.at(-1), command, `${shell.label}: command verbatim`);
        assert.equal(invocation.selfRedirect, true, `${shell.label}: a detached job redirects itself`);
      }
    }
  }
});

test('a Niubash command over the Windows command-line budget is refused before spawn', () => {
  const shortCommand = 'printf ok';
  const shortArgv = shellArgv(EMBEDDED, shortCommand, { workdir: 'C:\\work', niuExe: EMBEDDED.path }).argv;
  assert.equal(
    niubashArgvLengthError(EMBEDDED, shortArgv, shortCommand, { windows: true }),
    undefined,
    'a short command fits the budget',
  );

  // 25 KB of ASCII becomes ~33 KB of base64; with the executable and args it
  // exceeds Windows' ~32K command line after argv quoting.
  const longCommand = '#'.repeat(25000) + '\ntrue\n';
  const longArgv = shellArgv(EMBEDDED, longCommand, { workdir: 'C:\\work', niuExe: EMBEDDED.path }).argv;
  const error = niubashArgvLengthError(EMBEDDED, longArgv, longCommand, {
    windows: true,
    budget: NIUBASH_COMMAND_LINE_BUDGET,
  });
  assert.ok(error !== undefined, 'the long command is refused');
  assert.match(error, /Niubash 命令过长/);
  assert.match(error, /Base64 后约 \d+ 字符/);
  assert.match(error, /脚本文件/);
  assert.match(error, /32000/);

  assert.equal(
    niubashArgvLengthError(EMBEDDED, longArgv, longCommand, { windows: false }),
    undefined,
    'the Windows cap does not apply on POSIX hosts',
  );
  assert.equal(
    niubashArgvLengthError(GIT_BASH, longArgv, longCommand, { windows: true }),
    undefined,
    'Git Bash is outside the Niubash preflight',
  );
  const localCommand = '#'.repeat(32500);
  const localArgv = shellArgv(LOCAL_NIU, localCommand, { workdir: 'C:\\work' }).argv;
  const localError = niubashArgvLengthError(LOCAL_NIU, localArgv, localCommand, { windows: true });
  assert.ok(localError !== undefined, 'a local Niubash command is checked too');
  assert.match(localError, /Niubash 命令过长/);
  assert.doesNotMatch(localError, /Base64/, 'the local shell receives the command directly via -c');
  assert.ok(
    niubashCommandLengthError(EMBEDDED, longCommand, {
      windows: true,
      workdir: 'C:\\work',
      niuExe: EMBEDDED.path,
    }) !== undefined,
    'the one-call helper builds the same invocation and rejects it',
  );
});

test('a long Windows PowerShell command is refused before spawn when it travels in argv', () => {
  const longCommand = 'Write-Output "ok"\n' + '#'.repeat(25000) + '\n';

  // Windows PowerShell 5.1 always embeds the base64 source in -Command.
  const ps51 = shellArgv(POWERSHELL51, longCommand, { detached: false });
  const ps51Error = powershellArgvLengthError(POWERSHELL51, ps51.argv, longCommand, {
    windows: true,
    budget: POWERSHELL_COMMAND_LINE_BUDGET,
  });
  assert.ok(ps51Error !== undefined, '5.1 long command is refused');
  assert.match(ps51Error, /Windows PowerShell 5\.1 命令过长/);
  assert.match(ps51Error, /Base64 后约 \d+ 字符/);
  assert.match(ps51Error, /\.ps1/);
  assert.match(ps51Error, /32000/);
  assert.equal(
    powershellArgvLengthError(POWERSHELL51, ps51.argv, longCommand, { windows: false }),
    undefined,
    'the Windows cap does not apply on POSIX hosts',
  );
  assert.ok(
    powershellCommandLengthError(POWERSHELL51, longCommand, { windows: true }) !== undefined,
    'the one-call helper builds the same Windows PowerShell 5.1 invocation',
  );

  // PowerShell 7 foreground sends the source on stdin, so its argv stays short.
  const ps7Foreground = shellArgv(PWSH7, longCommand, { detached: false });
  assert.equal(
    powershellArgvLengthError(PWSH7, ps7Foreground.argv, longCommand, { windows: true }),
    undefined,
    'a foreground PowerShell 7 command uses stdin, not the command line',
  );
  // A detached PowerShell 7 command folds the base64 source into -Command.
  const ps7Detached = shellArgv(PWSH7, longCommand, { detached: true });
  const ps7DetachedError = powershellArgvLengthError(PWSH7, ps7Detached.argv, longCommand, { windows: true });
  assert.ok(ps7DetachedError !== undefined, 'a detached PowerShell 7 long command is refused');
  assert.match(ps7DetachedError, /PowerShell 命令过长/);

  // Short commands fit; non-PowerShell shells stay on their own preflight.
  const shortCommand = 'Write-Output ok';
  assert.equal(
    powershellCommandLengthError(POWERSHELL51, shortCommand, { windows: true, detached: false }),
    undefined,
    'a short 5.1 command fits the budget',
  );
  assert.equal(
    powershellArgvLengthError(GIT_BASH, ps51.argv, longCommand, { windows: true }),
    undefined,
    'Git Bash is outside the PowerShell preflight',
  );
});

test('the sandbox mode never changes how the shell is invoked', () => {
  // Confinement wraps the invocation (a runner argv around it) — it must not
  // leak into the per-shell shape, or one mode would behave differently from
  // another once a command actually runs.
  const command = 'pwd';
  for (const shell of SHELLS) {
    const seen = MODES.map((mode) => JSON.stringify(shellArgv(shell, command, {
      workdir: 'C:\\work',
      detached: false,
      niuExe: EMBEDDED.path,
      // A mode is not an input to the invocation; passing it proves no effect.
      mode,
    }).argv));
    assert.equal(new Set(seen).size, 1, `${shell.label}: argv identical across ${MODES.join(', ')}`);
  }
});

test('a detached PowerShell needs no stdin, and 5.1 never uses one', () => {
  for (const shell of [PWSH7, POWERSHELL51]) {
    const foreground = shellArgv(shell, 'Get-Date', { detached: false });
    const detached = shellArgv(shell, 'Get-Date', { detached: true });
    // PowerShell 7 foreground hands the source over on stdin; a detached call
    // (and every Windows PowerShell 5.1 call) carries it in -Command instead.
    if (isPowerShell(shell) && shell === PWSH7) {
      assert.equal(typeof foreground.stdin, 'string', `${shell.label}: foreground source goes over stdin`);
    } else {
      assert.equal(foreground.stdin, undefined, `${shell.label}: source travels in -Command`);
    }
    assert.equal(detached.stdin, undefined, `${shell.label}: detached source is folded into -Command`);
    assert.ok(foreground.argv.includes('-NoProfile'), `${shell.label}: profiles stay closed by default`);
    assert.ok(
      shellArgv(shell, 'Get-Date', { detached: false, loadProfile: true }).argv.includes('-NoProfile') === false,
      `${shell.label}: an explicit profile request keeps it`,
    );
  }
});

test('a WSL command and working directory are translated, the launcher flags are not', () => {
  const invocation = shellArgv(WSL, 'cat C:\\work\\a.txt', { workdir: 'C:\\work\\sub dir', detached: true });
  const script = invocation.argv.at(-1);
  assert.deepEqual(invocation.argv.slice(0, 4), [WSL.path, '-d', 'Ubuntu-24.04', 'bash'], 'launcher argv shape');
  // JSON-quoted, so a path with spaces reaches `cd` as one argument.
  assert.ok(script.includes('cd "/mnt/c/work/sub dir"'), 'the working directory is translated and quoted');
  assert.ok(script.includes('2>/dev/null || cd ~'), 'a missing directory falls back to HOME instead of failing');
  assert.ok(script.includes('/mnt/c/work/a.txt'), 'paths inside the command are translated');
  assert.equal(invocation.dialect, 'wsl');
  assert.equal(toWslPath('D:\\x\\y'), '/mnt/d/x/y');
  assert.equal(toWslPath('/already/posix'), '/already/posix');
  assert.equal(toWslPath('\\\\server\\share'), '\\\\server\\share');
});

test('a detached Git Bash gets its coreutils on PATH', () => {
  assert.deepEqual(
    bashExtraPath('C:\\Program Files\\Git\\usr\\bin\\bash.exe'),
    ['C:\\Program Files\\Git\\usr\\bin', 'C:\\Program Files\\Git\\mingw64\\bin'],
  );
  assert.equal(bashExtraPath('C:\\Program Files\\Git\\bin\\bash.exe'), undefined, 'the shim has no tree to derive');
  assert.equal(bashExtraPath('/usr/bin/bash'), undefined);
});

// ---------------------------------------------------------------------------
// 2. Sandbox axis — what the plugin adds when preparation fails, per mode.
// ---------------------------------------------------------------------------

/** The shape the sandbox raises when it cannot add its access rules. */
function aclFailure(target) {
  const error = new Error(
    `sandbox-local: windows-acl workspace grant failed: SetNamedSecurityInfoW failed (Win32 5): grantWrite(${target}): denied`,
  );
  error.code = 'SANDBOX_PREPARATION_FAILED';
  return error;
}

test('an ACL preparation failure is classified, and its target extracted', () => {
  for (const mode of MODES) {
    const root = `D:\\work\\${mode}`;
    const error = aclFailure(root);
    assert.equal(isAclPreparationFailure(error), true, `${mode}: classified`);
    assert.equal(aclFailureTarget(error, 'D:\\fallback'), root, `${mode}: target comes from the message`);
  }
  assert.equal(isAclPreparationFailure(new Error('spawn bash ENOENT')), false, 'an ordinary spawn failure stays untouched');
});

test('the hint names the workspace of the mode that failed, and is idempotent', () => {
  for (const mode of MODES) {
    const root = `D:\\work\\${mode}`;
    const error = augmentAclFailure(aclFailure(root), 'D:\\fallback');
    assert.ok(error.message.includes(root), `${mode}: the failing path is named`);
    assert.ok(error.message.includes('icacls'), `${mode}: a check is offered`);
    assert.ok(error.message.includes('takeown'), `${mode}: the repair is offered`);
    assert.ok(error.message.includes('danger-full-access'), `${mode}: the escape hatch is offered`);
    const again = augmentAclFailure(error, 'D:\\fallback');
    assert.equal(again.message, error.message, `${mode}: a hint is not repeated`);
  }
});

test('with approval available, an ACL failure offers a one-shot foreground retry', () => {
  for (const mode of MODES) {
    const root = `D:\\work\\${mode}`;
    const error = augmentAclFailure(aclFailure(root), 'D:\\fallback', { canEscalate: true });
    assert.ok(error.message.includes('只放行这一条命令'), `${mode}: the one-shot route is explained`);
    assert.ok(error.message.includes('sandbox_permissions: "danger-full-access"'), `${mode}: the exact field and value are named`);
    assert.ok(error.message.includes('justification'), `${mode}: the justification argument is named`);
    assert.match(
      error.message,
      /\[sandbox: sandbox preparation failed[^\]]*retry this exact command once[^\]]*approval prompt asks the user\]/,
      `${mode}: the model-facing retry cue matches the official hint style`,
    );
    const again = augmentAclFailure(error, 'D:\\fallback', { canEscalate: true });
    assert.equal(again.message, error.message, `${mode}: the retry hint is not repeated`);
  }
});

test('without an approval channel the ACL hint does not promise a retry prompt', () => {
  const error = augmentAclFailure(aclFailure('D:\\work'), 'D:\\fallback', { canEscalate: false });
  assert.ok(error.message.includes('没有可用的审批通道'), 'the missing channel is stated');
  assert.ok(!error.message.includes('[sandbox: sandbox preparation failed'), 'no model retry cue');
  assert.ok(error.message.includes('danger-full-access'), 'the whole-session escape hatch stays documented');
});

test('an unrelated failure is returned unchanged', () => {
  const error = new Error('sandbox-local: windows-acl: something else');
  assert.equal(augmentAclFailure(error, 'D:\\work'), error);
  assert.equal(error.message, 'sandbox-local: windows-acl: something else');
});

test('a temp-lock failure points at TEMP instead of the workspace', () => {
  const error = new Error(
    'sandbox-local: windows-acl workspace grant failed: CreateFileW failed (Win32 5): D:\\Temp\\dsh-acl-locks\\a.lock',
  );
  const augmented = augmentAclFailure(error, 'D:\\work', { canEscalate: true });
  assert.ok(augmented.message.includes('TEMP') || augmented.message.includes('dsh-acl-locks'), 'TEMP guidance');
  assert.ok(!augmented.message.includes('takeown'), 'no workspace repair for a lock problem');
  assert.ok(augmented.message.includes('sandbox_permissions: "danger-full-access"'), 'the one-shot retry applies to lock failures too');
});
/** The exact stderr a Git Bash process emits when the MSYS runtime cannot start under the restricted token. */
test('Git Bash, MSYS2 and Cygwin are identified for restricted-mode session consent', () => {
  assert.equal(isCygwinFamily(GIT_BASH), true, 'Git Bash fixture');
  assert.equal(isCygwinFamily(shellOf({ path: 'C:\\msys64\\usr\\bin\\bash.exe', id: 'msys2' })), true, 'MSYS2 path');
  assert.equal(isCygwinFamily(shellOf({ path: 'C:\\cygwin64\\bin\\bash.exe', id: 'cygwin' })), true, 'Cygwin path');
  assert.equal(isCygwinFamily(shellOf({ path: 'C:\\tools\\git-custom\\usr\\bin\\bash.exe', id: 'custom' })), true, 'custom Git path');
  assert.equal(isCygwinFamily(LOCAL_NIU), false, 'local Niubash is not Cygwin-family');
  assert.equal(isCygwinFamily(EMBEDDED), false, 'embedded Niubash is not Cygwin-family');
  assert.equal(isCygwinFamily(WSL), false, 'WSL is not Cygwin-family');
  assert.equal(isCygwinFamily(PWSH7), false, 'PowerShell is not Cygwin-family');
});

// ---------------------------------------------------------------------------
// 3. Per-shell advanced settings, on every dialect.
// ---------------------------------------------------------------------------

test('arguments land where each dialect expects them', () => {
  const config = { args: ['--noprofile', '--norc'] };
  const command = 'echo hi';
  // niu: before --ec.
  assert.deepEqual(shellArgv(EMBEDDED, command, { config, niuExe: EMBEDDED.path }).argv.slice(0, 3), [
    EMBEDDED.path, '--noprofile', '--norc',
  ]);
  // plain bash: before -c.
  assert.deepEqual(shellArgv(GIT_BASH, command, { config }).argv.slice(1, 4), ['--noprofile', '--norc', '-c']);
  // WSL: after `bash`, inside the distro.
  const wslArgv = shellArgv(WSL, command, { config, workdir: 'C:\\work' }).argv;
  assert.deepEqual(wslArgv.slice(0, 5), [WSL.path, '-d', 'Ubuntu-24.04', 'bash', '--noprofile']);
  // PowerShell: before the managed flags.
  const psArgv = shellArgv(PWSH7, command, { config }).argv;
  assert.deepEqual(psArgv.slice(1, 3), ['--noprofile', '--norc']);
  assert.ok(psArgv.includes('-NoLogo'), 'the managed flags survive');
});

test('environment and PATH prefixes reach the shell, on both paths', () => {
  const config = { env: { MSYS: 'winsymlinks:nativestrict', JAVA_HOME: 'C:\\jdk17' }, pathPrepend: ['C:\\a', 'C:\\b'] };
  const env = shellEnv(GIT_BASH, config, { Path: 'C:\\Windows' });
  assert.equal(env.MSYS, 'winsymlinks:nativestrict');
  assert.equal(env.JAVA_HOME, 'C:\\jdk17');
  assert.equal(env.Path, `C:\\a${path.delimiter}C:\\b${path.delimiter}C:\\Windows`, 'PATH keeps its casing and gains the prefix');
  // A shell with no PATH at all still gets one.
  assert.equal(shellEnv(GIT_BASH, { pathPrepend: ['C:\\a'] }, {}).PATH, 'C:\\a');
  // WSL sets them inside the distro, so bash itself sees them.
  const wslArgv = wslCommand('/wsl.exe', 'echo hi', 'C:\\w', 'Ubuntu-24.04', [], { A: '1' });
  assert.ok(wslArgv.join(' ').includes('-e env A=1 bash'), 'wsl goes through env(1)');
});

test('the foreground env keeps the ambient PATH and adds Windows bash coreutils directories', { skip: process.platform !== 'win32' }, () => {
  const bash = { path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', kind: 'bash' };
  const env = shellRunEnv(bash, {
    env: { DSH_MATRIX: 'from-advanced' },
    pathPrepend: ['C:\\tools\\bin'],
  }, {});
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path');
  assert.ok(pathKey !== undefined, 'a PATH entry is present');
  const entries = env[pathKey].split(path.delimiter);
  // The Git directories come first, then the configured prefix, then the
  // ambient PATH; only prefixes would break every other executable.
  assert.equal(entries[0], 'C:\\Program Files\\Git\\usr\\bin');
  assert.equal(entries[1], 'C:\\Program Files\\Git\\mingw64\\bin');
  assert.equal(entries[2], 'C:\\tools\\bin');
  assert.ok(entries.length > 4, 'the ambient PATH survives');
  assert.equal(env.DSH_MATRIX, 'from-advanced');
  // No extra dirs for a shell that does not live in a Git/MSYS tree.
  const niu = shellRunEnv({ path: 'C:\\niubash\\niu.exe' }, { pathPrepend: ['C:\\a'] }, {});
  assert.ok(Object.keys(niu).some((key) => key.toLowerCase() === 'path'));
});

test('the detached background env mirrors the foreground shell env and DSH_* snapshot', { skip: process.platform !== 'win32' }, () => {
  const niu = { path: 'C:\\niubash\\niu.exe', kind: 'bash' };
  const env = backgroundShellEnv(niu, {
    env: { DSH_HOME: 'from-advanced', SHELL_JOB_FLAG: '1' },
    pathPrepend: ['C:\\tools\\bin'],
  }, {
    DSH_HOME: 'trusted-home',
    DSH_SHELL_SWITCH_SHELL: 'Niubash',
  });
  assert.equal(env.SHELL_JOB_FLAG, '1');
  assert.equal(env.DSH_HOME, 'trusted-home', 'the collected DSH snapshot wins last');
  assert.equal(env.DSH_SHELL_SWITCH_SHELL, 'Niubash');
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path');
  assert.ok(pathKey !== undefined, 'a PATH entry is present');
  const entries = env[pathKey].split(path.delimiter);
  assert.equal(entries[0], 'C:\\tools\\bin');
  assert.ok(entries.length > 3, 'the ambient PATH survives the prefix');

  const git = { path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', kind: 'bash' };
  const gitEnv = backgroundShellEnv(git, {}, {});
  const gitKey = Object.keys(gitEnv).find((key) => key.toLowerCase() === 'path');
  assert.ok(gitKey !== undefined, 'Git Bash gets a PATH entry');
  const gitEntries = gitEnv[gitKey].split(path.delimiter);
  assert.equal(gitEntries[0], 'C:\\Program Files\\Git\\usr\\bin');
  assert.equal(gitEntries[1], 'C:\\Program Files\\Git\\mingw64\\bin');
  assert.ok(gitEntries.length > 4, 'the ambient PATH survives the Git directories');
});

test('the shellEnv facts name the chosen shell and its executable path', () => {
  assert.deepEqual(shellSwitchEnvFacts(GIT_BASH), {
    DSH_SHELL_SWITCH_SHELL: 'git bash',
    DSH_SHELL_SWITCH_SHELL_PATH: GIT_BASH.path,
  });
  // A hand-made selection can carry only a path; the basename still names it.
  assert.equal(shellSwitchEnvFacts({ path: 'C:\\tools\\my-bash.exe' }).DSH_SHELL_SWITCH_SHELL, 'my-bash.exe');
  assert.deepEqual(shellSwitchEnvFacts(undefined), {}, 'nothing is declared until a shell resolves');
});

test('a stored config is normalized, capped and never trusted blindly', () => {
  const config = normalizeShellConfig({
    label: '  JDK 17 bash  ',
    hidden: 'yes', // not a boolean: ignored
    args: [' --noprofile ', '', 42, '--norc'],
    env: { GOOD: 'v', 'bad-key': 'x', '1BAD': 'y', 'OK_2': 7, __X: 'z' },
    pathPrepend: ['C:\\a', '  ', 'C:\\b'],
  });
  assert.equal(config.label, 'JDK 17 bash');
  assert.equal(config.hidden, false);
  assert.deepEqual(config.args, ['--noprofile', '--norc']);
  assert.deepEqual(Object.keys(config.env).sort(), ['GOOD', '__X']);
  assert.deepEqual(config.pathPrepend, ['C:\\a', 'C:\\b']);
  assert.equal(normalizeShellConfig({ args: Array.from({ length: 40 }, (_v, i) => `a${i}`) }).args.length, 16, 'args capped');
  assert.equal(isEmptyShellConfig({}), true);
  assert.equal(isEmptyShellConfig({ label: '' }), true);
  assert.equal(isEmptyShellConfig({ args: ['--x'] }), false);
});

test('a display label and the hidden flag reach the picker entry', () => {
  // Discovery applies the stored config to the entry it produces; the key it
  // stores under is the same one the executor looks up.
  const shell = { path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', distro: undefined };
  assert.equal(shellConfigKey(shell), 'c:\\program files\\git\\usr\\bin\\bash.exe#');
  assert.equal(shellConfigKey({ ...shell, distro: 'Ubuntu-24.04' }), 'c:\\program files\\git\\usr\\bin\\bash.exe#ubuntu-24.04');
});

// ---------------------------------------------------------------------------
// 4. The same matrix, against real shells on this machine.
// ---------------------------------------------------------------------------

/** Find a real shell for one dialect, or undefined when this machine has none. */
function realShell(family) {
  const isFile = (candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const isDir = (candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  };
  // Windows Store app execution aliases (the usual pwsh.exe location under
  // WindowsApps) make statSync throw EACCES even though the alias is runnable.
  // Treat an executable as present when either check succeeds.
  const isExecutable = (candidate) => {
    if (isFile(candidate)) return true;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  /** The first path `where`/`which` reports, if it can be run at all. */
  const onPath = (exe) => {
    try {
      const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [exe], {
        timeout: 5000,
        encoding: 'utf8',
        windowsHide: true,
      });
      return out.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0 && isExecutable(line));
    } catch {
      return undefined;
    }
  };
  if (family === 'niu') {
    const root = path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'embedded-niubash');
    let versions = [];
    try {
      versions = fs.readdirSync(root).filter((name) => isDir(path.join(root, name)));
    } catch {
      return undefined;
    }
    for (const version of versions) {
      for (const arch of fs.readdirSync(path.join(root, version))) {
        const exe = path.join(root, version, arch, process.platform === 'win32' ? 'niu.exe' : 'niu');
        if (isFile(exe)) return shellOf({ path: exe, id: 'embedded-niu', dialect: 'niu', label: 'embedded niu' });
      }
    }
    return undefined;
  }
  if (family === 'bash') {
    for (const candidate of [
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'usr', 'bin', 'bash.exe'),
      path.join(process.env.SystemDrive ?? 'C:', 'msys64', 'usr', 'bin', 'bash.exe'),
    ]) {
      if (isFile(candidate)) return shellOf({ path: candidate, id: 'git', label: 'git bash' });
    }
    const found = onPath('bash.exe');
    return found === undefined ? undefined : shellOf({ path: found, id: 'git', label: 'git bash' });
  }
  if (family === 'wsl') {
    const launcher = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
    if (!isFile(launcher)) return undefined;
    try {
      const out = execFileSync(launcher, ['-l', '-q'], { timeout: 8000, encoding: 'buffer', windowsHide: true });
      const text = out.includes(0) ? out.toString('utf16le') : out.toString('utf8');
      // A utility VM (`docker-desktop`) has no bash, which is exactly the case
      // the plugin's own detection filters out; take the first distro that can
      // actually run one.
      const distros = text
        .split(/\r?\n/)
        .map((line) => line.replace(/\0/g, '').trim())
        .filter((line) => line.length > 0 && !/^docker-desktop/i.test(line));
      for (const distro of distros) {
        try {
          execFileSync(launcher, ['-d', distro, '-e', 'bash', '-c', 'exit 0'], { timeout: 20000, windowsHide: true });
          return shellOf({ path: launcher, id: 'wsl', distro, label: `wsl ${distro}` });
        } catch {
          // no bash in this distro
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  if (family === 'powershell') {
    const legacy = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return isFile(legacy) ? shellOf({ path: legacy, kind: 'powershell', dialect: 'powershell', label: 'windows powershell' }) : undefined;
  }
  if (family === 'pwsh') {
    for (const candidate of [
      path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'pwsh.exe'),
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ]) {
      if (isFile(candidate)) return shellOf({ path: candidate, kind: 'powershell', dialect: 'powershell', label: 'pwsh' });
    }
    const found = onPath('pwsh.exe') ?? onPath('pwsh');
    return found === undefined ? undefined : shellOf({ path: found, kind: 'powershell', dialect: 'powershell', label: 'pwsh' });
  }
  return undefined;
}

/** Run one invocation and return its stdout, exactly as the plugin built it. */
function runInvocation(invocation) {
  const options = {
    timeout: 30000,
    windowsHide: true,
    encoding: 'utf8',
    cwd: process.cwd(),
    env: { ...process.env },
  };
  // PowerShell's argv bootstrap expects the base64 text itself on stdin; it
  // decodes the source inside the child. Passing the decoded bytes here would
  // feed the child a second time and fail inside FromBase64String.
  if (typeof invocation.stdin === 'string') options.input = invocation.stdin;
  return execFileSync(invocation.argv[0], invocation.argv.slice(1), options);
}

/** Run a body that needs real process spawning, skipping where that is denied. */
function withRealShell(family, body) {
  return (t) => {
    const shell = realShell(family);
    if (shell === undefined) return t.skip(`no ${family} on this machine`);
    try {
      return body(shell);
    } catch (error) {
      // A sandbox or a locked-down terminal can forbid spawning altogether;
      // that is an environment fact, not a shell-dialect failure.
      if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOENT') {
        return t.skip(`cannot spawn ${family} here: ${error.code}`);
      }
      throw error;
    }
  };
}

for (const family of ['niu', 'bash', 'wsl', 'pwsh', 'powershell']) {
  test(`real ${family}: the built argv actually runs a command`, withRealShell(family, (shell) => {
    // The same assertion in each dialect's own language: a bash one-liner means
    // nothing to PowerShell, and vice versa.
    // `-NoNewline` is PowerShell 6+, so the 5.1 branch has to settle for a
    // trailing newline and the comparison trims it.
    const printOk = isPowerShell(shell) ? "Write-Output 'dsh-ok'" : 'printf %s dsh-ok';
    // Foreground form first: it is what every `bash` call uses.
    const foreground = shellArgv(shell, printOk, { workdir: process.cwd() });
    assert.equal(runInvocation(foreground).trim(), 'dsh-ok', `${family}: foreground argv runs`);
    // Then the detached form the job manager uses (same argv shape here, the
    // difference is redirection, which the manager adds).
    const detached = shellArgv(shell, printOk, { workdir: process.cwd(), detached: true });
    assert.equal(runInvocation(detached).trim(), 'dsh-ok', `${family}: detached argv runs`);
  }));
}

test('real niu: the encoded command survives quotes, metacharacters and non-ASCII', withRealShell('niu', (shell) => {
  // Single quotes: the payload must arrive without a quoting layer touching it,
  // so the substitution stays literal instead of being expanded by the shell.
  const invocation = shellArgv(shell, "printf %s 'a b; $(echo c) 中'", { workdir: process.cwd() });
  assert.equal(runInvocation(invocation).trim(), 'a b; $(echo c) 中');
}));

test('real shell: an advanced environment variable is visible to the command', withRealShell('niu', (shell) => {
  const invocation = shellArgv(shell, 'printf %s "$DSH_MATRIX"', { workdir: process.cwd() });
  // The foreground executor merges the shell env into its spawn; doing the same
  // here proves the value the config produces is the value the command sees.
  const options = {
    timeout: 30000,
    windowsHide: true,
    encoding: 'utf8',
    env: shellEnv(shell, { env: { DSH_MATRIX: 'from-advanced' } }, process.env),
  };
  assert.equal(execFileSync(invocation.argv[0], invocation.argv.slice(1), options).trim(), 'from-advanced');
}));

test('niuCommand is the same call shellArgv makes for the embedded shell', () => {
  assert.deepEqual(
    shellArgv(EMBEDDED, 'echo hi', { niuExe: EMBEDDED.path }).argv,
    niuCommand(EMBEDDED.path, 'echo hi'),
  );
});
