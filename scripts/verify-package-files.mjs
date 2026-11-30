/**
 * Fail the release when a shipped module is missing from the package.
 *
 * `files` is a whitelist, so adding a module that another shipped file imports
 * silently produces a tarball that throws on load — this happened in 0.4.4,
 * where `index.js` imported `./terminal.js` that `files` did not list. This
 * check resolves every relative import of every shipped module (and every
 * `exports` target) against the same whitelist npm uses.
 *
 * Runs from `npm run check`, so it gates both CI-less pushes and
 * `prepublishOnly`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const patterns = Array.isArray(manifest.files) ? manifest.files : [];

/** Does the `files` whitelist ship this root-relative path? */
function shipped(file) {
  const normalized = file.replaceAll('\\', '/');
  return patterns.some((pattern) => {
    const rule = String(pattern).replaceAll('\\', '/');
    if (rule.endsWith('/')) return normalized.startsWith(rule);
    if (!rule.includes('*')) return normalized === rule;
    const source = rule.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
    return new RegExp(`^${source}$`).test(normalized);
  });
}

const missing = [];

// 1) Every relative import of every shipped module must also ship.
for (const file of patterns.filter((pattern) => String(pattern).endsWith('.js'))) {
  const absolute = path.join(root, file);
  if (!fs.existsSync(absolute)) {
    missing.push(`${file} is listed in "files" but does not exist`);
    continue;
  }
  const source = fs.readFileSync(absolute, 'utf8');
  const specifiers = [
    ...source.matchAll(/(?:^|[^\w$.])import\s*(?:[\s\S]*?\sfrom\s*)?['"](\.[^'"]+)['"]/g),
    ...source.matchAll(/\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g),
    ...source.matchAll(/\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g),
  ].map((match) => match[1]);
  for (const specifier of new Set(specifiers)) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file.replaceAll('\\', '/')), specifier));
    if (!shipped(resolved)) missing.push(`${file} imports ${specifier}, but "files" does not ship ${resolved}`);
  }
}

// 2) Every `exports` target must ship, or the subpath resolves to nothing.
for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
  const value = typeof target === 'string' ? target : Object.values(target ?? {})[0];
  if (typeof value !== 'string') continue;
  const relative = path.posix.normalize(value.replace(/^\.\//, ''));
  if (!shipped(relative) && !relative.includes('*')) {
    missing.push(`exports["${subpath}"] points at ${relative}, but "files" does not ship it`);
  }
}

if (missing.length > 0) {
  console.error('package files check failed:');
  for (const problem of missing) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`package files check ok (${patterns.length} patterns)`);
