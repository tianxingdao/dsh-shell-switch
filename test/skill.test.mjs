/**
 * Tests for the on-demand troubleshooting skill asset and its provider.
 *
 * The provider is pure enough to exercise without a DSH host: listing exposes
 * only metadata, loading re-reads the packaged Markdown, and a missing or
 * malformed file degrades to "skill unavailable" instead of breaking sessions.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SKILL_FILE,
  SKILL_NAME,
  SKILL_PROVIDER,
  SKILL_RANK,
  SKILL_SOURCE,
  createTroubleshootingSkillProvider,
  installTroubleshootingSkill,
  parseSkillMarkdown,
  registerTroubleshootingSkill,
} from '../skill.js';

const SOURCE = fs.readFileSync(SKILL_FILE, 'utf8');

test('the packaged skill has valid metadata and complete troubleshooting coverage', () => {
  const parsed = parseSkillMarkdown(SOURCE, SKILL_FILE);
  assert.equal(parsed.name, SKILL_NAME);
  assert.ok(parsed.description.includes('dsh-shell-switch'));
  assert.ok(parsed.description.length > 80 && parsed.description.length <= 500, 'catalog description stays compact');
  for (const token of [
    'shell-switch.json',
    'shellPath',
    'customPaths',
    '状态详情',
    'Win32 5',
    'diagnose-windows-sandbox-acl',
    'bg_start',
    'bg_output',
    'bg_kill',
    'sandbox_permissions',
    'promptOnTimeout'.replace('prompt', 'promote'),
    'officialRetain',
    'dsh-better-sidebar',
    'niubash',
    '1.5.7',
    'PowerShell',
    'WSL',
  ]) {
    assert.ok(parsed.content.includes(token), `skill mentions ${token}`);
  }
  assert.ok(parsed.content.length > 1500 && parsed.content.length < 12000, 'guide is on-demand and not bloated');
  assert.ok(!parsed.content.includes('---\nname:'), 'frontmatter is stripped from the body');
});

test('frontmatter parsing accepts CRLF and quoted descriptions', () => {
  const raw = [
    '---',
    'name: sample-skill',
    "description: 'It''s a test'",
    '---',
    '',
    '# Body',
    '',
  ].join('\r\n');
  const parsed = parseSkillMarkdown(raw);
  assert.deepEqual(parsed, {
    name: 'sample-skill',
    description: "It's a test",
    content: '# Body',
  });
  assert.throws(() => parseSkillMarkdown('# no frontmatter'), /missing frontmatter/);
  assert.throws(() => parseSkillMarkdown('---\nname: Bad_Name\ndescription: x\n---\nbody'), /invalid skill name/);
  assert.throws(() => parseSkillMarkdown('---\nname: ok\n---\nbody'), /missing description/);
});

test('the provider exposes metadata in list and loads the full body only in get', async () => {
  const provider = createTroubleshootingSkillProvider();
  assert.equal(provider.name, SKILL_PROVIDER);
  const candidates = await provider.list({});
  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  assert.equal(candidate.name, SKILL_NAME);
  assert.equal(candidate.provider, SKILL_PROVIDER);
  assert.equal(candidate.source, SKILL_SOURCE);
  assert.equal(candidate.rank, SKILL_RANK);
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true });
  assert.ok(candidate.description.includes('dsh-shell-switch'));
  assert.equal(candidate.content, undefined, 'catalog entries do not carry the body');

  const loaded = await provider.get(candidate, {});
  assert.equal(loaded.name, SKILL_NAME);
  assert.equal(loaded.provider, SKILL_PROVIDER);
  assert.equal(loaded.source, SKILL_SOURCE);
  assert.equal(loaded.content, parseSkillMarkdown(SOURCE).content);
  assert.equal(loaded.rank, undefined, 'the full definition omits provider-only rank');
  assert.equal(loaded.locator, undefined, 'the full definition omits the opaque locator');
});

test('a temporary skill file is read on demand and disappears cleanly when removed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-switch-skill-'));
  const file = path.join(dir, 'SKILL.md');
  try {
    fs.writeFileSync(file, `---\nname: ${SKILL_NAME}\ndescription: test skill\n---\n\nbody one\n`, 'utf8');
    const provider = createTroubleshootingSkillProvider({ file, rank: 321 });
    const candidate = (await provider.list({}))[0];
    assert.equal(candidate.rank, 321);
    assert.equal((await provider.get(candidate, {})).content, 'body one');

    fs.writeFileSync(file, `---\nname: ${SKILL_NAME}\ndescription: test skill\n---\n\nbody two\n`, 'utf8');
    assert.equal((await provider.get(candidate, {})).content, 'body two', 'body edits show on the next load');

    fs.writeFileSync(file, '---\nname: other-name\ndescription: test skill\n---\n\nbody\n', 'utf8');
    assert.equal(await provider.get(candidate, {}), undefined, 'renamed file is no longer loadable');

    fs.rmSync(file);
    assert.equal(await provider.get(candidate, {}), undefined, 'missing file is no longer loadable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider creation rejects a missing or mismatched packaged skill', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-switch-skill-bad-'));
  try {
    const missing = path.join(dir, 'missing.md');
    assert.throws(() => createTroubleshootingSkillProvider({ file: missing }), /ENOENT/);
    const wrong = path.join(dir, 'wrong.md');
    fs.writeFileSync(wrong, '---\nname: wrong-name\ndescription: x\n---\nbody\n', 'utf8');
    assert.throws(() => createTroubleshootingSkillProvider({ file: wrong }), /expected skill/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installing the skill registers a provider and tolerates hosts without skills', async () => {
  let factory;
  const registry = {
    registerProvider(create) {
      factory = create;
      return () => {};
    },
  };
  assert.equal(installTroubleshootingSkill(registry), true);
  assert.equal(typeof factory, 'function');
  const control = { signal: new AbortController().signal, invalidate() {} };
  const provider = factory(control);
  assert.equal(provider.name, SKILL_PROVIDER);
  assert.equal((await provider.list({})).length, 1);

  assert.equal(installTroubleshootingSkill(undefined), false);
  assert.equal(installTroubleshootingSkill({}), false);
  assert.equal(installTroubleshootingSkill(null), false);
});

test('the plugin hook waits for ctx.skills, registers once, and logs failures safely', () => {
  // 1) No skills service / no inject hook: both are quiet no-ops.
  const messages = [];
  const debug = (...parts) => messages.push(parts.join(' '));
  assert.equal(registerTroubleshootingSkill(undefined, { debug }), false);
  let injectedNames;
  let cb;
  const fakeCtx = {
    inject(names, callback) {
      injectedNames = names;
      cb = callback;
    },
  };
  assert.equal(registerTroubleshootingSkill(fakeCtx, { debug }), true);
  assert.deepEqual(injectedNames, ['skills']);

  // 2) The callback registers a provider with the injected registry.
  let factory;
  const registry = {
    registerProvider(create) {
      factory = create;
      return () => {};
    },
  };
  cb({ skills: registry });
  assert.equal(typeof factory, 'function');
  assert.equal(factory().name, SKILL_PROVIDER);
  assert.ok(messages.some((line) => line.includes('skill-registered')));

  // 3) A broken registry or missing registerProvider never escapes the hook.
  cb({ skills: {} });
  assert.ok(messages.some((line) => line.includes('skill-unavailable')));
  cb({ skills: { registerProvider() { throw new Error('duplicate provider'); } } });
  assert.ok(messages.some((line) => line.includes('skill-register-failed') && line.includes('duplicate provider')));

  // 4) inject itself throwing is contained too.
  assert.equal(registerTroubleshootingSkill({ inject() { throw new Error('bad host'); } }, { debug }), false);
});

test('the package whitelist ships the skill module and Markdown asset', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.files.includes('skill.js'));
  assert.ok(manifest.files.includes('skills/'));
  assert.ok(fs.existsSync(SKILL_FILE));
});
