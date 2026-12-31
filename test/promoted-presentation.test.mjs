/**
 * Regression tests for the timeout-promotion presentation contract shared with
 * DSH 0.4: the tool result must end with the shipped marker line, and the
 * plugin's shell card must recognise it instead of inventing `exit 0`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sessionConsentMarker } from '../shell-consent.js';

const indexSrc = fs.readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const sliceFn = (name) => {
  const start = indexSrc.indexOf(`function ${name}(`);
  const end = indexSrc.indexOf('\n}\n', start) + 3;
  assert.ok(start >= 0 && end > start, `index.js defines ${name}`);
  return indexSrc.slice(start, end);
};
const { promotedResult, appendStdoutMarkers, markExecutionShell, markSessionConsent } = new Function('sessionConsentMarker',
  `${sliceFn('promotedResult')}\n${sliceFn('appendStdoutMarkers')}\n${sliceFn('markExecutionShell')}\n${sliceFn('markSessionConsent')}\nreturn { promotedResult, appendStdoutMarkers, markExecutionShell, markSessionConsent };`,
)(sessionConsentMarker);

const clientSrc = fs.readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const cStart = clientSrc.indexOf('    const promotedNotice =');
const cEnd = clientSrc.indexOf('    function cardDisplayCwd(', cStart);
assert.ok(cStart >= 0 && cEnd > cStart, 'client.js defines promotedJobOf');
const { promotedJobOf } = new Function(`${clientSrc.slice(cStart, cEnd)}\nreturn { promotedJobOf };`)();

// Same literal as PROMOTED_MARKER in @deepseek-ai/dsh-client-ui-tool 0.4.
const OFFICIAL = /(?:^|\n)\[still running after [^;\n]+ms; moved to background job [^\]\n]+\]$/;

test('promoted result ends with the official marker and nothing after it', () => {
  const r = promotedResult('bg-abc123', 120000, { text: 'build line 1\nbuild line 2\n' }, { text: '' });
  assert.equal(r.stdout.text, 'build line 1\nbuild line 2\n[still running after 120000ms; moved to background job bg-abc123]');
  assert.ok(OFFICIAL.test(r.stdout.text), 'DSH 0.4 recognises the marker');
  assert.equal(promotedJobOf(r.stdout.text), 'bg-abc123');
  assert.equal(r.stdout.truncated, false);
  assert.equal(r.stderr.text, '');
});

test('stderr and truncation notices come before the marker', () => {
  const r = promotedResult('bg-x', 500, { text: 'out\n', lossy: true, spillPath: '/tmp/spill.out' }, { text: 'warn\n' });
  const text = r.stdout.text;
  assert.ok(OFFICIAL.test(text));
  assert.match(text, /\[stderr\]\nwarn\n\[output truncated; full output: \/tmp\/spill\.out\]\n\[still running after 500ms; moved to background job bg-x\]$/);
  assert.equal(r.stdout.truncated, false, 'the stock renderer must not append a notice after the marker');
  assert.equal(r.stderr.text, '', 'stderr is folded into the body so the marker stays last');
});

test('shell and consent markers are inserted ahead of the trailing marker', () => {
  const base = promotedResult('bg-z', 300, { text: 'out\n' }, undefined);
  const marked = markExecutionShell(base, { label: 'Zsh', path: '/usr/bin/zsh' });
  assert.equal(marked.stdout.text, 'out\n[shell: Zsh]\n[shell-path: /usr/bin/zsh]\n[still running after 300ms; moved to background job bg-z]');
  assert.ok(OFFICIAL.test(marked.stdout.text), 'DSH still recognises the marker after shell facts are added');
  assert.equal(promotedJobOf(marked.stdout.text), 'bg-z');
  const consented = markSessionConsent(marked, 'wsl');
  assert.ok(OFFICIAL.test(consented.stdout.text), 'a consent marker also stays above the promoted marker');
  assert.match(consented.stdout.text, /\[shell-path: \/usr\/bin\/zsh\]\n\[sandbox: session-consent: wsl\]\n\[still running after 300ms; moved to background job bg-z\]$/);
  assert.equal(promotedJobOf(consented.stdout.text), 'bg-z');
  // A normal result keeps the historical append order.
  assert.equal(appendStdoutMarkers('done\n[exit code: 0]', '[shell: Bash]'), 'done\n[exit code: 0]\n[shell: Bash]');
  assert.equal(appendStdoutMarkers('', '[shell: Bash]'), '[shell: Bash]');
});

test('normal results and markers followed by extra lines are not promoted', () => {
  assert.equal(promotedJobOf('done\n[exit code: 0]'), null);
  assert.equal(promotedJobOf('done'), null);
  assert.equal(promotedJobOf('[still running after 5ms; moved to background job bg-1]\n[read it with bg_output bg-1]'), null);
  assert.equal(promotedJobOf('[shell: Bash]\n[shell-path: /usr/bin/bash]'), null);
});
