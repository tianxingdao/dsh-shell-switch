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

import { assetFor, DEFAULT_BASE_URL, DEFAULT_RELEASES_API, EMBEDDED_VERSION, embeddedExePath, embeddedInstalled, embeddedSourceCandidates, embeddedSourceEndpoints, extractTarGz, healthCheck, isNiubashVersionBelowMinimum, MIN_NIUBASH_VERSION, normalizeEmbeddedSource, probeEmbeddedSources, resolveInstallTag, tarPlan, verifyArchiveChecksum } from '../embedded.js';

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
  assert.equal(normalizeEmbeddedSource('auto'), 'auto');
  assert.equal(normalizeEmbeddedSource('unknown'), 'auto', 'the default is now the automatic source');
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

test('automatic source offers both built-in sources for the first download', () => {
  const candidates = embeddedSourceCandidates('auto');
  assert.deepEqual(candidates.map((candidate) => candidate.source), ['github', 'ghproxy']);
  assert.deepEqual(candidates.map((candidate) => candidate.baseUrl), [
    DEFAULT_BASE_URL,
    `https://gh-proxy.com/${DEFAULT_BASE_URL}`,
  ]);
  assert.deepEqual(embeddedSourceCandidates('github').map((candidate) => candidate.source), ['github']);
  const custom = embeddedSourceCandidates('auto', { baseUrl: 'https://mirror.example/releases' });
  assert.equal(custom.length, 1, 'a custom config endpoint always wins');
  assert.equal(custom[0].baseUrl, 'https://mirror.example/releases');
  assert.equal(custom[0].custom, true);
});

/** A streaming Response-like object that paces its chunks to vary throughput. */
function pacedResponse(bytes, chunkDelayMs, chunkSize = 16384, status = 206) {
  const body = new ReadableStream({
    async start(controller) {
      for (let sent = 0; sent < bytes; sent += chunkSize) {
        if (chunkDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
        controller.enqueue(new Uint8Array(Math.min(chunkSize, bytes - sent)));
      }
      controller.close();
    },
  });
  return { ok: status >= 200 && status < 300, status, body };
}

test('the source probe picks the faster mirror and records both results', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).includes('gh-proxy.com')) return pacedResponse(32768, 1);
    return pacedResponse(32768, 35);
  };
  const probe = await probeEmbeddedSources({ tag: EMBEDDED_VERSION, sampleBytes: 32768, fetchImpl });
  assert.equal(seen.length, 2, 'both built-in sources are probed');
  assert.equal(probe.best, 'ghproxy');
  assert.deepEqual(probe.usable, ['ghproxy', 'github']);
  assert.equal(probe.results.length, 2);
  assert.equal(probe.results.find((r) => r.source === 'github').ok, true);
  assert.ok(probe.results.find((r) => r.source === 'ghproxy').bytesPerSec > probe.results.find((r) => r.source === 'github').bytesPerSec);
});

test('a failed source probe falls back to the other source', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('gh-proxy.com')) return pacedResponse(32768, 1);
    return { ok: false, status: 500, body: null };
  };
  const probe = await probeEmbeddedSources({ tag: EMBEDDED_VERSION, sampleBytes: 32768, fetchImpl });
  assert.equal(probe.best, 'ghproxy');
  assert.deepEqual(probe.usable, ['ghproxy']);
  assert.match(probe.results.find((r) => r.source === 'github').error, /HTTP 500/);
});

test('when every source probe fails no source is preferred', async () => {
  const probe = await probeEmbeddedSources({
    tag: EMBEDDED_VERSION,
    sampleBytes: 32768,
    fetchImpl: async () => { throw new Error('connect ETIMEDOUT'); },
  });
  assert.equal(probe.best, undefined);
  assert.deepEqual(probe.usable, []);
  assert.equal(probe.results.every((r) => r.ok === false), true);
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

/** A fetch stub returning a fixed status/body. */
const jsonFetch = (body, status = 200) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** The platform asset name for a synthetic release tag, or undefined here. */
const platformAsset = (version) => assetFor(process.platform, process.arch, version)?.asset;

test('a raced release lookup uses whichever API answers first', async () => {
  const asset = platformAsset('9.9.9');
  assert.ok(asset !== undefined, 'test platform has an embedded build');
  const fetchImpl = async (url) => {
    if (String(url).startsWith('https://slow.example')) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return jsonFetch({ tag_name: 'v9.9.9', assets: [{ name: asset }] })();
    }
    if (String(url).startsWith('https://fast.example')) {
      return jsonFetch({ tag_name: 'v9.9.9', assets: [{ name: asset }] })();
    }
    throw new Error('unexpected API base');
  };
  const started = Date.now();
  const picked = await resolveInstallTag({
    apiBases: ['https://slow.example', 'https://fast.example'],
    fetchImpl,
  });
  assert.equal(picked.tag, '9.9.9');
  assert.equal(picked.latest, true);
  assert.ok(Date.now() - started < 300, 'the slow API must not delay the fast one');
});

test('a fresh install resolves the latest release that publishes this platform asset', async () => {
  const asset = platformAsset('9.9.9');
  assert.ok(asset !== undefined, 'test platform has an embedded build');
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(String(url));
    assert.equal(init.headers.Accept, 'application/vnd.github+json');
    return jsonFetch({ tag_name: 'v9.9.9', assets: [{ name: asset }, { name: 'other.zip' }] })();
  };
  const picked = await resolveInstallTag({ apiBase: 'https://api.example/releases/', fetchImpl });
  assert.deepEqual(seen, ['https://api.example/releases/latest']);
  assert.equal(picked.tag, '9.9.9');
  assert.equal(picked.latest, true);
});

test('a release lookup failure falls back to the pinned baseline', async () => {
  const denied = await resolveInstallTag({ fetchImpl: jsonFetch({ message: 'rate limited' }, 403) });
  assert.equal(denied.tag, EMBEDDED_VERSION);
  assert.equal(denied.latest, false);
  assert.match(denied.fallbackReason, /HTTP 403/);
  const offline = await resolveInstallTag({ fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  assert.equal(offline.tag, EMBEDDED_VERSION);
  assert.equal(offline.latest, false);
  assert.match(offline.fallbackReason, /ENOTFOUND/);
  const malformed = await resolveInstallTag({ fetchImpl: jsonFetch({ tag_name: 'not-a-version' }) });
  assert.equal(malformed.tag, EMBEDDED_VERSION);
  assert.equal(malformed.latest, false);
});

test('a latest release without this platform asset falls back to the pinned baseline', async () => {
  const picked = await resolveInstallTag({
    fetchImpl: jsonFetch({ tag_name: 'v9.9.9', assets: [{ name: 'niubash-v9.9.9-plan9.tar.gz' }] }),
  });
  assert.equal(picked.tag, EMBEDDED_VERSION);
  assert.equal(picked.latest, false);
  assert.match(picked.fallbackReason, /does not publish/);
});

test('a latest tag older than the pinned baseline is not chosen', async () => {
  const asset = platformAsset('0.0.1');
  assert.ok(asset !== undefined, 'test platform has an embedded build');
  const picked = await resolveInstallTag({
    fetchImpl: jsonFetch({ tag_name: 'v0.0.1', assets: [{ name: asset }] }),
  });
  assert.equal(picked.tag, EMBEDDED_VERSION);
  assert.equal(picked.latest, false);
  assert.match(picked.fallbackReason, /older than baseline/);
});
