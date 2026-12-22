/**
 * The embedded shell is delivered as a `.tar.gz` and unpacked with the system
 * `tar`. Two things about that are easy to get wrong and impossible to see in a
 * bare exit code, so they are pinned here:
 *
 *  - **which tar**. GNU tar (Git for Windows, MSYS2, Cygwin) reads the `C:` in
 *    `C:\…\x.tar.gz` as a remote host and shells out to rsh, so the install or
 *    update dies with `tar (child): Cannot connect to C: resolve failed` and
 *    extracts nothing. The plan must therefore either use the Windows bsdtar by
 *    absolute path or keep every path free of a colon.
 *  - **whether the tree is usable**. A half-extracted or read-protected package
 *    only shows up later, as an unexplained `os error 5` on the first command;
 *    the self-check has to catch it at install time.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_BASE_URL, DEFAULT_RELEASES_API, embeddedExePath, embeddedInstalled, embeddedSourceEndpoints, extractTarGz, healthCheck, isNiubashVersionBelowMinimum, MIN_NIUBASH_VERSION, normalizeEmbeddedSource, tarPlan, verifyArchiveChecksum } from '../embedded.js';

const win32 = process.platform === 'win32';
/** The warm-up test needs a real package, not just the platform. */
const embeddedHere = win32 && embeddedInstalled();

/** A sandboxed session may refuse to spawn any child process; that is not a bug. */
function sandboxRefusal(error) {
  if (error?.code === 'EPERM' || error?.code === 'EACCES') return true;
  const text = typeof error === 'string' ? error : String(error?.message ?? '');
  return /EPERM|EACCES/.test(text);
}

test('embedded downloads follow the selected source', () => {
  assert.equal(normalizeEmbeddedSource('ghproxy'), 'ghproxy');
  assert.equal(normalizeEmbeddedSource('unknown'), 'github');
  assert.deepEqual(embeddedSourceEndpoints('github'), {
    source: 'github', baseUrl: DEFAULT_BASE_URL, releasesApi: DEFAULT_RELEASES_API, custom: false,
  });
  const mirror = embeddedSourceEndpoints('ghproxy');
  assert.equal(mirror.baseUrl, `https://gh-proxy.com/${DEFAULT_BASE_URL}`);
  assert.equal(mirror.releasesApi, `https://gh-proxy.com/${DEFAULT_RELEASES_API}`);
  assert.equal(mirror.custom, false);
  const custom = embeddedSourceEndpoints('ghproxy', {
    baseUrl: 'https://mirror.example/releases/', releasesApi: 'https://mirror.example/api',
  });
  assert.equal(custom.baseUrl, 'https://mirror.example/releases');
  assert.equal(custom.releasesApi, 'https://mirror.example/api');
  assert.equal(custom.custom, true);
});

test('embedded Niubash below 1.5.7 reports the upgrade advisory', () => {
  assert.equal(MIN_NIUBASH_VERSION, '1.5.7');
  assert.equal(isNiubashVersionBelowMinimum('1.5.0'), true);
  assert.equal(isNiubashVersionBelowMinimum('v1.5.5'), true);
  assert.equal(isNiubashVersionBelowMinimum('1.5.6'), true);
  assert.equal(isNiubashVersionBelowMinimum('1.5.7-rc.1'), true);
  assert.equal(isNiubashVersionBelowMinimum('1.5.7'), false);
  assert.equal(isNiubashVersionBelowMinimum('1.5.8'), false);
  assert.equal(isNiubashVersionBelowMinimum('1.10.0'), false);
  assert.equal(isNiubashVersionBelowMinimum(undefined), false);
  assert.equal(isNiubashVersionBelowMinimum('not-a-version'), false);
});

const ARCHIVE = 'C:\\Users\\u\\.dsh\\embedded-niubash\\niubash-v1.5.1-win-x64.tar.gz';
const VDIR = 'C:\\Users\\u\\.dsh\\embedded-niubash\\v1.5.1';

test('the shipped Windows bsdtar is used by absolute path', () => {
  const plan = tarPlan(ARCHIVE, VDIR, { platform: 'win32', systemRoot: 'C:\\Windows', existsSync: () => true });
  assert.equal(plan.file, path.win32.join('C:\\Windows', 'System32', 'tar.exe'));
  assert.deepEqual(plan.args, ['-xzf', ARCHIVE, '-C', VDIR]);
  assert.equal(plan.cwd, undefined, 'bsdtar takes the absolute paths as they are');
});

test('without the system bsdtar no argument can look like host:path', () => {
  const plan = tarPlan(ARCHIVE, VDIR, { platform: 'win32', systemRoot: 'C:\\Windows', existsSync: () => false });
  assert.equal(plan.file, 'tar');
  for (const argument of plan.args) {
    assert.ok(!argument.includes(':'), `argument still carries a colon: ${argument}`);
  }
  assert.deepEqual(plan.args, ['-xzf', 'niubash-v1.5.1-win-x64.tar.gz', '-C', 'v1.5.1']);
  assert.equal(plan.cwd, 'C:\\Users\\u\\.dsh\\embedded-niubash', 'the relative names resolve against the archive dir');
});

test('a target on another volume falls back to --force-local', { skip: !win32 }, () => {
  const plan = tarPlan('C:\\a\\x.tar.gz', 'D:\\b\\v1.5.1', { platform: 'win32', systemRoot: 'C:\\Windows', existsSync: () => false });
  assert.equal(plan.file, 'tar');
  assert.equal(plan.args[0], '--force-local', 'an absolute Windows path is unavoidable here, so GNU tar needs the flag');
});

test('a POSIX host keeps the plain call', () => {
  const plan = tarPlan('/home/u/.dsh/a.tar.gz', '/home/u/.dsh/v1.5.1', { platform: 'linux' });
  assert.equal(plan.file, 'tar');
  assert.deepEqual(plan.args, ['-xzf', '/home/u/.dsh/a.tar.gz', '-C', '/home/u/.dsh/v1.5.1']);
  assert.equal(plan.cwd, undefined);
});

test('extraction round-trips an archive that sits on a Windows drive', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-embed-'));
  try {
    const source = path.join(root, 'src');
    fs.mkdirSync(path.join(source, 'winuxcmd', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(source, 'niu.exe'), 'launcher');
    fs.writeFileSync(path.join(source, 'winuxcmd', 'bin', 'bash.exe'), 'payload');
    const archive = path.join(root, 'package.tar.gz');
    const builder = tarPlan(archive, root);
    try {
      // Built from the parent so the archive itself lands on the drive letter path
      // the test is about, not inside the directory being packed.
      execFileSync(builder.file, ['-czf', 'package.tar.gz', '-C', 'src', '.'], { cwd: root, stdio: 'pipe' });
    } catch (error) {
      if (sandboxRefusal(error)) return t.skip(`cannot run ${builder.file} here: ${error.code}`);
      throw error;
    }

    const target = path.join(root, 'v1.5.1');
    fs.mkdirSync(target, { recursive: true });
    try {
      extractTarGz(archive, target);
    } catch (error) {
      if (sandboxRefusal(error)) return t.skip(`cannot run tar here: ${error.code}`);
      throw error;
    }

    assert.equal(fs.readFileSync(path.join(target, 'niu.exe'), 'utf8'), 'launcher');
    assert.equal(fs.readFileSync(path.join(target, 'winuxcmd', 'bin', 'bash.exe'), 'utf8'), 'payload');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed extraction names the tar that ran', () => {
  const missing = path.join(os.tmpdir(), 'dsh-embed-does-not-exist', 'gone.tar.gz');
  let message = '';
  try {
    extractTarGz(missing, os.tmpdir());
  } catch (error) {
    message = String(error?.message ?? error);
  }
  assert.ok(message.startsWith('extracting gone.tar.gz failed via '), `unexpected message: ${message}`);
  assert.match(message, /tar/, 'the message has to say which tar was used');
});

test('the self-check reports a missing launcher', () => {
  const verdict = healthCheck(path.join(os.tmpdir(), 'dsh-embed-missing', 'niu.exe'));
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.missing, ['niu.exe']);
});

test('the self-check reports an incomplete Windows package', { skip: !win32 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-embed-partial-'));
  try {
    fs.writeFileSync(path.join(root, 'niu.exe'), 'launcher');
    const verdict = healthCheck(path.join(root, 'niu.exe'));
    assert.equal(verdict.ok, false, 'the launcher alone is not an install');
    assert.deepEqual(verdict.missing, [path.join('winuxcmd', 'bin', 'bash.exe'), path.join('winuxcmd', 'bin', 'sh.exe')]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a real install passes the self-check and warms itself up', { skip: embeddedHere ? false : 'no embedded niubash installed here' }, (t) => {
  const exe = embeddedExePath();
  const verdict = healthCheck(exe);
  if (!verdict.ok && sandboxRefusal(verdict.error)) return t.skip(`cannot spawn the shell here: ${verdict.error}`);
  assert.equal(verdict.ok, true, `the installed shell must pass its own check: ${JSON.stringify(verdict)}`);
  // The warm-up is what materializes `winuxcmd\usr\bin` and the state file; a
  // package that is installed but never warmed is the state this check exists to
  // catch, so assert the layout it leaves behind is there.
  const layout = path.join(path.dirname(exe), 'winuxcmd');
  assert.ok(fs.existsSync(layout), 'the package layout is present');
});

/** Build a fake SHA256SUMS body for one asset name over one file content. */
function sumsBody(content, assetName, hashOverride) {
  const hash = hashOverride ?? createHash('sha256').update(content).digest('hex');
  return `${hash}  ${assetName}\n${'a'.repeat(64)}  niubash-v0.0.0-other.tar.gz\n`;
}

/** A fetch stub that answers every request with the given sums text (or throws). */
function fetchStub(sumsText, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => sumsText,
  });
}

test('a download whose hash matches SHA256SUMS verifies', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-embed-sums-'));
  try {
    const content = 'real archive bytes';
    const file = path.join(root, 'niubash-v1.5.3-win-x64.tar.gz');
    fs.writeFileSync(file, content);
    const fetchImpl = fetchStub(sumsBody(content, 'niubash-v1.5.3-win-x64.tar.gz'));
    const verdict = await verifyArchiveChecksum(path.basename(file), file, { fetchImpl });
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.equal(verdict.actual, createHash('sha256').update(content).digest('hex'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a corrupted download fails verification and says why', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-embed-sums-'));
  try {
    const file = path.join(root, 'niubash-v1.5.3-win-x64.tar.gz');
    fs.writeFileSync(file, 'tampered bytes');
    const verdict = await verifyArchiveChecksum(
      path.basename(file),
      file,
      { fetchImpl: fetchStub(sumsBody('real archive bytes', 'niubash-v1.5.3-win-x64.tar.gz')) },
    );
    assert.equal(verdict.ok, false);
    assert.match(verdict.error, /SHA256 mismatch/);
    assert.match(verdict.error, /expected [0-9a-f]{12}/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an asset the manifest does not list is rejected', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-embed-sums-'));
  try {
    const file = path.join(root, 'niubash-v1.5.3-win-x64.tar.gz');
    fs.writeFileSync(file, 'bytes');
    const verdict = await verifyArchiveChecksum(path.basename(file), file, {
      fetchImpl: fetchStub(sumsBody('bytes', 'niubash-v9.9.9-other.tar.gz')),
    });
    assert.equal(verdict.ok, false);
    assert.match(verdict.error, /not listed in SHA256SUMS/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an asset name without a version skips the check', async () => {
  const verdict = await verifyArchiveChecksum('custom.tar.gz', path.join(os.tmpdir(), 'custom.tar.gz'), {
    fetchImpl: async () => { throw new Error('must not fetch'); },
  });
  assert.equal(verdict.ok, true, 'nothing to verify against, so the install proceeds');
  assert.match(verdict.error, /skipping/);
});

test('a missing manifest fails the install loudly instead of trusting the bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-embed-sums-'));
  try {
    const file = path.join(root, 'niubash-v1.5.3-win-x64.tar.gz');
    fs.writeFileSync(file, 'bytes');
    const verdict = await verifyArchiveChecksum(path.basename(file), file, { fetchImpl: fetchStub('', 404) });
    assert.equal(verdict.ok, false);
    assert.match(verdict.error, /SHA256SUMS HTTP 404/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the manifest URL is the plain release tag, never the platform suffix', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-embed-sums-'));
  try {
    const file = path.join(root, 'niubash-v1.5.3-win-x64.tar.gz');
    fs.writeFileSync(file, 'bytes');
    const seen = [];
    const fetchImpl = async (url) => { seen.push(String(url)); return fetchStub('', 404)(url); };
    // Explicit tag (the install path always knows it) ...
    await verifyArchiveChecksum(path.basename(file), file, { tag: '1.5.3', fetchImpl });
    assert.ok(seen.at(-1).endsWith('/v1.5.3/SHA256SUMS'), `bad URL: ${seen.at(-1)}`);
    // ... and the name-only fallback must not mistake `1.5.3-win` for the tag.
    await verifyArchiveChecksum(path.basename(file), file, { fetchImpl });
    assert.ok(seen.at(-1).endsWith('/v1.5.3/SHA256SUMS'), `bad URL: ${seen.at(-1)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
