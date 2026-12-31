/**
 * POSIX (Linux/macOS) shell discovery and classification.
 *
 * Windows shells are found through the registry, Program Files and the `.exe`
 * names on PATH (see `knownShells`/`pathShells` in index.js). POSIX systems have
 * none of that: the shells are plain executables on PATH or in a handful of
 * well-known bin directories, and `sh` is usually a symlink to something else
 * (dash, bash, BusyBox). This module owns the POSIX side: which binaries exist,
 * what dialect each one speaks, and which ones this plugin can actually drive.
 *
 * The filesystem is injected so the whole matrix is testable on any host — CI
 * runs on Windows too.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isPowerShell, isWslLauncher } from './argv.js';

/**
 * Picker ordering: lower means a closer match to bash, so `auto` prefers
 * bash, then zsh, ksh, and plain POSIX sh.
 */
export const FAMILY_RANK = { bash: 0, zsh: 1, ksh: 2, posix: 3, powershell: 4, fish: 5, cmd: 6, nu: 7 };

/** Why a POSIX sh is usable but not a bash replacement. */
export const POSIX_NOTE = 'POSIX sh：只支持 POSIX 语法；bash 专有语法（数组、[[ ]]、source、set -o pipefail 等）会报错';
/** Other-syntax shells: selectable, but the model must write that shell's own syntax. */
export const CMD_NOTE = '按 cmd 语法书写：与 bash 语法不同，模型会收到对应语法提示，个别命令可能仍需改写';
export const FISH_NOTE = '按 fish 语法书写：与 bash 语法不同，模型会收到对应语法提示，个别命令可能仍需改写';
export const NU_NOTE = '按 Nushell 语法书写：与 bash 语法不同，模型会收到对应语法提示，个别命令可能仍需改写';

/** Binary basenames discovered on PATH, in preference order. */
const DISCOVERY_NAMES = ['bash', 'zsh', 'ksh', 'mksh', 'dash', 'ash', 'sh', 'pwsh', 'fish', 'nu'];

/** Well-known bin directories probed after PATH, for hosts with a thin PATH. */
const KNOWN_DIRS = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin', '/usr/pkg/bin', '/opt/pkg/bin', '/snap/bin'];

const BINARY_DESCRIPTORS = [
  { names: ['bash'], family: 'bash', kind: 'bash', id: 'bash', label: 'Bash', compatible: true },
  {
    names: ['zsh'],
    family: 'zsh',
    kind: 'bash',
    id: 'zsh',
    label: 'Zsh',
    compatible: true,
    note: 'zsh 与 bash 大部分语法兼容，但数组、分词和通配等细节不同；-c 非交互模式不加载 .zshrc',
  },
  {
    names: ['ksh', 'ksh93', 'pdksh', 'loksh', 'lksh', 'mksh'],
    family: 'ksh',
    kind: 'bash',
    id: 'ksh',
    label: 'Ksh',
    compatible: true,
    note: 'ksh 兼容大部分 POSIX 语法；bash 专有语法（数组、[[ ]] 等）可能不可用',
  },
  { names: ['dash'], family: 'posix', kind: 'posix', id: 'dash', label: 'dash（POSIX sh）', compatible: true, note: POSIX_NOTE },
  { names: ['ash'], family: 'posix', kind: 'posix', id: 'ash', label: 'ash（POSIX sh）', compatible: true, note: POSIX_NOTE },
  { names: ['sh'], family: 'posix', kind: 'posix', id: 'posix-sh', label: 'sh（POSIX sh）', compatible: true, note: POSIX_NOTE },
  { names: ['fish'], family: 'fish', kind: 'fish', id: 'fish', label: 'fish（按 fish 语法）', compatible: true, native: false, note: FISH_NOTE },
  { names: ['nu', 'nushell'], family: 'nu', kind: 'nu', id: 'nushell', label: 'Nushell（按 Nushell 语法）', compatible: true, native: false, note: NU_NOTE },
  {
    names: ['pwsh', 'powershell'],
    family: 'powershell',
    kind: 'powershell',
    dialect: 'powershell',
    id: 'pwsh',
    label: 'PowerShell 7',
    compatible: true,
  },
];

/**
 * BusyBox dispatches on `argv[0]`, so `<busybox> -c cmd` is not a shell call;
 * it only works through an applet name (`sh`, `ash`, ...). The discovery loop
 * therefore keeps the symlink path for BusyBox entries instead of realpath.
 */
const BUSYBOX_DESCRIPTOR = {
  family: 'posix',
  kind: 'posix',
  id: 'busybox-sh',
  label: 'BusyBox sh（POSIX sh）',
  compatible: true,
  note: POSIX_NOTE,
};

/** A copy of the BusyBox entry descriptor. */
export function busyboxDescriptor() {
  return { ...BUSYBOX_DESCRIPTOR };
}

/**
 * Classify a shell executable by its basename (`bash`, `zsh`, `pwsh.exe`, ...).
 * @param {string} name - file basename, with or without `.exe`.
 * @returns {Record<string, unknown> | undefined} the dialect descriptor, or undefined when unknown.
 */
export function classifyPosixBinary(name) {
  const base = String(name ?? '').trim().toLowerCase().replace(/\.exe$/, '');
  if (base.length === 0) return undefined;
  const hit = BINARY_DESCRIPTORS.find((entry) => entry.names.includes(base));
  if (hit === undefined) return undefined;
  const { names: _names, ...descriptor } = hit;
  return { ...descriptor };
}

/** Shorten a directory under the home directory to `~/...` for display. */
function shortenDir(dir, home) {
  if (typeof home === 'string' && home.length > 1 && (dir === home || dir.startsWith(`${home}/`))) {
    return `~${dir.slice(home.length)}`;
  }
  return dir;
}

/**
 * Discover every POSIX shell on this machine.
 *
 * `PATH` is scanned first, then a small set of well-known bin directories, so a
 * host started with a thin PATH (GUI launch, systemd unit) still finds `/bin/sh`
 * or `/bin/bash`. Results are de-duplicated by real path: `/bin/sh -> dash` and
 * `/usr/bin/dash` are one row, not two. Symlinks to BusyBox keep the symlink
 * path (see {@link BUSYBOX_DESCRIPTOR}).
 *
 * @param {object} [options] - host overrides for tests.
 * @param {string} [options.platform] - `process.platform` stand-in.
 * @param {Record<string, string | undefined>} [options.env] - environment (`PATH`, `SHELL`, `HOME`).
 * @param {string} [options.delimiter] - PATH separator.
 * @param {(file: string) => boolean} [options.existsSync] - file existence check.
 * @param {(file: string) => boolean} [options.isFile] - regular-file check.
 * @param {(file: string) => boolean} [options.isExecutable] - executable-permission check.
 * @param {(file: string) => string} [options.realpathSync] - symlink resolver (returns input on failure).
 * @returns {Array<Record<string, unknown>>} shell entries sorted by preference.
 */
export function posixShells(options = {}) {
  const platform = options.platform ?? process.platform;
  const api = platform === 'win32' ? path.win32 : path.posix;
  const env = options.env ?? process.env;
  const delimiter = options.delimiter ?? (platform === 'win32' ? ';' : ':');
  const exists = options.existsSync ?? ((file) => fs.existsSync(file));
  const isFile = options.isFile ?? ((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  const isExecutable = options.isExecutable ?? ((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  const realpath = options.realpathSync ?? ((file) => {
    try {
      return fs.realpathSync.native ? fs.realpathSync.native(file) : fs.realpathSync(file);
    } catch {
      return file;
    }
  });

  const dirs = [];
  const dirSource = new Map();
  const addDir = (dir, source) => {
    if (typeof dir !== 'string' || dir.length === 0) return;
    const normalized = api.normalize(dir);
    if (dirSource.has(normalized)) return;
    dirSource.set(normalized, source);
    dirs.push(normalized);
  };
  for (const dir of String(env.PATH ?? '').split(delimiter)) addDir(dir.trim(), 'path');
  for (const dir of KNOWN_DIRS) addDir(dir, 'well-known');

  const home = String(env.HOME ?? '');
  const entries = [];
  const seenReal = new Set();
  for (const name of DISCOVERY_NAMES) {
    for (const dir of dirs) {
      const candidate = api.join(dir, name);
      if (!exists(candidate) || !isFile(candidate) || !isExecutable(candidate)) continue;
      const real = realpath(candidate);
      const realBase = api.basename(real).toLowerCase().replace(/\.exe$/, '');
      let descriptor;
      let executePath = real;
      let keepPath = false;
      if (realBase === 'busybox') {
        // Only the applet symlinks (`sh`, `ash`) can run commands.
        if (name !== 'sh' && name !== 'ash') continue;
        descriptor = busyboxDescriptor();
        executePath = candidate;
        keepPath = true;
      } else {
        descriptor = classifyPosixBinary(realBase) ?? classifyPosixBinary(name);
      }
      if (descriptor === undefined) continue;
      const key = real.toLowerCase();
      if (seenReal.has(key)) continue;
      seenReal.add(key);
      entries.push({
        path: executePath,
        realPath: real,
        keepPath,
        id: descriptor.id,
        family: descriptor.family,
        kind: descriptor.kind,
        compatible: descriptor.compatible === true,
        ...(descriptor.native === false ? { native: false } : {}),
        label: descriptor.label,
        source: dirSource.get(api.normalize(dir)) ?? 'path',
        ...(descriptor.dialect === undefined ? {} : { dialect: descriptor.dialect }),
        ...(descriptor.note === undefined ? {} : { note: descriptor.note }),
      });
    }
  }

  // Two installs of the same shell (e.g. /usr/bin/bash and /opt/homebrew/bin/bash)
  // need to be tellable apart in the picker.
  const counts = new Map();
  for (const entry of entries) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
  for (const entry of entries) {
    if (counts.get(entry.id) > 1) entry.label = `${entry.label} · ${shortenDir(api.dirname(entry.path), home)}`;
  }

  // The login shell named by $SHELL is what `auto` should prefer over our own
  // bash-first ranking (e.g. zsh on macOS).
  const loginRaw = String(env.SHELL ?? '').trim();
  const loginReal = loginRaw.length > 0 ? realpath(loginRaw).toLowerCase() : '';
  for (const entry of entries) {
    if (loginReal.length > 0 && String(entry.realPath).toLowerCase() === loginReal) entry.login = true;
    delete entry.realPath;
  }

  entries.sort((a, b) =>
    Number(b.compatible) - Number(a.compatible)
    || Number(a.login === true ? 0 : 1) - Number(b.login === true ? 0 : 1)
    || (FAMILY_RANK[a.family] ?? 9) - (FAMILY_RANK[b.family] ?? 9)
    || a.label.localeCompare(b.label, undefined, { numeric: true }));
  return entries;
}

/**
 * Sort discovered shells into picker and `auto` preference order (in place).
 *
 * Compatible entries always come first; inside them the tiers are: embedded
 * Niubash, native POSIX-family (login shell first, then bash, zsh, ksh, POSIX
 * sh), WSL, PowerShell. Windows entries have no `family`, so they keep
 * their original bash-before-WSL-before-PowerShell order, and the Git for
 * Windows `usr\bin` bash still wins over the `bin` shim.
 * @param {Array<Record<string, unknown>>} shells - discovered entries.
 * @returns {Array<Record<string, unknown>>} the same array, sorted.
 */
export function orderShells(shells) {
  const tier = (shell) => (shell.id === 'embedded-niu' ? 0 : isPowerShell(shell) ? 3 : isWslLauncher(shell) ? 2 : shell.native === false ? 4 : 1);
  const familyRank = (shell) => (shell.login === true ? -1 : FAMILY_RANK[shell.family] ?? 0);
  const shim = (shell) => (/[\\/]bin[\\/]bash\.exe$/i.test(shell.path) && !/[\\/]usr[\\/]bin[\\/]/i.test(shell.path) ? 1 : 0);
  shells.sort((a, b) =>
    Number(b.compatible) - Number(a.compatible)
    || tier(a) - tier(b)
    || familyRank(a) - familyRank(b)
    || shim(a) - shim(b)
    || a.label.localeCompare(b.label, undefined, { numeric: true }));
  return shells;
}
