/**
 * In-memory per-conversation shell overrides.
 *
 * The Settings page owns the global default (persisted in `shell-switch.json`).
 * A conversation can override it for itself — the composer switch writes here
 * instead of changing the global choice. Overrides are deliberately memory
 * only: closing the conversation, reloading the Host, or restarting DSH drops
 * them and the conversation follows the global selection again.
 *
 * Entries are bounded (LRU by write time) so a long-lived Host cannot grow the
 * map without limit when conversations are opened and closed.
 *
 * @module dsh-shell-switch/session-selection
 */

/** Default maximum number of remembered conversations. */
export const DEFAULT_SESSION_SELECTION_LIMIT = 200;

/** Largest session id accepted (defensive cap for HTTP input). */
const MAX_SESSION_ID_LENGTH = 256;

/** Normalize a conversation id; anything unusable becomes an empty string. */
function cleanSessionId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return id.length > 0 && id.length <= MAX_SESSION_ID_LENGTH ? id : '';
}

/** Normalize one stored selection, keeping only a path and optional distro. */
function cleanSelection(value) {
  if (value === null || typeof value !== 'object') return null;
  const path = typeof value.path === 'string' ? value.path.trim() : '';
  if (path.length === 0) return null;
  const distro = typeof value.distro === 'string' ? value.distro.trim() : '';
  return distro.length > 0 ? { path, distro } : { path };
}

/**
 * Create one bounded in-memory map of conversation → shell override.
 * @param {number} [limit] - maximum entries remembered (default 200).
 * @returns {{get: (sessionId: unknown) => {path: string, distro?: string} | null, set: (sessionId: unknown, selection: unknown) => {path: string, distro?: string} | null, clear: (sessionId: unknown) => boolean, size: () => number, clearAll: () => void}} the store.
 */
export function createSessionSelectionStore(limit = DEFAULT_SESSION_SELECTION_LIMIT) {
  const cap = Number.isFinite(limit) && limit > 0
    ? Math.floor(limit)
    : DEFAULT_SESSION_SELECTION_LIMIT;
  /** @type {Map<string, {path: string, distro?: string}>} */
  const entries = new Map();

  return {
    get(sessionId) {
      const id = cleanSessionId(sessionId);
      if (id.length === 0) return null;
      const value = entries.get(id);
      return value === undefined ? null : { ...value };
    },
    set(sessionId, selection) {
      const id = cleanSessionId(sessionId);
      const value = cleanSelection(selection);
      if (id.length === 0 || value === null) return null;
      entries.delete(id);
      entries.set(id, value);
      while (entries.size > cap) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return { ...value };
    },
    clear(sessionId) {
      const id = cleanSessionId(sessionId);
      return id.length === 0 ? false : entries.delete(id);
    },
    size() {
      return entries.size;
    },
    clearAll() {
      entries.clear();
    },
  };
}
