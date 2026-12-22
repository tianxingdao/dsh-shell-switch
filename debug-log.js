/**
 * Bounded diagnostic log for the Host half.
 *
 * The plugin used to append forever to a temp file; a long-lived Harness
 * could grow it without limit. This helper keeps the newest tail and trims
 * the file in place once it is over the cap, while every write stays
 * best-effort and never breaks activation.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Maximum size of the debug log before it is trimmed. */
export const DEBUG_LOG_MAX_BYTES = 1024 * 1024;
/** How much of the newest tail is kept after a trim. */
export const DEBUG_LOG_KEEP_BYTES = 256 * 1024;

/** The per-user temporary debug log file. */
export function debugLogFile() {
  return path.join(os.tmpdir(), 'dsh-shell-switch-debug.log');
}

/**
 * Trim one debug log in place, keeping its newest complete lines.
 * @param {string} file - log file path.
 * @param {{maxBytes?: number, keepBytes?: number}} [options] - limits.
 * @returns {boolean} true when the file was trimmed.
 */
export function trimDebugLog(file, options = {}) {
  const maxBytes = Math.max(256, Number(options.maxBytes) || DEBUG_LOG_MAX_BYTES);
  const keepBytes = Math.max(128, Math.min(Number(options.keepBytes) || DEBUG_LOG_KEEP_BYTES, maxBytes));
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  if (stat.size <= maxBytes) return false;
  try {
    const keep = Math.min(keepBytes, stat.size);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(keep);
    try {
      fs.readSync(fd, buf, 0, keep, stat.size - keep);
    } finally {
      fs.closeSync(fd);
    }
    let text = buf.toString('utf8');
    // Drop the possibly partial first line so the file always starts cleanly.
    const newline = text.indexOf('\n');
    if (stat.size > keep && newline >= 0) text = text.slice(newline + 1);
    const marker = `${new Date().toISOString()} [debug log trimmed; older lines removed]\n`;
    fs.writeFileSync(file, marker + text, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Append one line, trimming first when the file is over its cap.
 * @param {string} line - complete line including its newline.
 * @param {{file?: string, maxBytes?: number, keepBytes?: number}} [options] - target and limits.
 * @returns {boolean} true when the line was written.
 */
export function appendDebugLog(line, options = {}) {
  const file = typeof options.file === 'string' && options.file.length > 0 ? options.file : debugLogFile();
  try {
    trimDebugLog(file, options);
    fs.appendFileSync(file, String(line), 'utf8');
    return true;
  } catch {
    return false;
  }
}
