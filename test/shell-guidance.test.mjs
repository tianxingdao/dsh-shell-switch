// Model-facing dialect guidance for the shared shell tools.
//
// The guidance text depends only on the dialect, so it is asserted directly
// and without a host: no DSH, filesystem or shell is involved.

import assert from 'node:assert/strict';
import test from 'node:test';

import { DIALECT_SECTION_NAME, shellGuidance } from '../shell-guidance.js';

test('plain bash-family shells need no extra note (tool description applies)', () => {
  for (const shell of [
    { id: 'bash', kind: 'bash', family: 'bash', compatible: true, path: '/usr/bin/bash' },
    { id: 'git-bash', kind: 'bash', compatible: true, path: 'C:/Program Files/Git/bin/bash.exe' },
    { id: 'embedded-niu', kind: 'bash', compatible: true },
    { id: 'wsl', kind: 'bash', compatible: true, path: 'wsl.exe' },
    { id: 'custom', kind: 'bash', compatible: true, path: '/usr/local/bin/bash' },
  ]) {
    assert.equal(shellGuidance(shell), '', `expected no guidance for ${String(shell.id)}`);
  }
});

test('missing, non-object and unusable shells produce no guidance', () => {
  assert.equal(shellGuidance(undefined), '');
  assert.equal(shellGuidance(null), '');
  assert.equal(shellGuidance('zsh'), '');
  // A WSL distro with no bash is detected but not usable, so no note either.
  assert.equal(shellGuidance({ id: 'wsl', compatible: false, path: 'wsl.exe' }), '');
});

test('zsh guidance covers globs, arrays, zshrc and recovery', () => {
  const text = shellGuidance({ id: 'zsh', kind: 'bash', family: 'zsh', compatible: true, path: '/usr/bin/zsh', version: '5.9' });
  assert.match(text, /runs commands with zsh, not bash/);
  assert.match(text, /no matches found/);
  assert.match(text, /1-indexed/);
  assert.match(text, /readarray/);
  assert.match(text, /~\/\.zshrc/);
  assert.match(text, /instead of retrying/);
  assert.ok(!text.includes('POSIX shell (dash'), 'zsh note must not be the POSIX note');
});

test('ksh guidance names ksh and the missing bash builtins', () => {
  const text = shellGuidance({ id: 'ksh', kind: 'bash', family: 'ksh', compatible: true, path: '/usr/bin/ksh' });
  assert.match(text, /runs commands with ksh, not bash/);
  assert.match(text, /readarray/);
  assert.match(text, /source/);
  assert.match(text, /typeset/);
});

test('POSIX sh guidance states the bashisms that fail and how to recover', () => {
  for (const shell of [
    { id: 'dash', kind: 'bash', family: 'posix', compatible: true, path: '/usr/bin/dash' },
    { id: 'sh', kind: 'bash', family: 'posix', compatible: true, path: '/bin/sh' },
    { id: 'ash', kind: 'bash', family: 'posix', compatible: true, path: '/tmp/ash' },
  ]) {
    const text = shellGuidance(shell);
    assert.match(text, /POSIX shell \(dash, ash or BusyBox sh\)/);
    assert.match(text, /\[\[ \]\]/);
    assert.match(text, /pipefail/);
    assert.match(text, /Bad substitution/);
    assert.match(text, /BusyBox/);
  }
});

test('Windows PowerShell 5.1 is detected by id, path or version; pwsh 7 is not', () => {
  const byId = shellGuidance({ id: 'powershell', kind: 'powershell', path: 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe' });
  assert.match(byId, /Windows PowerShell 5\.1/);
  assert.match(byId, /&&/);

  const byPath = shellGuidance({ id: 'custom-pwsh', kind: 'powershell', compatible: true, path: 'D:/tools/WindowsPowerShell/v1.0/powershell.exe' });
  assert.equal(byPath, byId, 'path detection must yield the same stable text');

  const byVersion = shellGuidance({ id: 'custom-pwsh', kind: 'powershell', compatible: true, path: 'D:/tools/powershell.exe', version: '5.1.19041.1' });
  assert.equal(byVersion, byId, 'version detection must yield the same stable text');

  for (const pwsh of [
    { id: 'pwsh', kind: 'powershell', path: 'C:/Program Files/PowerShell/7/pwsh.exe', version: '7.4.6' },
    { id: 'custom-pwsh', kind: 'powershell', compatible: true, path: '/usr/bin/pwsh', version: '7.4.6' },
    { id: 'custom-pwsh', kind: 'powershell', compatible: true, path: '/tmp/pwsh', version: '6.2.7' },
    // A non-PowerShell shell with a 5.x version string is not PowerShell at all.
    { id: 'dash', kind: 'bash', family: 'posix', compatible: true, path: '/usr/bin/dash', version: '5.0' },
  ]) {
    assert.notEqual(shellGuidance(pwsh), byId, `expected no legacy PowerShell note for ${String(pwsh.path)}`);
  }
  assert.equal(shellGuidance({ id: 'pwsh', kind: 'powershell', path: '/usr/bin/pwsh', version: '7.4.6' }), '');
});

test('guidance is stable across paths and versions so the prompt does not churn', () => {
  const a = shellGuidance({ id: 'zsh', kind: 'bash', family: 'zsh', label: 'Zsh', path: '/usr/bin/zsh', version: '5.9' });
  const b = shellGuidance({ id: 'custom', kind: 'bash', family: 'zsh', label: 'my zsh', path: '/opt/zsh/bin/zsh', version: '5.8.1' });
  assert.equal(a, b);
  const c = shellGuidance({ id: 'dash', kind: 'bash', family: 'posix', label: 'dash', path: '/usr/bin/dash' });
  const d = shellGuidance({ id: 'sh', kind: 'bash', family: 'posix', label: 'sh', path: '/bin/sh' });
  assert.equal(c, d);
  // Non-native shells get their dialect note, stable across installs.
  const e = shellGuidance({ id: 'fish', kind: 'fish', family: 'fish', compatible: true, native: false, path: '/usr/bin/fish', version: '3.7.0' });
  const f = shellGuidance({ id: 'custom', kind: 'fish', family: 'fish', compatible: true, native: false, path: '/opt/fish/bin/fish', version: '3.6.4' });
  assert.equal(e, f);
  assert.match(e, /best-effort/);
});

test('fish guidance calls out the syntax difference and lists fish syntax details', () => {
  const text = shellGuidance({ id: 'fish', kind: 'fish', family: 'fish', compatible: true, native: false, path: '/usr/bin/fish', version: '3.7.0' });
  assert.match(text, /runs commands with fish, not bash/);
  assert.match(text, /syntax differs from bash/);
  assert.match(text, /set -gx NAME value/);
  assert.match(text, /\$status/);
  assert.match(text, /function name; \.\.\.; end/);
  assert.match(text, /\$argv\[1\]/);
  assert.match(text, /instead of retrying/);
});

test('cmd.exe guidance calls out the syntax difference and lists cmd syntax details', () => {
  const text = shellGuidance({ id: 'cmd', kind: 'cmd', family: 'cmd', compatible: true, native: false, path: 'C:/Windows/System32/cmd.exe' });
  assert.match(text, /runs commands with cmd\.exe, not bash/);
  assert.match(text, /syntax differs from bash/);
  assert.match(text, /%NAME%/);
  assert.match(text, /%ERRORLEVEL%/);
  assert.match(text, /is not recognized/);
  assert.match(text, /instead of retrying/);
});

test('Nushell guidance calls out the syntax difference and lists nu syntax details', () => {
  const text = shellGuidance({ id: 'nushell', kind: 'nu', family: 'nu', compatible: true, native: false, path: 'C:/tools/nu.exe' });
  assert.match(text, /runs commands with Nushell, not bash/);
  assert.match(text, /syntax differs from bash/);
  assert.match(text, /\$env\.NAME/);
  assert.match(text, /\^program/);
  assert.match(text, /instead of retrying/);
});

test('the section name stays within the tool section convention', () => {
  assert.equal(DIALECT_SECTION_NAME, 'tool:shell-switch-dialect');
});
