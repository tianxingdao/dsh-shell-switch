/**
 * Preflight diagnostics for manually entered shell paths and working
 * directories. These checks run before any spawn, so their messages are what
 * the model and the Settings page actually show when a path is wrong.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  diagnoseShellPath,
  diagnoseWorkdir,
  expandShellPath,
  formatCheckedPaths,
  hasPathVariable,
} from '../preflight.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-switch-preflight-'));
after(() => {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

const win32 = process.platform === 'win32';

test('variable expansion and checked-location formatting are diagnostic only', () => {
  assert.equal(expandShellPath('no-vars', { env: {} }), undefined);
  assert.equal(expandShellPath('%SW_TEST_DIR%\\bin\\bash.exe', {
    platform: 'win32',
    env: { SW_TEST_DIR: 'C:\\tools' },
  }), 'C:\\tools\\bin\\bash.exe');
  assert.equal(expandShellPath('$SW_TEST_DIR/bin/bash', {
    platform: 'linux',
    env: { SW_TEST_DIR: '/opt/tools' },
  }), '/opt/tools/bin/bash');
  assert.equal(expandShellPath('~/bash', {
    platform: 'linux',
    homedir: '/home/u',
    env: {},
  }), '/home/u/bash');
  assert.equal(hasPathVariable('%USERPROFILE%\\bash.exe'), true);
  assert.equal(hasPathVariable('~/bin/bash'), true);
  assert.equal(hasPathVariable('C:\\Git\\bin\\bash.exe'), false);
  assert.equal(formatCheckedPaths(['C:\\a', 'C:\\a', 'C:\\a.exe']), '已检查：C:\\a、C:\\a.exe');
});

test('a missing shell path names the path and every checked location', () => {
  const missing = path.join(tempRoot, 'missing', 'bash.exe');
  const diagnosis = diagnoseShellPath(missing);
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'not-found');
  assert.match(diagnosis.message, /路径不存在/);
  assert.ok(diagnosis.message.includes(missing), 'the missing path is named');
  assert.match(diagnosis.message, /已检查：/);
  assert.deepEqual(diagnosis.checked, [missing]);
});

test('a bare shell name asks for a full path instead of pretending it checked the filesystem', () => {
  const diagnosis = diagnoseShellPath('definitely-not-a-shell-dsh');
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'not-found');
  assert.match(diagnosis.message, /完整路径/);
  assert.match(diagnosis.message, /已检查：/);
});

test('a directory is rejected as a folder, not probed as a shell', () => {
  const directory = path.join(tempRoot, 'folder-named-bash');
  fs.mkdirSync(directory, { recursive: true });
  const diagnosis = diagnoseShellPath(directory);
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'directory');
  assert.match(diagnosis.message, /文件夹/);
  assert.ok(diagnosis.message.includes(directory));
});

test('an unexpanded variable is reported with the expanded path suggestion', () => {
  const expandedDir = path.join(tempRoot, 'env-bin');
  fs.mkdirSync(expandedDir, { recursive: true });
  const expandedFile = path.join(expandedDir, 'bash.exe');
  fs.writeFileSync(expandedFile, 'placeholder');
  const raw = path.join('%DSH_SW_TEST_ROOT%', 'env-bin', 'bash.exe');
  const diagnosis = diagnoseShellPath(raw, {
    env: { ...process.env, DSH_SW_TEST_ROOT: tempRoot },
  });
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'unexpanded-variable');
  assert.match(diagnosis.message, /未展开的变量或 ~/);
  assert.ok(diagnosis.message.includes(expandedFile), 'the expanded path is suggested');
  assert.match(diagnosis.message, /是文件/);
  assert.match(diagnosis.message, /已检查：/);
});

test('a tilde path is suggested with the home directory but never silently accepted', () => {
  const home = path.join(tempRoot, 'home');
  const diagnosis = diagnoseShellPath('~/dsh-shell-switch-no-such-bash', { homedir: home });
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'unexpanded-variable');
  assert.ok(diagnosis.message.includes(path.join(home, 'dsh-shell-switch-no-such-bash')));
});

test('an existing regular file is accepted, and POSIX rejects a non-executable one', { skip: win32 }, () => {
  const executable = path.join(tempRoot, 'runnable-bash');
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const good = diagnoseShellPath(executable);
  assert.equal(good.ok, true);
  assert.equal(good.path, fs.realpathSync(executable));

  const notExecutable = path.join(tempRoot, 'not-runnable-bash');
  fs.writeFileSync(notExecutable, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  const bad = diagnoseShellPath(notExecutable);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'not-executable');
  assert.match(bad.message, /执行权限/);
});

test('Windows accepts a shell path copied without its .exe extension', { skip: !win32 }, () => {
  const directory = path.join(tempRoot, 'tools');
  fs.mkdirSync(directory, { recursive: true });
  const exe = path.join(directory, 'bash.exe');
  fs.writeFileSync(exe, 'placeholder');
  const diagnosis = diagnoseShellPath(path.join(directory, 'bash'));
  assert.equal(diagnosis.ok, true);
  assert.equal(diagnosis.path.toLowerCase(), fs.realpathSync.native(exe).toLowerCase());
});

test('a valid working directory resolves relative paths and keeps its absolute form', () => {
  const work = path.join(tempRoot, 'work', 'sub');
  fs.mkdirSync(work, { recursive: true });
  const diagnosis = diagnoseWorkdir('work/sub', { cwd: tempRoot, shellLabel: '测试 Shell' });
  assert.equal(diagnosis.ok, true);
  assert.equal(diagnosis.cwd, work);
  assert.deepEqual(diagnosis.checked, ['work/sub', work]);
});

test('a missing working directory fails before spawn and names the current shell', () => {
  const missing = path.join(tempRoot, 'missing-workdir');
  const diagnosis = diagnoseWorkdir(missing, { shellLabel: '内置 Niubash 1.5.8' });
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'not-found');
  assert.match(diagnosis.message, /工作目录不可用/);
  assert.match(diagnosis.message, /当前 shell：内置 Niubash 1\.5\.8/);
  assert.match(diagnosis.message, /目录不存在/);
  assert.ok(diagnosis.message.includes(missing));
  assert.match(diagnosis.message, /已检查：/);
});

test('a file used as a working directory is rejected as not a directory', () => {
  const file = path.join(tempRoot, 'not-a-directory.txt');
  fs.writeFileSync(file, 'x');
  const diagnosis = diagnoseWorkdir(file);
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'not-directory');
  assert.match(diagnosis.message, /路径不是文件夹/);
  assert.match(diagnosis.message, /这是一个文件/);
});

test('an unexpanded variable in a working directory suggests the resolved target', () => {
  const work = path.join(tempRoot, 'work', 'sub');
  fs.mkdirSync(work, { recursive: true });
  const raw = path.join('%DSH_SW_WORK_ROOT%', 'work', 'sub');
  const diagnosis = diagnoseWorkdir(raw, {
    env: { ...process.env, DSH_SW_WORK_ROOT: tempRoot },
  });
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'unexpanded-variable');
  assert.match(diagnosis.message, /未展开的变量或 ~/);
  assert.ok(diagnosis.message.includes(work));
  assert.match(diagnosis.message, /请直接填写该路径/);
});

test('surrounding whitespace in a working directory is diagnosed with the trimmed target', () => {
  const work = path.join(tempRoot, 'work', 'sub');
  const diagnosis = diagnoseWorkdir(`  ${work}  `, { cwd: tempRoot });
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'not-found');
  assert.match(diagnosis.message, /首尾有空白/);
  assert.ok(diagnosis.message.includes(work));
});

test('a POSIX-style path under WSL gets a Windows-host-path hint', () => {
  const diagnosis = diagnoseWorkdir('/home/nobody/dsh-no-such-workdir', {
    platform: 'win32',
    cwd: 'C:\\work',
    isWsl: true,
    shellLabel: 'WSL · Ubuntu',
  });
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'not-found');
  assert.match(diagnosis.message, /WSL 内部路径/);
  assert.match(diagnosis.message, /Windows 路径/);
});
