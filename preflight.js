/**
 * dsh-shell-switch — host-side preflight checks.
 *
 * Two failures are much easier to explain before a process starts than from
 * the raw spawn error afterwards:
 *
 *  - a manually entered shell path that is missing, a directory, contains an
 *    unexpanded variable, or points at a non-shell file;
 *  - a working directory that is missing, is not a directory, or cannot be
 *    entered.
 *
 * This module only uses `node:fs`, `node:os` and `node:path` so the checks can
 * be exercised without loading the DSH host.
 *
 * @module dsh-shell-switch/preflight
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VARIABLE_TOKEN = /%[^%]+%|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/;
const TILDE_PREFIX = /^~($|[\\/])/;

/** The path implementation matching a platform's display syntax. */
function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Compare two display paths the way the platform does. */
function samePath(a, b, platform) {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Append one candidate unless it duplicates an earlier one. */
function addUnique(list, value, platform) {
  if (typeof value !== 'string' || value.length === 0) return;
  if (list.some((entry) => samePath(entry, value, platform))) return;
  list.push(value);
}

/**
 * Expand the variable forms a user may type into a shell path, for diagnostics
 * only. The caller still requires a concrete path that exists on disk.
 * @param {string} rawPath - the user's path text.
 * @param {{platform?: string, env?: Record<string, string | undefined>, homedir?: string}} [options] - lookup overrides.
 * @returns {string | undefined} the expanded text when something changed, otherwise undefined.
 */
export function expandShellPath(rawPath, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();
  let value = String(rawPath ?? '');
  let changed = false;
  if (TILDE_PREFIX.test(value) && typeof homedir === 'string' && homedir.length > 0) {
    value = `${homedir}${value.slice(1)}`;
    changed = true;
  }
  if (env !== null && typeof env === 'object') {
    value = value.replace(/%([^%]+)%/g, (match, name) => {
      if (!Object.prototype.hasOwnProperty.call(env, name) || env[name] === undefined) return match;
      changed = true;
      return String(env[name]);
    });
    value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, bare) => {
      const name = braced ?? bare;
      if (!Object.prototype.hasOwnProperty.call(env, name) || env[name] === undefined) return match;
      changed = true;
      return String(env[name]);
    });
  }
  return changed ? value : undefined;
}

/** Does the text still look like it contains an unexpanded variable? */
export function hasPathVariable(value) {
  const text = String(value ?? '');
  return VARIABLE_TOKEN.test(text) || TILDE_PREFIX.test(text);
}

/**
 * Format the locations a path diagnosis checked, for error text.
 * @param {string[]} checked - candidate paths.
 * @returns {string} e.g. `已检查：a、b`, or an empty string.
 */
export function formatCheckedPaths(checked) {
  const paths = [...new Set((Array.isArray(checked) ? checked : [])
    .filter((entry) => typeof entry === 'string' && entry.length > 0))];
  return paths.length === 0 ? '' : `已检查：${paths.join('、')}`;
}

/** Append the checked-locations note without producing double punctuation. */
function withChecked(message, checked) {
  const note = formatCheckedPaths(checked);
  if (note.length === 0) return message;
  const body = String(message).replace(/[。；;]+$/, '');
  return `${body}（${note}）。`;
}

/**
 * Check a manually entered shell path and explain exactly what is wrong.
 *
 * On Windows a missing `.exe` is also tried so a path copied without the
 * extension still works. Variables and `~` are never expanded silently: they
 * produce a diagnostic with the expanded suggestion instead.
 * @param {string} rawPath - path text from the settings page or selection.
 * @param {{platform?: string, env?: Record<string, string | undefined>, cwd?: string, homedir?: string}} [options] - host context.
 * @returns {{ok: true, path: string, input: string, checked: string[]} | {ok: false, code: string, message: string, checked: string[], suggestion?: string}} the diagnosis.
 */
export function diagnoseShellPath(rawPath, options = {}) {
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const homedir = options.homedir ?? os.homedir();
  const input = String(rawPath ?? '');
  const fail = (code, message, checked = [], extra = {}) => ({
    ok: false,
    code,
    message,
    checked: [...new Set(checked.filter((entry) => typeof entry === 'string' && entry.length > 0))],
    ...extra,
  });
  if (input.trim().length === 0) return fail('empty', '路径为空，请填写可执行文件的完整路径。');
  if (/[\u0000-\u001f]/.test(input)) return fail('invalid-path', `路径包含无效字符：${JSON.stringify(input)}`);

  let absolute;
  try {
    absolute = api.isAbsolute(input) ? api.normalize(input) : api.resolve(cwd, input);
  } catch {
    absolute = input;
  }
  const candidates = [];
  addUnique(candidates, input, platform);
  addUnique(candidates, absolute, platform);
  if (platform === 'win32') {
    // Copying `C:\...\bash.exe` as `C:\...\bash` is a common slip; check the
    // usual extension while keeping the original text in the diagnostics.
    const extensionless = [...candidates];
    for (const candidate of extensionless) {
      if (/[\\/]$/.test(candidate)) continue;
      let base;
      try { base = api.basename(candidate); } catch { base = ''; }
      if (base.length === 0 || base.endsWith('.') || api.extname(base) !== '') continue;
      addUnique(candidates, `${candidate}.exe`, platform);
    }
  }

  let file;
  let directory;
  let other;
  const errors = [];
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) file ??= candidate;
      else if (stat.isDirectory()) directory ??= candidate;
      else other ??= candidate;
    } catch (error) {
      errors.push({ candidate, code: error?.code, message: String(error?.message ?? error) });
    }
  }

  if (file !== undefined) {
    if (platform !== 'win32') {
      try {
        fs.accessSync(file, fs.constants.X_OK);
      } catch {
        return fail(
          'not-executable',
          withChecked(`文件存在，但没有执行权限：${file}。请先给它加上可执行权限（chmod +x）`, candidates),
          candidates,
        );
      }
    }
    let real = file;
    try {
      real = (fs.realpathSync.native ?? fs.realpathSync)(file);
    } catch {
      // Keep the path that actually exists when realpath is unavailable.
    }
    return { ok: true, path: real, input, checked: candidates };
  }
  if (directory !== undefined) {
    return fail('directory', withChecked(`路径是文件夹，不是可执行的 Shell 文件：${directory}`, candidates), candidates);
  }
  if (other !== undefined) {
    return fail('not-file', withChecked(`路径不是普通文件，不能作为 Shell：${other}`, candidates), candidates);
  }

  if (hasPathVariable(input)) {
    const expanded = expandShellPath(input, { platform, env, homedir });
    let message = `路径里包含未展开的变量或 ~，不能直接作为实际路径：${input}`;
    let suggestion;
    if (expanded !== undefined && expanded !== input && !hasPathVariable(expanded)) {
      const expandedAbs = api.isAbsolute(expanded) ? api.normalize(expanded) : api.resolve(cwd, expanded);
      suggestion = expandedAbs;
      let state = '不存在';
      try {
        const stat = fs.statSync(expandedAbs);
        state = stat.isFile() ? '是文件' : stat.isDirectory() ? '是文件夹' : '不是普通文件';
      } catch {
        if (platform === 'win32' && api.extname(expandedAbs) === '') {
          try {
            if (fs.statSync(`${expandedAbs}.exe`).isFile()) {
              suggestion = `${expandedAbs}.exe`;
              state = '是文件';
            }
          } catch {
            // Stay with the extensionless suggestion.
          }
        }
      }
      message += `。按当前环境展开后是 ${suggestion}（${state}）；请直接填写实际路径`;
    } else {
      message += '。请把环境变量或 ~ 换成实际路径';
    }
    return fail(
      'unexpanded-variable',
      withChecked(message, candidates),
      candidates,
      suggestion === undefined ? {} : { suggestion },
    );
  }

  const codes = new Set(errors.map((entry) => entry.code).filter(Boolean));
  let code = 'not-found';
  let reason;
  if (codes.has('EACCES') || codes.has('EPERM')) {
    code = 'inaccessible';
    reason = `无法访问该路径（权限不足）：${input}`;
  } else if (codes.has('ENOTDIR')) {
    code = 'invalid-path';
    reason = `路径中有一级不是文件夹：${input}`;
  } else if (codes.has('ENAMETOOLONG')) {
    code = 'invalid-path';
    reason = `路径过长：${input}`;
  } else if (codes.has('ELOOP')) {
    code = 'invalid-path';
    reason = `路径包含循环符号链接：${input}`;
  } else if (codes.has('EINVAL')) {
    code = 'invalid-path';
    reason = `路径格式无效：${input}`;
  } else {
    reason = `路径不存在：${input}`;
  }
  if (!/[\\/]/.test(input) && !/^[A-Za-z]:/.test(input)) {
    reason += '。手动添加需要完整路径（例如 D:\\tools\\git\\bin\\bash.exe），不能只写文件名';
  } else if (platform === 'win32' && /^\//.test(input)) {
    reason += '。这看起来像 WSL 内部路径；这里要填写 Windows 可执行文件路径（例如 C:\\...）';
  }
  return fail(code, withChecked(reason, candidates), candidates);
}

/** Pick the stable error code for a failed working-directory stat/access. */
function workdirErrorCode(error) {
  switch (error?.code) {
    case 'ENOENT': return 'not-found';
    case 'ENOTDIR': return 'invalid-path';
    case 'EACCES':
    case 'EPERM': return 'inaccessible';
    case 'ENAMETOOLONG': return 'invalid-path';
    case 'ELOOP': return 'invalid-path';
    default: return 'unavailable';
  }
}

/** Build the human explanation for a failed working-directory stat. */
function describeWorkdirError(error, raw, absolute, options, prefix, checked) {
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  const cwd = options.cwd ?? process.cwd();
  const code = error?.code;
  let reason;
  if (code === 'ENOENT') {
    reason = `目录不存在：${raw}`;
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed !== raw) {
      try {
        const trimmedAbs = api.isAbsolute(trimmed) ? api.normalize(trimmed) : api.resolve(cwd, trimmed);
        if (fs.statSync(trimmedAbs).isDirectory()) {
          reason += `。路径首尾有空白，去掉空白后的目录存在：${trimmedAbs}`;
        }
      } catch {
        // No whitespace-only explanation applies.
      }
    }
    if (platform === 'win32' && options.isWsl === true && /^\//.test(raw)) {
      reason += '。这是 WSL 内部路径；工作目录要填写本机 Windows 路径（例如 D:\\work\\project）';
    }
  } else if (code === 'ENOTDIR') {
    reason = `路径中有一级不是文件夹：${raw}`;
  } else if (code === 'EACCES' || code === 'EPERM') {
    reason = `无法访问工作目录（权限不足）：${raw}`;
  } else if (code === 'ENAMETOOLONG') {
    reason = `工作目录路径过长：${raw}`;
  } else if (code === 'ELOOP') {
    reason = `工作目录路径包含循环符号链接：${raw}`;
  } else if (code === 'EINVAL') {
    reason = `工作目录路径格式无效：${raw}`;
  } else {
    reason = `无法使用工作目录：${raw}（${String(error?.message ?? error)}）`;
  }
  return withChecked(`${prefix}${reason}`, checked);
}

/**
 * Check a working directory before a shell or background job starts.
 *
 * A relative path is resolved against `options.cwd` (default the host process
 * working directory) so callers pass the same directory spawn will use. An
 * unexpanded variable or `~` is reported as such, never expanded silently.
 * @param {string} workdir - the requested working directory.
 * @param {{platform?: string, cwd?: string, env?: Record<string, string | undefined>, homedir?: string, shellLabel?: string, isWsl?: boolean}} [options] - host context.
 * @returns {{ok: true, cwd: string, checked: string[]} | {ok: false, code: string, message: string, checked: string[]}} the diagnosis.
 */
export function diagnoseWorkdir(workdir, options = {}) {
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();
  const raw = String(workdir ?? '');
  const shellLabel = typeof options.shellLabel === 'string' ? options.shellLabel.trim() : '';
  const label = shellLabel.length > 0 ? `（当前 shell：${shellLabel}）` : '';
  const prefix = `工作目录不可用${label}：`;
  const fail = (code, message, checked = []) => ({ ok: false, code, message, checked });

  if (raw.trim().length === 0) return fail('empty', `${prefix}路径为空。`);
  if (/[\u0000-\u001f]/.test(raw)) return fail('invalid-path', `${prefix}路径包含无效字符：${JSON.stringify(raw)}`);

  let absolute;
  try {
    absolute = api.isAbsolute(raw) ? api.normalize(raw) : api.resolve(cwd, raw);
  } catch {
    absolute = raw;
  }
  const checked = [];
  addUnique(checked, raw, platform);
  addUnique(checked, absolute, platform);

  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch (error) {
    if ((error?.code === 'ENOENT' || error?.code === 'ENOTDIR') && hasPathVariable(raw)) {
      const expanded = expandShellPath(raw, { platform, env, homedir });
      let message = `路径包含未展开的变量或 ~：${raw}`;
      if (expanded !== undefined && expanded !== raw) {
        const expandedAbs = api.isAbsolute(expanded) ? api.normalize(expanded) : api.resolve(cwd, expanded);
        let state = '该目录也不存在';
        try {
          const expandedStat = fs.statSync(expandedAbs);
          state = expandedStat.isDirectory()
            ? '目录存在，请直接填写该路径'
            : '该路径不是文件夹';
        } catch {
          // Keep the missing-directory wording.
        }
        message += `；按当前环境展开后是 ${expandedAbs}（${state}）`;
      } else {
        message += '；请把环境变量或 ~ 换成实际目录路径';
      }
      return fail('unexpanded-variable', withChecked(`${prefix}${message}`, checked), checked);
    }
    return fail(
      workdirErrorCode(error),
      describeWorkdirError(error, raw, absolute, { ...options, platform }, prefix, checked),
      checked,
    );
  }
  if (!stat.isDirectory()) {
    return fail(
      'not-directory',
      withChecked(`${prefix}路径不是文件夹${stat.isFile() ? '（这是一个文件）' : ''}：${raw}`, checked),
      checked,
    );
  }
  if (platform !== 'win32') {
    try {
      fs.accessSync(absolute, fs.constants.X_OK);
    } catch {
      return fail('inaccessible', withChecked(`${prefix}无法进入工作目录（权限不足）：${absolute}`, checked), checked);
    }
  }
  return { ok: true, cwd: absolute, checked };
}
