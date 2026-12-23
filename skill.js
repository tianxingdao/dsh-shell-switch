/**
 * On-demand troubleshooting skill for dsh-shell-switch.
 *
 * The skill is contributed as a bundled DSH skill: only its name and short
 * description enter a session's skill catalog, and the full Markdown guide is
 * loaded when the model or user asks for it. Project and user skills with the
 * same name take precedence because the candidate uses the bundled rank.
 *
 * @module dsh-shell-switch/skill
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** Kebab-case skill name. */
export const SKILL_NAME = 'troubleshoot-shell-switch';
/** Provider name registered with `ctx.skills`. */
export const SKILL_PROVIDER = 'dsh-shell-switch';
/** Discovery source bucket for the packaged skill. */
export const SKILL_SOURCE = 'bundled';
/**
 * Bundled rank in DSH's skill registry: project and user skills with the same
 * name win, while the skill still appears in every session's catalog.
 */
export const SKILL_RANK = 600;
/** Packaged skill file; also used as the provider locator. */
export const SKILL_FILE = fileURLToPath(new URL('./skills/troubleshoot-shell-switch/SKILL.md', import.meta.url));

/** Unquote one simple YAML scalar used in skill frontmatter. */
function unquoteScalar(value) {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
}

/**
 * Parse the packaged skill Markdown: frontmatter metadata plus instruction body.
 * Only the two scalar keys this plugin needs are read, so no YAML dependency is
 * added to the plugin.
 * @param {string} raw - the SKILL.md content.
 * @param {string} [source] - file path or label used in validation errors.
 * @returns {{name: string, description: string, content: string}} parsed skill.
 */
export function parseSkillMarkdown(raw, source = 'skill') {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) throw new Error(`${source}: missing frontmatter`);
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (pair === null) continue;
    fields[pair[1]] = unquoteScalar(pair[2]);
  }
  const name = fields.name ?? '';
  const description = fields.description ?? '';
  const content = text.slice(match[0].length).trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error(`${source}: invalid skill name`);
  }
  if (description.length === 0) throw new Error(`${source}: missing description`);
  if (content.length === 0) throw new Error(`${source}: empty skill body`);
  return { name, description, content };
}

/**
 * Build the provider that exposes the packaged troubleshooting skill.
 * The body is re-read on every load so edits made while the package is linked
 * (development installs) take effect on the next invocation. Missing or
 * unreadable files fail closed as an unavailable skill instead of breaking the
 * session.
 * @param {{file?: string, rank?: number}} [options] - overrides for tests or embedding.
 * @returns {object} a DSH `SkillProvider`.
 */
export function createTroubleshootingSkillProvider(options = {}) {
  const file = typeof options.file === 'string' && options.file.length > 0 ? options.file : SKILL_FILE;
  const rank = Number.isFinite(options.rank) ? options.rank : SKILL_RANK;
  const parsed = parseSkillMarkdown(fs.readFileSync(file, 'utf8'), file);
  if (parsed.name !== SKILL_NAME) {
    throw new Error(`${file}: expected skill "${SKILL_NAME}", found "${parsed.name}"`);
  }
  const candidate = {
    name: parsed.name,
    description: parsed.description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: SKILL_PROVIDER,
    source: SKILL_SOURCE,
    rank,
    locator: file,
  };
  return {
    name: SKILL_PROVIDER,
    list: () => Promise.resolve([candidate]),
    async get(entry, lookup = {}) {
      let raw;
      try {
        raw = await fsp.readFile(file, { encoding: 'utf8', signal: lookup?.signal });
      } catch (error) {
        if (lookup?.signal?.aborted === true) throw error;
        return undefined;
      }
      let latest;
      try {
        latest = parseSkillMarkdown(raw, file);
      } catch {
        return undefined;
      }
      if (latest.name !== candidate.name) return undefined;
      const { rank: _rank, locator: _locator, ...summary } = entry ?? candidate;
      return { ...summary, content: latest.content };
    },
  };
}

/**
 * Register the skill when the host provides `ctx.skills`.
 * @param {object|undefined} skills - the optional skill registry service.
 * @param {{file?: string, rank?: number}} [options] - provider options.
 * @returns {boolean} whether a provider was registered.
 */
export function installTroubleshootingSkill(skills, options = {}) {
  if (skills === undefined || skills === null || typeof skills.registerProvider !== 'function') return false;
  const provider = createTroubleshootingSkillProvider(options);
  skills.registerProvider(() => provider);
  return true;
}

/**
 * Wait for DSH's optional `ctx.skills` service and register the provider.
 * A host without a skill registry keeps loading normally; a broken skill asset
 * or duplicate provider only logs a debug line and never blocks the shell tools.
 * @param {object} ctx - the plugin context.
 * @param {{file?: string, rank?: number, debug?: (...parts: unknown[]) => void}} [options] - provider and logging options.
 * @returns {boolean} whether `ctx.inject` accepted the registration hook.
 */
export function registerTroubleshootingSkill(ctx, options = {}) {
  if (ctx === undefined || ctx === null || typeof ctx.inject !== 'function') return false;
  const debug = typeof options.debug === 'function' ? options.debug : () => {};
  try {
    ctx.inject(['skills'], (serviceCtx) => {
      try {
        const skills = serviceCtx?.skills ?? serviceCtx?.get?.('skills');
        if (installTroubleshootingSkill(skills, options)) debug('skill-registered', SKILL_NAME);
        else debug('skill-unavailable', 'skills.registerProvider not available');
      } catch (error) {
        debug('skill-register-failed', String(error?.stack ?? error));
      }
    });
    return true;
  } catch (error) {
    debug('skill-register-failed', String(error?.stack ?? error));
    return false;
  }
}
