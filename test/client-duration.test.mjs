/**
 * Regression tests for the background-job duration labels and official-panel
 * time projection helpers embedded in client.js. The helpers live inside the
 * browser module factory, so read the pure functions straight out of the
 * shipped source and evaluate them here.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8');
const start = source.indexOf('    function elapsed(from, to, t) {');
const end = source.indexOf('    /** Local "YYYY-MM-DD HH:mm:ss" for a timestamp in milliseconds. */', start);
assert.ok(start >= 0 && end > start, 'client.js exposes the duration helpers');
const { elapsed, managerTimesOf, preferManagerTimes } = new Function(
  `${source.slice(start, end)}\nreturn { elapsed, managerTimesOf, preferManagerTimes };`,
)();

const dictionaries = {
  en: {
    bgDurationSeconds: '{seconds}s',
    bgDurationMinutes: '{minutes}m {seconds}s',
    bgDurationHours: '{hours}h {minutes}m',
  },
  zh: {
    bgDurationSeconds: '{seconds}秒',
    bgDurationMinutes: '{minutes}分{seconds}秒',
    bgDurationHours: '{hours}小时{minutes}分',
  },
};
const translator = (locale) => (key, params) => {
  const template = dictionaries[locale][key];
  assert.ok(template !== undefined, `missing ${locale}.${key}`);
  return template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match);
};
const at = (seconds) => seconds * 1_000;

test('duration labels follow the active locale instead of mixing 小时/h and 秒/s', () => {
  const zh = translator('zh');
  const en = translator('en');
  assert.equal(elapsed(at(0), at(18), zh), '18秒');
  assert.equal(elapsed(at(0), at(20 * 60 + 14), zh), '20分14秒');
  assert.equal(elapsed(at(0), at(2 * 3600 + 25 * 60 + 59), zh), '2小时25分');
  assert.equal(elapsed(at(0), at(18), en), '18s');
  assert.equal(elapsed(at(0), at(20 * 60 + 14), en), '20m 14s');
  assert.equal(elapsed(at(0), at(2 * 3600 + 25 * 60 + 59), en), '2h 25m');
  assert.equal(elapsed(at(100), at(0), zh), '0秒', 'negative spans clamp to zero');
  assert.equal(elapsed(at(0), at(59), en), '59s');
  assert.equal(elapsed(at(0), at(60), en), '1m 0s');
});

test('duration labels keep a compact English fallback without a translator', () => {
  assert.equal(elapsed(0, 18_000), '18s');
  assert.equal(elapsed(0, 20 * 60_000 + 14_000), '20m 14s');
  assert.equal(elapsed(0, 2 * 3_600_000 + 25 * 60_000), '2h 25m');
});

test('the plugin dictionaries define all duration templates in both languages', () => {
  for (const pattern of [
    "bgDurationSeconds: '{seconds}秒'",
    "bgDurationMinutes: '{minutes}分{seconds}秒'",
    "bgDurationHours: '{hours}小时{minutes}分'",
    "bgDurationSeconds: '{seconds}s'",
    "bgDurationMinutes: '{minutes}m {seconds}s'",
    "bgDurationHours: '{hours}h {minutes}m'",
  ]) {
    assert.ok(source.includes(pattern), `client.js contains ${pattern}`);
  }
});

test('manager job times cover the manager id and every official registry alias', () => {
  const times = managerTimesOf([
    null,
    { id: 'bg-old' },
    { id: 'bg-live', startedAt: 1_000, registryIds: ['bash-first', 'bash-second'], endedAt: 5_000 },
    { id: 'bg-running', startedAt: 2_000, registryIds: ['bash-live'] },
  ]);
  assert.deepEqual(times.get('bg-live'), { startedAt: 1_000, finishedAt: 5_000 });
  assert.deepEqual(times.get('bash-first'), { startedAt: 1_000, finishedAt: 5_000 });
  assert.deepEqual(times.get('bash-second'), { startedAt: 1_000, finishedAt: 5_000 });
  assert.deepEqual(times.get('bg-running'), { startedAt: 2_000 });
  assert.deepEqual(times.get('bash-live'), { startedAt: 2_000 });
  assert.equal(times.has('bg-old'), false, 'records without a usable start time are skipped');
});

test('official rows prefer manager times without mutating the original projection', () => {
  const times = managerTimesOf([
    { id: 'bg-live', startedAt: 1_000, endedAt: 5_000, registryIds: ['bash-second'] },
    { id: 'bg-running', startedAt: 2_000, registryIds: ['bash-live'] },
  ]);
  const rows = [
    { id: 'bash-second', label: 'server', startedAt: 4_000, finishedAt: 9_000 },
    { id: 'bash-live', label: 'watcher', startedAt: 3_000 },
    { id: 'foreign', label: 'other', startedAt: 7_000 },
    null,
  ];
  const patched = preferManagerTimes(rows, times);
  assert.notEqual(patched, rows);
  assert.deepEqual(patched[0], { id: 'bash-second', label: 'server', startedAt: 1_000, finishedAt: 5_000 });
  assert.deepEqual(patched[1], { id: 'bash-live', label: 'watcher', startedAt: 2_000 });
  assert.equal(patched[2], rows[2], 'unrelated official rows keep their identity');
  assert.equal(patched[3], null);
  assert.equal(rows[0].startedAt, 4_000, 'the source row is not mutated');
  assert.equal(rows[0].finishedAt, 9_000);
  assert.equal(preferManagerTimes(rows, new Map()), rows, 'no manager times means no work');
  const unrelated = [{ id: 'foreign-only', startedAt: 1 }];
  assert.equal(preferManagerTimes(unrelated, times), unrelated, 'no matching id returns the input array');
});

test('already matching official rows are not copied', () => {
  const times = managerTimesOf([{ id: 'bash-live', startedAt: 2_000 }]);
  const rows = [{ id: 'bash-live', startedAt: 2_000, label: 'watcher' }];
  assert.equal(preferManagerTimes(rows, times), rows);
});

test('the official panel timer is no longer rewritten by a second DOM formatter', () => {
  assert.equal(/querySelector\(['"]\[data-activity-time\]['"]\)/.test(source), false);
});
