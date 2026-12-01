import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-store-'));
  const store = createStore(path.join(dir, 'test.db'));
  return { store, dir };
}

/* ------------------------------ REQ-003 ------------------------------ */

test('[REQ-003] 相同事件 id 只处理一次', () => {
  const { store } = tempStore();
  assert.equal(store.markEvent('evt-1'), true);
  assert.equal(store.markEvent('evt-1'), false, '重投必须被识别');
  assert.equal(store.markEvent('evt-2'), true, '不同 id 互不影响');
});

test('[REQ-003] 空 id 视为可处理（不写库、不阻塞）', () => {
  const { store } = tempStore();
  assert.equal(store.markEvent(undefined), true);
  assert.equal(store.markEvent(''), true);
});

/* ------------------------------ REQ-004 ------------------------------ */

test('[REQ-004] history 返回最近 N 条且为时间正序', () => {
  const { store } = tempStore();
  store.appendMessage('c1', 'user', '第一句');
  store.appendMessage('c1', 'assistant', '第二句');
  store.appendMessage('c1', 'user', '第三句');
  store.appendMessage('c2', 'user', '别的会话');

  const all = store.history('c1', 10);
  assert.deepEqual(all.map((m) => m.content), ['第一句', '第二句', '第三句']);
  assert.deepEqual(all.map((m) => m.role), ['user', 'assistant', 'user']);

  const lastTwo = store.history('c1', 2);
  assert.deepEqual(lastTwo.map((m) => m.content), ['第二句', '第三句']);
});

test('[REQ-004] clearHistory 只清当前会话', () => {
  const { store } = tempStore();
  store.appendMessage('c1', 'user', 'a');
  store.appendMessage('c2', 'user', 'b');
  store.clearHistory('c1');
  assert.equal(store.history('c1').length, 0);
  assert.equal(store.history('c2').length, 1);
});

test('[REQ-004] kv 支持 JSON 往返与缺省值', () => {
  const { store } = tempStore();
  assert.equal(store.getJson('missing', { d: 1 }).d, 1);
  store.setJson('obj', { a: [1, 2], b: 'x' });
  assert.deepEqual(store.getJson('obj'), { a: [1, 2], b: 'x' });
  store.setJson('obj', []);
  assert.deepEqual(store.getJson('obj'), []);
});
