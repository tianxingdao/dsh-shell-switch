import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionSelectionStore, DEFAULT_SESSION_SELECTION_LIMIT } from '../session-selection.js';

test('a conversation override is isolated from other conversations', () => {
  const store = createSessionSelectionStore();
  assert.equal(store.set('session-a', { path: 'D:\\git\\bin\\bash.exe' }) !== null, true);
  assert.deepEqual(store.get('session-a'), { path: 'D:\\git\\bin\\bash.exe' });
  assert.equal(store.get('session-b'), null);
});

test('distro is preserved for WSL selections and cleared when absent', () => {
  const store = createSessionSelectionStore();
  store.set('a', { path: 'C:\\Windows\\System32\\wsl.exe', distro: 'Ubuntu-24.04' });
  assert.deepEqual(store.get('a'), { path: 'C:\\Windows\\System32\\wsl.exe', distro: 'Ubuntu-24.04' });
  store.set('a', { path: 'C:\\Windows\\System32\\wsl.exe', distro: '' });
  assert.deepEqual(store.get('a'), { path: 'C:\\Windows\\System32\\wsl.exe' });
});

test('clear removes one override and clearAll resets every conversation', () => {
  const store = createSessionSelectionStore();
  store.set('a', { path: 'a' });
  store.set('b', { path: 'b' });
  assert.equal(store.clear('a'), true);
  assert.equal(store.get('a'), null);
  assert.deepEqual(store.get('b'), { path: 'b' });
  store.clearAll();
  assert.equal(store.size(), 0);
});

test('invalid ids and selections are ignored', () => {
  const store = createSessionSelectionStore();
  assert.equal(store.set('', { path: 'a' }), null);
  assert.equal(store.set('   ', { path: 'a' }), null);
  assert.equal(store.set('a', null), null);
  assert.equal(store.set('a', { path: '' }), null);
  assert.equal(store.set('a', { path: '   ' }), null);
  assert.deepEqual(store.set('a', { path: 'a', distro: 7 }), { path: 'a' });
  assert.equal(store.get(''), null);
  assert.equal(store.get(undefined), null);
  assert.equal(store.clear(''), false);
});

test('the store stays bounded and drops the oldest write first', () => {
  const store = createSessionSelectionStore(3);
  store.set('a', { path: 'a' });
  store.set('b', { path: 'b' });
  store.set('c', { path: 'c' });
  store.set('a', { path: 'a2' });
  store.set('d', { path: 'd' });
  assert.equal(store.size(), 3);
  assert.equal(store.get('a')?.path, 'a2');
  assert.equal(store.get('b'), null);
  assert.equal(store.get('d')?.path, 'd');
  assert.equal(DEFAULT_SESSION_SELECTION_LIMIT, 200);
});
