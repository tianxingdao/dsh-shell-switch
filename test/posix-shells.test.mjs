// POSIX (Linux/macOS) shell discovery and classification.
//
// The discovery loop takes its filesystem and environment as options, so the
// whole matrix runs on every CI host — including Windows, where a Linux PATH
// and a `/bin/sh -> dash` symlink can be described without creating either.

import assert from 'node:assert/strict';
import test from 'node:test';

import { FAMILY_RANK, classifyPosixBinary, orderShells, posixShells } from '../posix-shells.js';
import { isCygwinFamily, isNiu, isPowerShell, shellArgv } from '../argv.js';

/** A filesystem stub from `{ path: { real?, executable? } }`. */
function fakeFs(files) {
  return {
    existsSync: (file) => Object.hasOwn(files, file),
    isFile: (file) => Object.hasOwn(files, file),
    isExecutable: (file) => Object.hasOwn(files, file) && files[file].executable !== false,
    realpathSync: (file) => files[file]?.real ?? file,
  };
}

/** Discover with `fakeFs` + a Linux-style environment. */
function discover(files, env = {}) {
  return posixShells({
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/me', ...env },
    delimiter: ':',
    ...fakeFs(files),
  });
}

test('classifyPosixBinary maps every known shell name to its dialect', () => {
  assert.equal(classifyPosixBinary('bash').family, 'bash');
  assert.equal(classifyPosixBinary('zsh').kind, 'bash');
  assert.equal(classifyPosixBinary('zsh').family, 'zsh');
  assert.equal(classifyPosixBinary('mksh').family, 'ksh');
  assert.equal(classifyPosixBinary('dash').kind, 'posix');
  assert.equal(classifyPosixBinary('ash').kind, 'posix');
  assert.equal(classifyPosixBinary('sh').kind, 'posix');
  assert.equal(classifyPosixBinary('sh.pwsh'), undefined);
  assert.equal(classifyPosixBinary('pwsh').kind, 'powershell');
  assert.equal(classifyPosixBinary('pwsh').dialect, 'powershell');
  assert.equal(classifyPosixBinary('pwsh.exe').family, 'powershell');
  // fish / Nushell are selectable, with a per-shell syntax tag (model gets a syntax note).
  assert.equal(classifyPosixBinary('fish').compatible, true);
  assert.equal(classifyPosixBinary('fish').native, false);
  assert.equal(classifyPosixBinary('fish').kind, 'fish');
  assert.equal(classifyPosixBinary('fish').family, 'fish');
  assert.match(classifyPosixBinary('fish').label, /按 fish 语法/);
  assert.match(classifyPosixBinary('fish').note, /按 fish 语法/);
  assert.equal(classifyPosixBinary('nu').compatible, true);
  assert.equal(classifyPosixBinary('nu').native, false);
  assert.match(classifyPosixBinary('nu').label, /按 Nushell 语法/);
  assert.equal(classifyPosixBinary('tcsh'), undefined);
  // The discovery loop prefers bash over zsh over ksh over plain sh.
  assert.ok(FAMILY_RANK.bash < FAMILY_RANK.zsh);
  assert.ok(FAMILY_RANK.zsh < FAMILY_RANK.ksh);
  assert.ok(FAMILY_RANK.ksh < FAMILY_RANK.posix);
  // Non-native dialects rank after the native families.
  assert.ok(FAMILY_RANK.posix < FAMILY_RANK.powershell);
  assert.ok(FAMILY_RANK.powershell < FAMILY_RANK.fish);
  assert.ok(FAMILY_RANK.fish < FAMILY_RANK.cmd);
  assert.ok(FAMILY_RANK.cmd < FAMILY_RANK.nu);
});

test('a typical Linux host lists bash, zsh and dash; fish is selectable as non-native', () => {
  const files = {
    '/usr/local/bin/bash': {},
    '/usr/bin/bash': {},
    '/usr/bin/zsh': {},
    '/usr/bin/dash': {},
    '/bin/sh': { real: '/usr/bin/dash' },
    '/usr/bin/fish': {},
  };
  const shells = discover(files, { SHELL: '/usr/bin/bash' });
  const ids = shells.map((shell) => shell.id);
  assert.deepEqual(ids.slice(0, 2), ['bash', 'bash'], 'both bash installs first');
  assert.ok(ids.includes('zsh'));
  assert.equal(ids.filter((id) => id === 'dash').length, 1, 'the /bin/sh symlink is the same dash row');
  assert.equal(ids.filter((id) => id === 'posix-sh').length, 0, 'sh did not add a second row for the dash target');
  const fish = shells.find((shell) => shell.id === 'fish');
  assert.equal(fish.compatible, true, 'fish is selectable');
  assert.equal(fish.native, false, 'fish is non-native support');
  assert.match(fish.label, /按 fish 语法/);
  assert.match(fish.note, /按 fish 语法/);
  // Two bash installs are distinguishable in the picker.
  const bashes = shells.filter((shell) => shell.id === 'bash');
  assert.ok(bashes.every((shell) => /^Bash · \/usr\//.test(shell.label)));
  assert.notEqual(bashes[0].label, bashes[1].label);
  // The shell $SHELL names is marked as the login preference.
  const login = shells.find((shell) => shell.login === true);
  assert.ok(login !== undefined);
  assert.equal(login.path, '/usr/bin/bash');
});

test('$SHELL decides the auto preference when the login shell is supported', () => {
  const files = { '/bin/bash': {}, '/bin/zsh': {} };
  const zshLogin = discover(files, { PATH: '/bin', SHELL: '/bin/zsh' });
  assert.equal(zshLogin[0].id, 'zsh', 'zsh login shell ranks before bash');
  assert.equal(zshLogin[0].login, true);
  const bashLogin = discover(files, { PATH: '/bin', SHELL: '/bin/bash' });
  assert.equal(bashLogin[0].id, 'bash');
});

test('a minimal host with only sh (symlinked to dash) still yields a usable shell', () => {
  const shells = discover({ '/usr/bin/dash': {}, '/bin/sh': { real: '/usr/bin/dash' } }, { PATH: '/bin', SHELL: '/bin/sh' });
  assert.equal(shells.length, 1);
  assert.equal(shells[0].id, 'dash');
  assert.equal(shells[0].kind, 'posix');
  assert.equal(shells[0].compatible, true);
  assert.equal(shells[0].path, '/usr/bin/dash');
  assert.match(shells[0].note, /POSIX/);
});

test('Alpine-style BusyBox keeps the applet symlink path, never /bin/busybox', () => {
  const files = {
    '/bin/busybox': {},
    '/bin/ash': { real: '/bin/busybox' },
    '/bin/sh': { real: '/bin/busybox' },
  };
  const shells = discover(files, { PATH: '/bin', SHELL: '/bin/sh' });
  assert.equal(shells.length, 1, 'ash and sh are one BusyBox entry');
  const [shell] = shells;
  assert.equal(shell.id, 'busybox-sh');
  assert.equal(shell.kind, 'posix');
  assert.equal(shell.compatible, true);
  assert.equal(shell.keepPath, true);
  assert.equal(shell.path, '/bin/ash', 'argv[0] must name the applet, not busybox');
  assert.notEqual(shell.path, '/bin/busybox');
  assert.equal(shell.login, true);
});

test('/bin/sh pointing at bash is the bash install, not a second POSIX row', () => {
  const files = { '/usr/bin/bash': {}, '/bin/sh': { real: '/usr/bin/bash' } };
  const shells = discover(files, { PATH: '/bin' });
  assert.deepEqual(shells.map((shell) => shell.id), ['bash']);
});

test('non-executable and unknown binaries are not offered', () => {
  const files = {
    '/usr/bin/bash': { executable: false },
    '/usr/bin/zsh': {},
    '/usr/bin/tcsh': {},
  };
  const shells = discover(files, { PATH: '/usr/bin' });
  assert.deepEqual(shells.map((shell) => shell.id), ['zsh']);
});

test('PowerShell 7 on PATH is detected for its own group', () => {
  const shells = discover({ '/usr/bin/pwsh': {} }, { PATH: '/usr/bin' });
  assert.equal(shells.length, 1);
  assert.equal(shells[0].kind, 'powershell');
  assert.equal(shells[0].dialect, 'powershell');
  assert.equal(shells[0].compatible, true);
  assert.equal(isPowerShell(shells[0]), true);
});

test('well-known bin directories are probed when PATH is thin', () => {
  const files = { '/usr/bin/zsh': {}, '/bin/bash': {} };
  const shells = discover(files, { PATH: '' });
  assert.deepEqual(shells.map((shell) => shell.id).sort(), ['bash', 'zsh']);
  assert.ok(shells.every((shell) => shell.source === 'well-known'));
});

test('POSIX shells run through the plain `-c` argv shape, with self-redirect', () => {
  const files = { '/usr/bin/zsh': {}, '/usr/bin/sh': {} };
  const shells = discover(files, { PATH: '/usr/bin' });
  for (const shell of shells) {
    const invocation = shellArgv(shell, 'printf %s ok', { detached: true });
    assert.deepEqual(invocation.argv, [shell.path, '-c', 'printf %s ok']);
    assert.equal(invocation.dialect, 'bash');
    assert.equal(invocation.selfRedirect, true);
    assert.equal(invocation.extraPath, undefined);
    assert.equal(isPowerShell(shell), false);
    assert.equal(isNiu(shell), false);
    assert.equal(isCygwinFamily(shell), false);
  }
});

test('orderShells puts the login shell first, then bash, zsh, ksh, POSIX sh, and non-native last', () => {
  const base = [
    { path: '/usr/bin/fish', id: 'fish', kind: 'fish', family: 'fish', compatible: true, native: false, label: 'fish（按 fish 语法）' },
    { path: '/usr/bin/dash', id: 'dash', kind: 'posix', family: 'posix', compatible: true, label: 'dash（POSIX sh）' },
    { path: '/usr/bin/zsh', id: 'zsh', kind: 'bash', family: 'zsh', compatible: true, label: 'Zsh' },
    { path: '/usr/bin/bash', id: 'bash', kind: 'bash', family: 'bash', compatible: true, label: 'Bash' },
  ];
  const ordered = orderShells([...base]);
  assert.deepEqual(ordered.map((shell) => shell.id), ['bash', 'zsh', 'dash', 'fish']);
  assert.equal(ordered.find((shell) => shell.compatible === true).id, 'bash', 'auto picks the first compatible native entry');

  const zshLogin = orderShells(base.map((shell) => (shell.id === 'zsh' ? { ...shell, login: true } : { ...shell })));
  assert.equal(zshLogin[0].id, 'zsh', '$SHELL wins over the bash-first ranking');
});

test('orderShells keeps the Windows tier order: embedded, native bash, WSL, PowerShell', () => {
  const shells = [
    { path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', id: 'powershell', kind: 'powershell', dialect: 'powershell', compatible: true, label: 'Windows PowerShell 5.1' },
    { path: 'C:\\Windows\\System32\\wsl.exe', id: 'wsl', kind: 'bash', compatible: true, label: 'WSL bash' },
    { path: 'C:\\Program Files\\Git\\bin\\bash.exe', id: 'git-bash', kind: 'bash', compatible: true, label: 'Git Bash' },
    { path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', id: 'git-bash', kind: 'bash', compatible: true, label: 'Git Bash' },
    { path: 'C:\\Users\\x\\.dsh\\embedded-niubash\\v1.5.8\\niu.exe', id: 'embedded-niu', kind: 'bash', dialect: 'niu', compatible: true, label: '内置 Niubash 1.5.8' },
    { path: 'C:\\Windows\\System32\\cmd.exe', id: 'cmd', kind: 'cmd', family: 'cmd', compatible: true, native: false, label: 'cmd.exe（按 cmd 语法）' },
  ];
  const ordered = orderShells(shells);
  assert.equal(ordered[0].id, 'embedded-niu');
  assert.equal(ordered[1].path, 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', 'usr\\bin bash precedes the bin shim');
  assert.equal(ordered[2].path, 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.equal(ordered[3].id, 'wsl');
  assert.equal(ordered[4].id, 'powershell');
  assert.equal(ordered[5].id, 'cmd', 'non-native cmd.exe ranks after the native shells');
});
