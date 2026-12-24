/**
 * Embedded Niubash: an optional, self-contained bash the plugin can ship so a
 * machine with no bash (Windows) gets one out of the box.
 *
 * Niubash (https://github.com/unixwin/niubash, MIT) is a native Rust rewrite of
 * GNU Bash 5.3. On Windows a release is `niu.exe` plus a `winuxcmd/` command
 * tree; on Linux/macOS it is a single portable `niu` binary that uses the
 * system's own tools. We fetch the official release archive for the current
 * platform, extract it once under the DSH home, and expose the `niu` entry as a
 * shell the picker can choose — argv is `[niu, '--ec', base64(cmd)]`, the
 * official encoded-command handoff that avoids multi-layer quoting.
 *
 * Windows: worth shipping (no system bash otherwise).
 * Linux/macOS: a system bash already exists, so this is opt-in only.
 *
 * @module dsh-shell-switch/embedded
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * Release tag this build pins as the cold-start fallback. It is NO LONGER the
 * only version the plugin can install: the active version is whatever the
 * `current` pointer / installed version dirs say, and it can be upgraded to any
 * newer upstream tag at runtime via `checkUpdate`/`updateEmbedded`. This
 * constant only seeds the very first download when the network needs a
 * pre-known asset name, and is the version shown if nothing is installed yet.
 */
export const EMBEDDED_VERSION = '1.5.8';

/**
 * First Niubash release carrying the fix for empty operands resolving to the
 * session working directory (upstream niubash#1243, rubash#4551). Older
 * embedded installs stay usable, but the Settings card advises an upgrade.
 */
export const MIN_NIUBASH_VERSION = '1.5.7';

/** Default download host (the project's GitHub releases). */
export const DEFAULT_BASE_URL = 'https://github.com/unixwin/niubash/releases/download';

/**
 * Optional China-facing GitHub release mirror. It proxies both the release
 * download URLs and the GitHub Releases API; operators can override either
 * endpoint through the `embedded` plugin config.
 */
export const GH_PROXY_PREFIX = 'https://gh-proxy.com/';

/**
 * The selectable built-in download sources. `auto` is the default: on the
 * first download it races both built-in sources and remembers the fastest one.
 */
export const EMBEDDED_SOURCES = Object.freeze(['auto', 'github', 'ghproxy']);

/** Default built-in download source: probe both, then remember the winner. */
export const DEFAULT_EMBEDDED_SOURCE = 'auto';

/**
 * Normalize a stored download-source preference.
 * @param {unknown} value - the stored source id.
 * @returns {'auto' | 'github' | 'ghproxy'} a valid source id (default auto).
 */
export function normalizeEmbeddedSource(value) {
  return EMBEDDED_SOURCES.includes(value) ? value : DEFAULT_EMBEDDED_SOURCE;
}

/**
 * Resolve the release download and update-check endpoints for one source.
 * Explicit plugin-config overrides (`embedded.baseUrl` / `releasesApi`) win
 * over the source defaults so existing mirrors can keep their custom URLs.
 * @param {unknown} source - the selected source id.
 * @param {{ baseUrl?: string, releasesApi?: string }} [overrides] - config overrides.
 * @returns {{ source: 'auto' | 'github' | 'ghproxy', baseUrl: string, releasesApi: string, custom: boolean }} endpoints without trailing slashes. `auto` maps to the GitHub endpoints as an advisory default; callers that can race sources should use `embeddedSourceCandidates`.
 */
export function embeddedSourceEndpoints(source, overrides = {}) {
  const resolved = normalizeEmbeddedSource(source);
  const mirror = resolved === 'ghproxy';
  const customBase = typeof overrides.baseUrl === 'string' ? overrides.baseUrl.trim() : '';
  const customApi = typeof overrides.releasesApi === 'string' ? overrides.releasesApi.trim() : '';
  const base = mirror ? `${GH_PROXY_PREFIX}${DEFAULT_BASE_URL}` : DEFAULT_BASE_URL;
  const api = mirror ? `${GH_PROXY_PREFIX}${DEFAULT_RELEASES_API}` : DEFAULT_RELEASES_API;
  return {
    source: resolved,
    baseUrl: (customBase || base).replace(/\/+$/, ''),
    releasesApi: (customApi || api).replace(/\/+$/, ''),
    custom: customBase.length > 0 || customApi.length > 0,
  };
}

/**
 * Candidate endpoints to try for one source setting. `auto` offers both
 * built-in sources so the first download can race them; explicit plugin-config
 * overrides (`embedded.baseUrl` / `embedded.releasesApi`) collapse to a single
 * custom endpoint, which always wins over the source choice.
 * @param {unknown} source - the selected source setting.
 * @param {{ baseUrl?: string, releasesApi?: string }} [overrides] - config overrides.
 * @returns {Array<{ source: 'auto' | 'github' | 'ghproxy', baseUrl: string, releasesApi: string, custom: boolean }>} candidates in default preference order.
 */
export function embeddedSourceCandidates(source, overrides = {}) {
  const resolved = normalizeEmbeddedSource(source);
  const customBase = typeof overrides.baseUrl === 'string' ? overrides.baseUrl.trim() : '';
  const customApi = typeof overrides.releasesApi === 'string' ? overrides.releasesApi.trim() : '';
  if (customBase.length > 0 || customApi.length > 0) {
    return [embeddedSourceEndpoints(resolved === 'ghproxy' ? 'ghproxy' : 'github', overrides)];
  }
  if (resolved === 'auto') {
    return [embeddedSourceEndpoints('github'), embeddedSourceEndpoints('ghproxy')];
  }
  return [embeddedSourceEndpoints(resolved)];
}

/** GitHub API for the latest release (used by the update check). */
export const DEFAULT_RELEASES_API = 'https://api.github.com/repos/unixwin/niubash/releases';

/** Bytes read from each source's archive to compare throughput. */
const SOURCE_PROBE_BYTES = 131072;
/** Hard cap for one source probe, so a dead host cannot stall the install. */
const SOURCE_PROBE_TIMEOUT_MS = 5000;

/**
 * Race the built-in download sources for one release asset and rank them by
 * measured download throughput (bytes/second), not by ping. Each probe fetches
 * at most `sampleBytes` with a Range request and cancels the rest, so the first
 * install costs a few hundred KiB before the full archive is downloaded.
 * Failures (unreachable host, HTTP error, timeout, empty body) are reported
 * per source instead of thrown, and the caller falls back to the other source.
 * @param {object} [options] - probe options.
 * @param {string} [options.tag] - release tag to probe (default EMBEDDED_VERSION).
 * @param {Array<'github'|'ghproxy'>} [options.sources] - concrete sources to probe (default both).
 * @param {{ baseUrl?: string, releasesApi?: string }} [options.overrides] - config overrides; custom endpoints collapse to one probe.
 * @param {number} [options.sampleBytes] - bytes to read per source (default 128 KiB).
 * @param {number} [options.timeoutMs] - per-source cap (default 5000 ms).
 * @param {AbortSignal} [options.signal] - external cancellation.
 * @param {typeof fetch} [options.fetchImpl] - test injection point.
 * @param {(line: string) => void} [options.debug] - progress logger.
 * @returns {Promise<{ best?: 'github'|'ghproxy', usable: Array<'github'|'ghproxy'>, results: Array<{ source: string, ok: boolean, ms: number, bytes?: number, bytesPerSec?: number, error?: string }> }>} probe verdict.
 */
export async function probeEmbeddedSources(options = {}) {
  const tag = String(options.tag ?? EMBEDDED_VERSION).replace(/^v/i, '');
  const desc = assetFor(options.platform ?? process.platform, options.arch ?? process.arch, tag);
  if (desc === undefined) return { best: undefined, usable: [], results: [] };
  const overrides = options.overrides ?? {};
  const requested = Array.isArray(options.sources) && options.sources.length > 0
    ? options.sources.map((value) => normalizeEmbeddedSource(value)).filter((value) => value !== 'auto')
    : ['github', 'ghproxy'];
  const candidates = [];
  for (const source of requested) {
    const candidate = embeddedSourceCandidates(source, overrides)[0];
    if (candidate !== undefined && !candidates.some((c) => c.baseUrl === candidate.baseUrl)) {
      candidates.push(candidate);
    }
  }
  const sampleBytes = Math.max(1024, Number(options.sampleBytes ?? SOURCE_PROBE_BYTES));
  const timeoutMs = Math.max(1000, Number(options.timeoutMs ?? SOURCE_PROBE_TIMEOUT_MS));
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const debug = options.debug ?? (() => {});

  const probeOne = async (candidate) => {
    const url = `${candidate.baseUrl}/v${tag}/${desc.asset}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener?.('abort', onAbort, { once: true });
    const started = Date.now();
    try {
      const response = await doFetch(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { Range: `bytes=0-${sampleBytes - 1}`, 'User-Agent': 'dsh-shell-switch' },
      });
      if (!response.ok && response.status !== 206) {
        return { source: candidate.source, ok: false, ms: Date.now() - started, error: `HTTP ${response.status}` };
      }
      let bytes = 0;
      if (response.body !== null && response.body !== undefined && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        try {
          while (bytes < sampleBytes) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
          }
        } finally {
          try { await reader.cancel(); } catch { /* ignore */ }
        }
      } else {
        const buffer = await response.arrayBuffer?.();
        bytes = buffer?.byteLength ?? 0;
      }
      const ms = Math.max(1, Date.now() - started);
      if (bytes === 0) {
        return { source: candidate.source, ok: false, ms, error: 'empty response' };
      }
      return { source: candidate.source, ok: true, ms, bytes, bytesPerSec: Math.round((bytes * 1000) / ms) };
    } catch (error) {
      return {
        source: candidate.source,
        ok: false,
        ms: Date.now() - started,
        error: String(error?.message ?? error),
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener?.('abort', onAbort);
    }
  };

  const results = await Promise.all(candidates.map((candidate) => probeOne(candidate)));
  for (const result of results) {
    if (result.ok) {
      debug(`embedded: source probe ${result.source} ok (${result.bytes} bytes in ${result.ms} ms, ${result.bytesPerSec} B/s)`);
    } else {
      debug(`embedded: source probe ${result.source} failed (${result.error})`);
    }
  }
  const usable = results
    .filter((result) => result.ok)
    .sort((a, b) => (b.bytesPerSec ?? 0) - (a.bytesPerSec ?? 0))
    .map((result) => result.source);
  return { best: usable[0], usable, results };
}

/**
 * The release asset name for the current platform/arch, or undefined when this
 * platform has no embedded build mapped.
 * @param {string} [platform] - process.platform.
 * @param {string} [arch] - process.arch.
 * @returns {{ asset: string, archive: 'tgz' | 'zip', exeRel: string } | undefined} the asset descriptor.
 */
export function assetFor(platform = process.platform, arch = process.arch, tag = EMBEDDED_VERSION) {
  const v = String(tag).replace(/^v/i, '');
  // exeRel: path of the niu launcher inside the extracted archive root.
  if (platform === 'win32') {
    if (arch === 'x64') return { asset: `niubash-v${v}-win-x64.tar.gz`, archive: 'tgz', exeRel: 'niu.exe' };
    if (arch === 'arm64') return { asset: `niubash-v${v}-win-arm64.tar.gz`, archive: 'tgz', exeRel: 'niu.exe' };
    return undefined;
  }
  if (platform === 'linux') {
    if (arch === 'x64') return { asset: `niubash-v${v}-linux-x86_64.tar.gz`, archive: 'tgz', exeRel: 'niu' };
    if (arch === 'arm64') return { asset: `niubash-v${v}-linux-aarch64.tar.gz`, archive: 'tgz', exeRel: 'niu' };
    return undefined;
  }
  if (platform === 'darwin') {
    // macOS builds are portable single `niu` binaries; use them if present.
    if (arch === 'arm64') return { asset: `niubash-v${v}-macos-aarch64.tar.gz`, archive: 'tgz', exeRel: 'niu' };
    if (arch === 'x64') return { asset: `niubash-v${v}-macos-x86_64.tar.gz`, archive: 'tgz', exeRel: 'niu' };
    return undefined;
  }
  return undefined;
}

/** The embedded install root under the DSH home. */
export function embeddedRoot() {
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  return path.join(home, 'embedded-niubash');
}

/** Where the extracted version lives (one dir per pinned version). */
function versionDir(tag = EMBEDDED_VERSION) {
  return path.join(embeddedRoot(), `v${String(tag).replace(/^v/i, '')}`);
}

/** Path of the `current` pointer file that names the active version tag. */
function currentPointer() {
  return path.join(embeddedRoot(), 'current');
}

/** Read the active version tag from the `current` pointer, or undefined. */
function readCurrentTag() {
  try {
    const tag = fs.readFileSync(currentPointer(), 'utf8').trim();
    return tag.length > 0 ? tag.replace(/^v/i, '') : undefined;
  } catch {
    return undefined;
  }
}

/** Write the active version tag to the `current` pointer. */
function writeCurrentTag(tag) {
  ensureDir(embeddedRoot());
  fs.writeFileSync(currentPointer(), String(tag).replace(/^v/i, ''), 'utf8');
}

/**
 * List the versions actually extracted under the install root (each `vX.Y.Z`
 * dir that holds a launcher), newest first. Used by the update/rollback UI and
 * by the resolver to pick a fallback when the pointer is missing.
 * @returns {string[]} installed version tags without the leading `v`.
 */
export function installedVersions() {
  const root = embeddedRoot();
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const tags = [];
  for (const entry of names) {
    if (!entry.isDirectory()) continue;
    const match = /^v(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i.exec(entry.name);
    if (match === null) continue;
    const dir = path.join(root, entry.name);
    if (findLauncherDir(dir, assetFor(process.platform, process.arch, match[1])?.exeRel ?? 'niu.exe') !== undefined) {
      tags.push(match[1]);
    }
  }
  return tags.sort(compareVersions).reverse();
}

/**
 * Compare two dotted version strings (`major.minor.patch[-pre]`). Numeric, so
 * `1.10.0 > 1.9.0`. A missing segment counts as 0. A prerelease (`-x`) sorts
 * BELOW the same release. Returns <0, 0, or >0.
 * @param {string} a - left version.
 * @param {string} b - right version.
 * @returns {number} comparison result.
 */
export function compareVersions(a, b) {
  const parse = (raw) => {
    const [core, pre = ''] = String(raw).replace(/^v/i, '').split('-', 2);
    const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return { nums, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa.nums[i] ?? 0;
    const db = pb.nums[i] ?? 0;
    if (da !== db) return da - db;
  }
  // Equal cores: a release (no pre) is greater than a prerelease.
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === '') return 1;
  if (pb.pre === '') return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

/**
 * Whether a Niubash version string is parseable and older than the embedded
 * safety floor. Unparseable or missing input is treated as "not known to be
 * older" so this helper only drives the upgrade advisory, never a hard block.
 * @param {string | undefined} version - version tag, with or without a leading `v`.
 * @returns {boolean} true when the version is below MIN_NIUBASH_VERSION.
 */
export function isNiubashVersionBelowMinimum(version) {
  const text = typeof version === 'string' ? version.trim().replace(/^v/i, '') : '';
  if (!/^\d+\.\d+\.\d+/.test(text)) return false;
  return compareVersions(text, MIN_NIUBASH_VERSION) < 0;
}

/** The `niu` launcher path under the version dir, or undefined for this platform. */
export function embeddedExePath() {
  return resolveEmbeddedExe();
}

/**
 * Is the embedded bash already installed and runnable for this platform?
 * @returns {boolean} true when the launcher file exists.
 */
export function embeddedInstalled() {
  const exe = embeddedExePath();
  return exe !== undefined && fs.existsSync(exe);
}

/**
 * Find the extracted archive root: the version dir may contain a single
 * top-level folder (e.g. `niubash-v1.5.1-win-x64/`) instead of the files
 * directly. Return the folder that actually holds the launcher.
 * @param {string} dir - the version dir to inspect.
 * @param {string} exeRel - launcher name.
 * @returns {string | undefined} the dir holding the launcher.
 */
function findLauncherDir(dir, exeRel) {
  const direct = path.join(dir, exeRel);
  if (fs.existsSync(direct)) return dir;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(dir, entry.name, exeRel);
    if (fs.existsSync(candidate)) return path.join(dir, entry.name);
  }
  return undefined;
}

/** Ensure a directory exists. */
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Default number of download attempts before giving up. GitHub release assets
 * are frequently reset mid-transfer on restricted networks (ECONNRESET); a
 * handful of retries with resume makes the install reliable there.
 */
const DOWNLOAD_ATTEMPTS = 5;
/** Retries for the small SHA256SUMS manifest fetch (transient link failures). */
const SUMS_FETCH_ATTEMPTS = 5;
/** Per-attempt inactivity timeout: a stalled stream fails fast and retries. */
const DOWNLOAD_STALL_MS = 30000;

/**
 * One streaming fetch attempt, appending to `dest` from `startByte`. Streams
 * the body to disk (never buffers the whole asset in memory) and aborts a
 * stalled read so the caller can retry. Honors HTTP 206 for resume.
 * @param {string} url - source.
 * @param {string} dest - destination file (opened in append mode).
 * @param {number} startByte - resume offset.
 * @param {AbortSignal} [signal] - external cancellation.
 * @returns {Promise<{ done: boolean, received: number, total: number | null }>} attempt outcome.
 */
async function downloadOnce(url, dest, startByte, signal, onChunk) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let stalled = false;
  let stallTimer;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; controller.abort(); }, DOWNLOAD_STALL_MS);
  };
  try {
    const headers = startByte > 0 ? { Range: `bytes=${startByte}-` } : {};
    const response = await fetch(url, { signal: controller.signal, redirect: 'follow', headers });
    if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status} for ${url}`);
    const totalHeader = response.headers.get('content-length');
    const total = totalHeader === null ? null : Number(totalHeader) + (response.status === 206 ? startByte : 0);
    const reader = response.body.getReader();
    const out = fs.openSync(dest, startByte > 0 ? 'a' : 'w');
    let received = startByte;
    try {
      armStall();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (stalled) throw new Error('download stalled');
        fs.writeSync(out, value);
        received += value.byteLength;
        onChunk?.(received, total);
        armStall();
      }
    } finally {
      clearTimeout(stallTimer);
      fs.closeSync(out);
    }
    if (stalled) throw new Error('download stalled');
    return { done: true, received, total };
  } finally {
    clearTimeout(stallTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Download one URL to a file with resume-on-reset retries. Uses the global
 * fetch so no extra dependency is needed. Each attempt streams to disk and,
 * on a mid-transfer failure, resumes from the bytes already written via a
 * Range request, so a flaky link still completes instead of restarting.
 * @param {string} url - the source.
 * @param {string} dest - the destination file.
 * @param {AbortSignal} [signal] - cancellation.
 * @param {(line: string) => void} [debug] - progress logger.
 * @param {(received: number, total: number | null) => void} [onProgress] - byte-level progress callback, called as chunks arrive.
 * @returns {Promise<void>} resolves when the file is written.
 */
async function download(url, dest, signal, debug = () => {}, onProgress) {
  let lastError;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) throw new Error('aborted');
    let startByte = 0;
    try { startByte = fs.existsSync(dest) ? fs.statSync(dest).size : 0; } catch { startByte = 0; }
    try {
      const result = await downloadOnce(url, dest, startByte, signal, onProgress);
      const size = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
      if (result.total !== null && size < result.total) {
        throw new Error(`incomplete: ${size}/${result.total} bytes`);
      }
      return;
    } catch (error) {
      lastError = error;
      const msg = String(error?.message ?? error);
      // A user-requested cancel must not be retried after the backoff.
      if (signal?.aborted) throw new Error('aborted');
      debug(`embedded: download attempt ${attempt}/${DOWNLOAD_ATTEMPTS} failed (${msg}); retrying with resume`);
      // Backoff before the next attempt (200ms, 400ms, ... capped at 2s).
      await new Promise((resolve) => setTimeout(resolve, Math.min(2000, 200 * 2 ** (attempt - 1))));
    }
  }
  throw new Error(`download failed after ${DOWNLOAD_ATTEMPTS} attempts: ${String(lastError?.message ?? lastError)}`);
}

/**
 * Decide how to run `tar`, keeping a Windows drive letter out of the argument
 * list where it would be misread.
 *
 * GNU tar (the build Git for Windows, MSYS2 and Cygwin ship) reads `C:\dir\x`
 * as `host:path` and shells out to rsh, so `-xzf C:\…\x.tar.gz` dies with
 * `tar (child): Cannot connect to C: resolve failed` and extracts nothing.
 * bsdtar (the `tar` in Windows 10 1803+) has no such rule, which is why a plain
 * call usually works: it only breaks when PATH resolves `tar` to a GNU build.
 * So: prefer the system bsdtar by absolute path, and when it is absent pass bare
 * names with cwd set, so no argument carries a colon at all.
 *
 * @param {string} archive - the .tar.gz path.
 * @param {string} destDir - where to extract.
 * @param {object} [options] - overrides for tests: platform, systemRoot, existsSync.
 * @returns {{ file: string, args: string[], cwd?: string }} the invocation.
 */
export function tarPlan(archive, destDir, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return { file: 'tar', args: ['-xzf', archive, '-C', destDir] };
  }
  const p = path.win32;
  const exists = options.existsSync ?? fs.existsSync;
  const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
  const systemTar = p.join(systemRoot, 'System32', 'tar.exe');
  if (exists(systemTar)) {
    // bsdtar: drive-letter paths are plain paths, and it restores the hardlinks
    // the official archive relies on.
    return { file: systemTar, args: ['-xzf', archive, '-C', destDir] };
  }
  const base = p.dirname(archive);
  const rel = p.relative(base, destDir);
  const inside = rel.length > 0 && rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel);
  if (inside) {
    // Same volume: name the archive and the target relative to it. Nothing in
    // argv can then look like `host:path` to any tar flavour.
    return { file: 'tar', args: ['-xzf', p.basename(archive), '-C', rel], cwd: base };
  }
  // Cross-volume: absolute paths are unavoidable, so tell GNU tar to stop
  // treating `C:` as a remote host.
  return { file: 'tar', args: ['--force-local', '-xzf', archive, '-C', destDir] };
}

/** First line of `tar --version`, memoised per command, for error messages. */
const tarVersionCache = new Map();
function tarVersion(file) {
  const seen = tarVersionCache.get(file);
  if (seen !== undefined) return seen;
  let line = '';
  try {
    const out = execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    line = String(out).split(/\r?\n/)[0].trim();
  } catch {
    line = '';
  }
  tarVersionCache.set(file, line);
  return line;
}

/** Run one extraction attempt, with an optional working directory. */
function runTar(file, args, cwd) {
  const options = { stdio: 'pipe', windowsHide: true };
  if (cwd !== undefined) options.cwd = cwd;
  return execFileSync(file, args, options);
}

/**
 * Verify a downloaded archive against the upstream release's `SHA256SUMS` file.
 * The upstream publishes one SHA256SUMS per release listing every asset hash;
 * we match the asset's basename and compare. This catches corruption, truncation
 * and any proxy tampering that survives the content-length check in `download`.
 * @param {string} assetName - the asset file name (e.g. `niubash-v1.5.3-win-x64.tar.gz`).
 * @param {string} archivePath - the downloaded file to hash.
 * @param {object} [options] - options.
 * @param {string} [options.tag] - the release tag when the caller already knows it (the install path does); the asset name alone cannot carry a prerelease tag reliably because its platform suffix also contains dashes.
 * @param {string} [options.baseUrl] - release host.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @param {(line: string) => void} [options.debug] - progress logger.
 * @returns {Promise<{ ok: boolean, expected?: string, actual?: string, error?: string }>} the verdict.
 */
export async function verifyArchiveChecksum(assetName, archivePath, options = {}) {
  const baseUrl = String(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const debug = options.debug ?? (() => {});
  // The caller's tag is authoritative. Fallback: peel the platform/arch suffix
  // (`-win-x64.tar.gz` and friends) off the asset name first, then take the
  // version — otherwise a naive parse grabs `1.5.3-win` and misses the manifest.
  let tag = options.tag !== undefined ? String(options.tag).replace(/^v/i, '') : undefined;
  if (tag === undefined) {
    const stem = assetName.replace(/-(?:win|linux|macos)-(?:x64|x86_64|arm64|aarch64)\.tar\.gz$/i, '');
    tag = /niubash-v(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(stem)?.[1];
  }
  if (tag === undefined) {
    return { ok: true, error: 'no version in asset name; skipping checksum' };
  }
  // Download SHA256SUMS from the same release. `fetchImpl` is an injection
  // point for tests (offline fixtures); production uses the global fetch. The
  // manifest is a few hundred bytes, but a flaky link kills the whole install
  // here, so it gets the same retry treatment as the archive download.
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const sumsUrl = `${baseUrl}/v${tag}/SHA256SUMS`;
  debug(`embedded: fetching checksum manifest ${sumsUrl}`);
  let sumsText;
  let lastError;
  for (let attempt = 1; attempt <= SUMS_FETCH_ATTEMPTS && sumsText === undefined; attempt += 1) {
    try {
      const response = await doFetch(sumsUrl, {
        signal: options.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'dsh-shell-switch' },
      });
      if (!response.ok) {
        return { ok: false, error: `SHA256SUMS HTTP ${response.status} for v${tag}` };
      }
      sumsText = await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < SUMS_FETCH_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 500 * 2 ** (attempt - 1))));
      }
    }
  }
  if (sumsText === undefined) {
    return { ok: false, error: `cannot fetch SHA256SUMS: ${String(lastError?.message ?? lastError)}` };
  }
  // Parse: one `<hash>  <filename>` line per asset (GNU sha256sum format).
  const lines = sumsText.split(/\r?\n/);
  let expected;
  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match !== null && match[2] === assetName) {
      expected = match[1].toLowerCase();
      break;
    }
  }
  if (expected === undefined) {
    return { ok: false, error: `asset ${assetName} not listed in SHA256SUMS` };
  }
  // Hash the downloaded file.
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(archivePath);
  hash.update(data);
  const actual = hash.digest('hex');
  if (actual !== expected) {
    return { ok: false, expected, actual, error: `SHA256 mismatch: expected ${expected}, got ${actual}` };
  }
  debug(`embedded: checksum verified (${actual.slice(0, 12)}…)`);
  return { ok: true, expected, actual };
}

/**
 * Extract a .tar.gz according to `tarPlan`, and describe the failure in terms
 * of the tar that actually ran: "Cannot connect to C" is invisible in a bare
 * exit code, and it is the one failure users kept hitting.
 * @param {string} archive - the .tar.gz path.
 * @param {string} destDir - where to extract.
 */
export function extractTarGz(archive, destDir) {
  const plan = tarPlan(archive, destDir);
  try {
    runTar(plan.file, plan.args, plan.cwd);
    return;
  } catch (error) {
    // A bsdtar rejects `--force-local`; for the cross-volume form that flag is
    // the only reason to retry, so retry once without it before giving up.
    if (plan.args[0] === '--force-local') {
      try {
        runTar(plan.file, plan.args.slice(1), plan.cwd);
        return;
      } catch {
        // fall through to the original failure
      }
    }
    const version = tarVersion(plan.file);
    const detail = String(error?.stderr ?? '').trim().split(/\r?\n/).slice(0, 3).join(' | ');
    const shown = version.length > 0 ? `${plan.file} (${version})` : plan.file;
    const hint = /GNU tar/i.test(version) && /Cannot connect to/i.test(detail)
      ? ' — that tar reads the C: in the path as a remote host; the Windows bsdtar (System32\\tar.exe) or --force-local is required'
      : '';
    const failure = new Error(`extracting ${path.basename(archive)} failed via ${shown}${detail.length > 0 ? `: ${detail}` : ''}${hint}`);
    // Keep the underlying code (EPERM, EACCES, ENOENT) so callers and tests can
    // tell "this machine will not run tar" from "this archive is unreadable".
    failure.code = error?.code;
    failure.cause = error;
    throw failure;
  }
}

/** Payload files a complete package must carry next to the launcher. */
function requiredPayload() {
  if (process.platform !== 'win32') return [];
  return [path.join('winuxcmd', 'bin', 'bash.exe'), path.join('winuxcmd', 'bin', 'sh.exe')];
}

/**
 * Check that an extracted install is complete, then run it once so the shell can
 * finish its own first-run setup — it materializes `winuxcmd\usr\bin` and its
 * state file next to the executable. A tree that is half extracted, or that the
 * sandboxed shell cannot write into, fails here at install time instead of
 * surfacing later as an unexplained `os error 5` on the first command.
 * @param {string} exe - the launcher path.
 * @param {object} [options] - `timeoutMs` for the warm-up run (default 120000).
 * @returns {{ ok: boolean, missing: string[], error?: string }} the verdict.
 */
export function healthCheck(exe, options = {}) {
  if (!fs.existsSync(exe)) {
    return { ok: false, missing: [path.basename(exe)], error: 'the launcher is missing' };
  }
  const dir = path.dirname(exe);
  const missing = requiredPayload().filter((rel) => !fs.existsSync(path.join(dir, rel)));
  if (missing.length > 0) {
    return { ok: false, missing, error: 'the extracted package is incomplete' };
  }
  const timeout = Math.max(5000, Number(options.timeoutMs ?? 120000));
  try {
    execFileSync(exe, ['-c', ':'], { stdio: 'pipe', timeout, windowsHide: true });
  } catch (error) {
    const detail = String(error?.stderr ?? '').trim().split(/\r?\n/).slice(0, 3).join(' | ');
    return { ok: false, missing: [], error: detail.length > 0 ? detail : String(error?.message ?? error) };
  }
  return { ok: true, missing: [] };
}

/**
 * Resolve only the first promise that fulfills with `{ ok: true }`; when every
 * promise fails, resolve with the first failure reason. Used to race the
 * GitHub API and its mirror without waiting for the dead host's timeout.
 * @param {Array<Promise<{ ok: boolean, reason?: string }>>} promises - attempts.
 * @returns {Promise<{ ok: boolean, reason?: string }>} first success or first failure.
 */
function firstFulfilled(promises) {
  return new Promise((resolve) => {
    let pending = promises.length;
    let firstReason;
    let settled = false;
    for (const promise of promises) {
      promise.then((result) => {
        if (settled) return;
        if (result.ok) {
          settled = true;
          resolve(result);
          return;
        }
        if (firstReason === undefined) firstReason = result.reason;
        pending -= 1;
        if (pending === 0) {
          settled = true;
          resolve({ ok: false, reason: firstReason });
        }
      }, (error) => {
        if (settled) return;
        if (firstReason === undefined) firstReason = String(error?.message ?? error);
        pending -= 1;
        if (pending === 0) {
          settled = true;
          resolve({ ok: false, reason: firstReason });
        }
      });
    }
  });
}

/**
 * Pick the version tag a fresh install should fetch. Asks the Releases API for
 * the newest published release and accepts it only when it is at least the
 * pinned baseline and the response lists this platform's asset. Any failure
 * (offline, rate limit, malformed response, missing asset, older tag) falls
 * back to the pinned `EMBEDDED_VERSION`, so a fresh install still works
 * offline. Fails soft: never throws.
 * @param {object} [options] - lookup options.
 * @param {string} [options.apiBase] - Releases API base (mirror/custom).
 * @param {string[]} [options.apiBases] - several API bases to race (auto source); first valid answer wins.
 * @param {string} [options.fallback] - tag to use when the lookup fails (default EMBEDDED_VERSION).
 * @param {number} [options.timeoutMs] - request timeout per base (default 8000).
 * @param {AbortSignal} [options.signal] - outside cancellation.
 * @param {typeof fetch} [options.fetchImpl] - test injection point for fetch.
 * @param {(line: string) => void} [options.debug] - progress logger.
 * @returns {Promise<{ tag: string, latest: boolean, fallbackReason?: string }>} chosen tag.
 */
export async function resolveInstallTag(options = {}) {
  const fallback = String(options.fallback ?? EMBEDDED_VERSION).replace(/^v/i, '');
  const debug = options.debug ?? (() => {});
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const bases = Array.isArray(options.apiBases) && options.apiBases.length > 0
    ? options.apiBases.map((base) => String(base).replace(/\/+$/, ''))
    : [String(options.apiBase ?? DEFAULT_RELEASES_API).replace(/\/+$/, '')];

  const lookup = async (apiBase) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(options.timeoutMs ?? 8000)));
    timer.unref?.();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener?.('abort', onAbort, { once: true });
    if (options.signal?.aborted) controller.abort();
    try {
      const response = await doFetch(`${apiBase}/latest`, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-shell-switch' },
      });
      if (!response.ok) return { ok: false, reason: `Releases API HTTP ${response.status}` };
      const body = await response.json();
      const tag = typeof body?.tag_name === 'string' ? body.tag_name.trim().replace(/^v/i, '') : '';
      if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(tag)) {
        return { ok: false, reason: 'Releases API returned no usable tag_name' };
      }
      const desc = assetFor(process.platform, process.arch, tag);
      if (desc === undefined) {
        return { ok: false, reason: `latest v${tag} has no build for ${process.platform}/${process.arch}` };
      }
      if (Array.isArray(body?.assets)) {
        const names = body.assets.map((a) => (typeof a?.name === 'string' ? a.name : '')).filter((n) => n.length > 0);
        if (names.length > 0 && !names.includes(desc.asset)) {
          return { ok: false, reason: `latest release v${tag} does not publish ${desc.asset}` };
        }
      }
      if (compareVersions(tag, fallback) < 0) {
        return { ok: false, reason: `latest release v${tag} is older than baseline v${fallback}` };
      }
      return { ok: true, tag };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener?.('abort', onAbort);
    }
  };

  const attempts = bases.map((apiBase) => lookup(apiBase));
  const first = attempts.length === 1 ? await attempts[0] : await firstFulfilled(attempts);
  if (!first.ok) {
    return { tag: fallback, latest: false, fallbackReason: first.reason };
  }
  debug(`embedded: latest release is v${first.tag}`);
  return { tag: first.tag, latest: true };
}

/**
 * Install the embedded bash for the current platform if it is not present yet.
 * With no explicit `tag`, resolves the latest published release first (falling
 * back to the pinned baseline when the lookup fails), then downloads that
 * release archive, verifies it and extracts it under the DSH home. Safe to call
 * repeatedly: an already-installed launcher short-circuits.
 * @param {object} [options] - install options.
 * @param {string} [options.tag] - explicit version tag; omitted means "latest, else baseline".
 * @param {'auto'|'github'|'ghproxy'} [options.source] - download source; `auto` probes both built-in sources and uses the fastest.
 * @param {{ baseUrl?: string, releasesApi?: string }} [options.overrides] - plugin-config endpoint overrides (win over source selection).
 * @param {string} [options.baseUrl] - legacy single release host override (used when `overrides` is omitted).
 * @param {string} [options.releasesApi] - legacy Releases API base override (used when `overrides` is omitted).
 * @param {number} [options.probeTimeoutMs] - per-source speed-probe cap in ms.
 * @param {number} [options.timeoutMs] - Releases API lookup timeout.
 * @param {string} [options.op] - operation label for progress events (`install` by default; the update path passes `update`).
 * @param {(event: { op: string, phase: string, received?: number, total?: number | null, percent?: number }) => void} [options.onEvent] - progress listener; each phase transition and (throttled) download byte update fires one event.
 * @param {(line: string) => void} [options.debug] - progress logger.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @param {typeof fetch} [options.fetchImpl] - test injection point for the latest-tag lookup.
 * @returns {Promise<{ ok: boolean, path?: string, version?: string, source?: 'github'|'ghproxy', error?: string, skipped?: boolean }>} the result.
 */
export async function installEmbedded(options = {}) {
  let tag = options.tag === undefined ? undefined : String(options.tag).replace(/^v/i, '');
  const op = String(options.op ?? 'install');
  const sourceSetting = normalizeEmbeddedSource(options.source);
  const overrides = options.overrides ?? {
    ...(typeof options.baseUrl === 'string' ? { baseUrl: options.baseUrl } : {}),
    ...(typeof options.releasesApi === 'string' ? { releasesApi: options.releasesApi } : {}),
  };
  const candidates = embeddedSourceCandidates(sourceSetting, overrides);
  if (assetFor(process.platform, process.arch, tag ?? EMBEDDED_VERSION) === undefined) {
    return { ok: false, skipped: true, error: `no embedded niubash build for ${process.platform}/${process.arch}` };
  }
  if (options.tag === undefined && embeddedInstalled()) {
    return { ok: true, path: embeddedExePath() };
  }
  const debug = options.debug ?? (() => {});
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const emit = (phase, extra = {}) => {
    try { onEvent({ op, phase, ...extra }); } catch { /* a listener must never break the install */ }
  };
  // Byte-level progress is far too chatty to forward as-is: coalesce it to at
  // most one event every 200 ms (or when the download finishes).
  let lastEmit = 0;
  const onProgress = (received, total) => {
    const now = Date.now();
    if (now - lastEmit < 200) return;
    lastEmit = now;
    const percent = total !== null && Number.isFinite(total) && total > 0
      ? Math.min(100, Math.round((received / total) * 100))
      : undefined;
    emit('download-progress', { received, total, percent });
  };
  if (tag === undefined) {
    emit('checking');
    const picked = await resolveInstallTag({
      apiBases: candidates.map((candidate) => candidate.releasesApi),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      debug,
    });
    tag = picked.tag;
    if (!picked.latest) {
      debug(`embedded: using pinned baseline v${tag}${picked.fallbackReason ? ` (${picked.fallbackReason})` : ''}`);
    }
  }
  if (options.signal?.aborted) return { ok: false, error: 'aborted' };
  const desc = assetFor(process.platform, process.arch, tag);
  if (desc === undefined) {
    return { ok: false, skipped: true, error: `no embedded niubash build for ${process.platform}/${process.arch}` };
  }
  const root = embeddedRoot();
  const vdir = versionDir(tag);
  ensureDir(vdir);
  const archivePath = path.join(root, desc.asset);
  // With the automatic source, race the built-in sources on the real archive
  // first and prefer the fastest working one. The loser stays in the list as a
  // fallback in case the winner fails mid-download or fails its checksum.
  let ordered = candidates;
  if (sourceSetting === 'auto' && candidates.length > 1) {
    emit('probing');
    const probe = await probeEmbeddedSources({
      tag,
      overrides,
      timeoutMs: options.probeTimeoutMs,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      debug,
    });
    const bySource = new Map(candidates.map((candidate) => [candidate.source, candidate]));
    const working = probe.usable
      .map((source) => bySource.get(source))
      .filter((candidate) => candidate !== undefined);
    const failing = candidates.filter((candidate) => !probe.usable.includes(candidate.source));
    ordered = [...working, ...failing];
    debug(`embedded: fastest source is ${probe.best ?? 'unknown'}; trying ${ordered.map((c) => c.source).join(' then ')}`);
  }
  try {
    let chosen;
    let lastError;
    for (const candidate of ordered) {
      if (options.signal?.aborted) throw new Error('aborted');
      try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
      try {
        debug(`embedded: downloading ${desc.asset} from ${candidate.source}`);
        emit('download-start', { asset: desc.asset, source: candidate.source });
        await download(`${candidate.baseUrl}/v${tag}/${desc.asset}`, archivePath, options.signal, debug, onProgress);
        // Verify the download against the upstream SHA256SUMS manifest before
        // extracting it. A corrupt or tampered archive is caught here and triggers a
        // retry rather than producing a half-installed shell.
        debug('embedded: verifying checksum');
        emit('verify');
        const checksum = await verifyArchiveChecksum(desc.asset, archivePath, { tag, baseUrl: candidate.baseUrl, signal: options.signal, debug });
        if (!checksum.ok) {
          // Delete the bad archive and try the next source (or fail the install).
          try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
          throw new Error(checksum.error ?? 'checksum verification failed');
        }
        chosen = candidate;
        break;
      } catch (error) {
        lastError = error;
        try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
        if (options.signal?.aborted) throw new Error('aborted');
        if (ordered.length > 1) {
          debug(`embedded: source ${candidate.source} failed (${String(error?.message ?? error)}); trying next source`);
        }
      }
    }
    if (chosen === undefined) {
      throw lastError ?? new Error('download failed from every source');
    }
    debug(`embedded: download source ${chosen.source} succeeded`);
    debug('embedded: extracting');
    emit('extract');
    extractTarGz(archivePath, vdir);
    if (options.signal?.aborted) throw new Error('aborted');
    const launcherDir = findLauncherDir(vdir, desc.exeRel);
    if (launcherDir === undefined) {
      throw new Error('archive did not contain the niu launcher');
    }
    // Normalize: if the launcher sits in a nested folder, hoist the entry to
    // the version dir so embeddedExePath() resolves. Simplest: record a marker
    // and let embeddedExePath search. Here we resolve by returning the found
    // path and writing it to a small pointer file.
    const exePath = path.join(launcherDir, desc.exeRel);
    if (!process.platform.startsWith('win')) {
      try { fs.chmodSync(exePath, 0o755); } catch { /* ignore */ }
    }
    if (path.dirname(exePath) !== vdir) {
      fs.writeFileSync(path.join(vdir, '.launcher-dir'), launcherDir, 'utf8');
    }
    try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
    const health = healthCheck(exePath);
    if (!health.ok) {
      const why = health.missing.length > 0
        ? `${health.error} (missing ${health.missing.join(', ')})`
        : String(health.error);
      throw new Error(`the extracted package failed its self-check: ${why}`);
    }
    emit('healthcheck');
    if (options.signal?.aborted) throw new Error('aborted');
    writeCurrentTag(tag);
    debug('embedded: installed at ' + exePath);
    emit('done', { version: tag, path: exePath });
    return { ok: true, path: exePath, version: tag, source: chosen.source };
  } catch (error) {
    try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * Remove the extracted embedded install (keeps nothing). Used by a settings
 * "uninstall" action.
 * @returns {{ ok: boolean }} the result.
 */
export function removeEmbedded() {
  try {
    fs.rmSync(embeddedRoot(), { recursive: true, force: true });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/**
 * The launcher path when installed, honoring the hoisted-folder marker. This is
 * the authoritative resolver used instead of embeddedExePath() so a nested
 * archive layout still works.
 * @returns {string | undefined} the runnable niu path.
 */
export function resolveEmbeddedExe() {
  const desc = assetFor();
  if (desc === undefined) return undefined;
  const exeRel = desc.exeRel;

  /** Resolve the launcher inside one version dir (direct / marker / nested). */
  const resolveIn = (tag) => {
    const vdir = versionDir(tag);
    const direct = path.join(vdir, exeRel);
    if (fs.existsSync(direct)) return direct;
    try {
      const marker = fs.readFileSync(path.join(vdir, '.launcher-dir'), 'utf8').trim();
      const p = path.join(marker, exeRel);
      if (fs.existsSync(p)) return p;
    } catch { /* ignore */ }
    const found = findLauncherDir(vdir, exeRel);
    return found === undefined ? undefined : path.join(found, exeRel);
  };

  // 1) The active version named by the `current` pointer wins.
  const current = readCurrentTag();
  if (current !== undefined) {
    const hit = resolveIn(current);
    if (hit !== undefined) return hit;
  }
  // 2) Fall back to the newest installed version (covers a missing/stale
  //    pointer and single-version installs written before the pointer existed).
  for (const tag of installedVersions()) {
    const hit = resolveIn(tag);
    if (hit !== undefined) return hit;
  }
  // 3) Last resort: the build's pinned version dir (legacy layout).
  return resolveIn(EMBEDDED_VERSION);
}

/**
 * The version tag actually active right now (from the pointer, else the newest
 * installed version, else the pinned default), or undefined if not installed.
 * @returns {string | undefined} active version tag without a leading `v`.
 */
export function activeVersion() {
  if (!embeddedInstalled()) return undefined;
  return readCurrentTag() ?? installedVersions()[0] ?? EMBEDDED_VERSION;
}

/**
 * Probe the runnable `niu` for its own reported version (best effort). Runs
 * `niu --version` and pulls the first `x.y.z` out; returns undefined on any
 * failure so callers can fall back to the directory tag. Tries the encoded
 * command handshake first (the safe path) then a plain `--version`.
 * @param {string} exe - the niu launcher path.
 * @returns {string | undefined} the version the binary reports.
 */
export function probeBinaryVersion(exe) {
  const extract = (text) => {
    const match = /(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(String(text ?? ''));
    return match === null ? undefined : match[1];
  };
  const attempts = [
    [exe, '--version'],
    [exe, '--ec', Buffer.from('echo NIU_VERSION_MARK""').toString('base64')],
  ];
  for (const argv of attempts) {
    try {
      const out = execFileSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 8000, windowsHide: true });
      const v = extract(out);
      if (v !== undefined) return v;
    } catch { /* try next */ }
  }
  return undefined;
}

/**
 * Query GitHub Releases for the latest published tag. Read-only; never
 * downloads. Designed to fail soft: a network/rate-limit error resolves to an
 * `unknown` status instead of throwing, so a startup check never blocks.
 * @param {object} [options] - options.
 * @param {string} [options.apiBase] - override the releases API base URL.
 * @param {string[]} [options.apiBases] - several API bases to race (auto source).
 * @param {AbortSignal} [options.signal] - cancellation.
 * @param {number} [options.timeoutMs] - request timeout per base (default 6000).
 * @param {typeof fetch} [options.fetchImpl] - test injection point for fetch.
 * @returns {Promise<{ status: 'update-available'|'up-to-date'|'unknown'|'unsupported', current?: string, latest?: string, error?: string }>} the check result.
 */
export async function checkUpdate(options = {}) {
  if (assetFor() === undefined) {
    return { status: 'unsupported', error: `no embedded niubash build for ${process.platform}/${process.arch}` };
  }
  const current = activeVersion();
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const bases = Array.isArray(options.apiBases) && options.apiBases.length > 0
    ? options.apiBases.map((base) => String(base).replace(/\/+$/, ''))
    : [String(options.apiBase ?? DEFAULT_RELEASES_API).replace(/\/+$/, '')];

  const lookup = async (apiBase) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(options.timeoutMs ?? 6000)));
    timer.unref?.();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener?.('abort', onAbort);
    if (options.signal?.aborted) controller.abort();
    try {
      const response = await doFetch(`${apiBase}/latest`, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-shell-switch' },
      });
      if (!response.ok) return { ok: false, error: `GitHub API HTTP ${response.status}` };
      const body = await response.json();
      const tag = typeof body?.tag_name === 'string' ? body.tag_name : '';
      const latest = tag.replace(/^v/i, '');
      if (latest.length === 0) return { ok: false, error: 'no tag_name in GitHub response' };
      return { ok: true, latest };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener?.('abort', onAbort);
    }
  };

  const attempts = bases.map((apiBase) => lookup(apiBase));
  const first = attempts.length === 1 ? await attempts[0] : await firstFulfilled(attempts);
  if (!first.ok) return { status: 'unknown', current, error: first.error };
  const latest = first.latest;
  // Before first install there is no `current`; offer the latest as installable.
  if (current === undefined) {
    return { status: 'update-available', latest };
  }
  const cmp = compareVersions(latest, current);
  if (cmp > 0) return { status: 'update-available', current, latest };
  return { status: 'up-to-date', current, latest };
}

/**
 * Install a specific upstream tag into its own version dir, verify the binary
 * runs, then switch the `current` pointer to it. The previous active version is
 * kept for rollback (the newest previous one only — see `pruneOldVersions`).
 * Atomic in effect: the pointer only moves after the new binary is verified, so
 * a failed upgrade leaves the working version untouched.
 * @param {string} tag - target version tag (with or without leading `v`).
 * @param {object} [options] - options (baseUrl, debug, signal, keep).
 * @returns {Promise<{ ok: boolean, version?: string, previous?: string, error?: string }>} the result.
 */
export async function updateEmbedded(tag, options = {}) {
  const target = String(tag).replace(/^v/i, '');
  const desc = assetFor(process.platform, process.arch, target);
  if (desc === undefined) {
    return { ok: false, error: `no embedded niubash build for ${process.platform}/${process.arch}` };
  }
  const previous = activeVersion();
  // Guard against an accidental downgrade: a build with a LOWER hardcoded
  // EMBEDDED_VERSION (or any stale caller) must never replace a newer install
  // the user already upgraded to. Refuse unless the caller explicitly opts in.
  if (previous !== undefined && options.allowDowngrade !== true) {
    const cmp = compareVersions(target, previous);
    if (cmp < 0) {
      return { ok: false, error: `refused to downgrade ${previous} -> ${target} (pass allowDowngrade to force)`, downgrade: true, previous, target };
    }
    if (cmp === 0) {
      // Already on this version: nothing to do, keep the current install.
      return { ok: true, version: previous, previous, unchanged: true };
    }
  }
  const install = await installEmbedded({ ...options, tag: target, op: 'update' });
  if (!install.ok) return { ok: false, error: install.error };
  if (options.signal?.aborted) return { ok: false, error: 'aborted' };
  // Verify the freshly extracted binary actually runs before trusting it.
  const exe = resolveInVersionDir(target, desc.exeRel);
  if (exe === undefined) {
    return { ok: false, error: 'new version extracted but the launcher is missing' };
  }
  const health = healthCheck(exe);
  if (!health.ok) {
    return { ok: false, error: `new version failed its self-check: ${health.error}` };
  }
  writeCurrentTag(target);
  // Keep only the current + the immediate previous version for rollback.
  pruneOldVersions(target, previous, Number(options.keep ?? 1));
  return { ok: true, version: target, previous, source: install.source };
}

/**
 * Resolve the launcher path inside one version dir (no pointer/fallback logic).
 * @param {string} tag - version tag.
 * @param {string} exeRel - launcher name.
 * @returns {string | undefined} the launcher path.
 */
function resolveInVersionDir(tag, exeRel) {
  const vdir = versionDir(tag);
  const direct = path.join(vdir, exeRel);
  if (fs.existsSync(direct)) return direct;
  try {
    const marker = fs.readFileSync(path.join(vdir, '.launcher-dir'), 'utf8').trim();
    const p = path.join(marker, exeRel);
    if (fs.existsSync(p)) return p;
  } catch { /* ignore */ }
  const found = findLauncherDir(vdir, exeRel);
  return found === undefined ? undefined : path.join(found, exeRel);
}

/**
 * Delete old installed versions, keeping the active one and up to `keep`
 * previous versions (for rollback). Removes leftover download archives too.
 * @param {string} activeTag - the version to never delete.
 * @param {string} [previousTag] - the version to prefer keeping.
 * @param {number} [keep] - how many non-active versions to retain (default 1).
 */
function pruneOldVersions(activeTag, previousTag, keep = 1) {
  const active = String(activeTag).replace(/^v/i, '');
  const prev = previousTag === undefined ? undefined : String(previousTag).replace(/^v/i, '');
  const others = installedVersions().filter((v) => v !== active);
  // Prefer keeping `previousTag`, then newer leftovers, up to `keep`.
  const ordered = prev !== undefined && others.includes(prev)
    ? [prev, ...others.filter((v) => v !== prev)]
    : others;
  const keepSet = new Set(ordered.slice(0, Math.max(0, keep)));
  for (const v of others) {
    if (keepSet.has(v)) continue;
    try { fs.rmSync(versionDir(v), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  // Clean stray archives (*.tar.gz) left in the root.
  try {
    for (const entry of fs.readdirSync(embeddedRoot())) {
      if (/\.tar\.gz$/i.test(entry)) {
        try { fs.unlinkSync(path.join(embeddedRoot(), entry)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

/**
 * Prune extra embedded-Niubash versions at startup: keep the active version
 * and the newest other installed version (one rollback copy), plus drop
 * stray download archives. Older leftovers from previous app versions would
 * otherwise sit in `$DSH_HOME/embedded-niubash` forever.
 * @param {number} [keep] - how many non-active versions to retain (default 1).
 * @returns {number} how many version directories were removed.
 */
export function cleanupOldEmbeddedVersions(keep = 1) {
  const active = activeVersion();
  if (active === undefined) return 0;
  const before = installedVersions();
  pruneOldVersions(active, undefined, keep);
  const after = new Set(installedVersions());
  return before.filter((version) => !after.has(version)).length;
}

/**
 * Roll back to a previously installed version by moving the `current` pointer.
 * @param {string} [tag] - target version; defaults to the newest installed
 *   version that is not the active one.
 * @returns {{ ok: boolean, version?: string, from?: string, error?: string }} the result.
 */
export function rollbackEmbedded(tag) {
  const active = activeVersion();
  const versions = installedVersions();
  if (versions.length === 0) return { ok: false, error: 'no installed versions to roll back to' };
  const target = tag === undefined
    ? versions.find((v) => v !== active)
    : String(tag).replace(/^v/i, '');
  if (target === undefined || !versions.includes(target)) {
    return { ok: false, error: `version ${target ?? '(none)'} is not installed` };
  }
  writeCurrentTag(target);
  return { ok: true, version: target, from: active };
}
