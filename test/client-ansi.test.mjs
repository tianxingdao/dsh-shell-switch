/**
 * Regression tests for the browser log/terminal sanitizers embedded in
 * client.js. The helpers live inside the module factory, so read the two pure
 * functions straight out of the shipped source and evaluate them here.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8');
const start = source.indexOf('    function stripAnsi(text) {');
const end = source.indexOf('    const toolCardStyles', start);
assert.ok(start >= 0 && end > start, 'client.js exposes the ANSI helpers');
const { stripAnsi, stripNonSgrAnsi } = new Function(
  `${source.slice(start, end)}\nreturn { stripAnsi, stripNonSgrAnsi };`,
)();

test('stripAnsi removes terminal control sequences and keeps visible text', () => {
  const text = [
    '\u001b[32mVITE\u001b[39m ready',
    '\u001b]0;window title\u0007after title',
    '\u001b]8;;https://example.test\u001b\\link\u001b]8;;\u001b\\',
    '\u001b[?25lprivate\u001b[?25h',
    '\u001b(Bcharset\u001b7saved\u001b8',
    '\u001bPdcs data\u001b\\tail',
  ].join('\n');
  assert.equal(stripAnsi(text), 'VITE ready\nafter title\nlink\nprivate\ncharsetsaved\ntail');
});

test('stripNonSgrAnsi keeps SGR colors and drops everything else', () => {
  const text = '\u001b[38;5;196mred\u001b[0m \u001b]0;title\u0007 \u001b[?25h \u001b(Bx \u001b7y';
  assert.equal(stripNonSgrAnsi(text), '\u001b[38;5;196mred\u001b[0m   x y');
});

test('unterminated and truncated control sequences do not leak on screen', () => {
  assert.equal(stripAnsi('before\u001b[3'), 'before');
  assert.equal(stripAnsi('before\u001b]0;unterminated'), 'before');
  assert.equal(stripAnsi('before\u001bPunterminated'), 'before');
  assert.equal(stripAnsi('before\u001b'), 'before');
  assert.equal(stripNonSgrAnsi('before\u001b[3'), 'before');
  assert.equal(stripNonSgrAnsi('\u001b[31mred\u001b[0m\u001b[?25l'), '\u001b[31mred\u001b[0m');
});
