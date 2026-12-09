import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { buildNotice, addWatch, watchSessionsOnce } from '../src/watcher.js';

const session = { sessionId: 's-1', cwd: '/home/jack/Workspace/VQC0901', pid: 42 };

function turnEvents({ turn = 3, startAt = 1000, endAt = 1000 + 5 * 60_000, reason = 'completed' } = {}) {
  return [
    { type: 'turn/start', seq: 10, time: startAt, data: { turn } },
    { type: 'tool/call', seq: 11, time: startAt + 100, data: { turn, name: 'bash', arguments: 'ls' } },
    { type: 'tool/call', seq: 12, time: startAt + 200, data: { turn, name: 'read', arguments: 'a.md' } },
    {
      type: 'tool/call',
      seq: 13,
      time: startAt + 300,
      data: { turn, name: 'bash', arguments: 'build' },
    },
    {
      type: 'assistant/message',
      seq: 14,
      time: startAt + 400,
      data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: '文档已补齐' }] } },
    },
    { type: 'turn/end', seq: 15, time: endAt, data: { turn, reason: { kind: reason } } },
  ];
}

/* ------------------------------ REQ-008 ------------------------------ */

test('[REQ-008] 正常完成的通知包含目录、用时、工具数与正文', () => {
  const events = turnEvents();
  const notice = buildNotice(session, events, events.at(-1));

  assert.match(notice, /跑完了/);
  assert.match(notice, /VQC0901/);
  assert.match(notice, /5 分钟/, '应算出本轮用时');
  assert.match(notice, /3 次工具调用/);
  assert.match(notice, /工具 bash, read/, '工具名去重');
  assert.match(notice, /文档已补齐/);
  assert.doesNotMatch(notice, /⚠️/);
});

test('[REQ-008] 非正常结束要显著标出原因', () => {
  const events = turnEvents({ reason: 'interrupted' });
  const notice = buildNotice(session, events, events.at(-1));
  assert.match(notice, /⚠️/);
  assert.match(notice, /interrupted/);
});

test('[REQ-008] 没有文字回复时给出占位而不是空白', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'turn/end', seq: 2, time: 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const notice = buildNotice(session, events, events.at(-1));
  assert.match(notice, /没有可见的文字回复/);
});

test('[REQ-008] 超长正文被截断并加省略号', () => {
  const long = 'x'.repeat(2000);
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1500,
      data: { turn: 1, message: { content: [{ type: 'text', text: long }] } },
    },
    { type: 'turn/end', seq: 3, time: 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const notice = buildNotice(session, events, events.at(-1));
  const body = notice.split('\n').at(-1);
  assert.ok(body.length <= 601, `正文应被截到 600 字，实际 ${body.length}`);
  assert.match(body, /…$/);
});

/* ------------------------------ REQ-035 ------------------------------ */

test('[REQ-035] watchSessionsOnce 监听非 dsh 会话并在连续两拍签名稳定后推送一次通知', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-watch-'));
  const store = createStore(path.join(dir, 'watch.db'));
  try {
    const grokSession = { sessionId: 'grok-watch-1', kind: 'grok', cwd: '/work/app', pid: 55 };
    let replyText = 'initial reply';
    let turnCount = 1;
    const summarizeFn = () => ({
      kind: 'grok',
      cwd: '/work/app',
      turnCount,
      lastAssistantText: replyText,
      lastEventAt: Date.now(),
      recentTools: [],
    });

    addWatch(grokSession, { store, summarizeFn });

    const notices = [];
    const pending = new Map();
    const notify = async (text) => notices.push(text);

    // Unchanged initial reply does not notify.
    await watchSessionsOnce([grokSession], notify, { store, summarizeFn, pending });
    assert.equal(notices.length, 0);

    // First sighting of new reply debounces until stable on next tick.
    turnCount = 2;
    replyText = 'new finished answer';
    await watchSessionsOnce([grokSession], notify, { store, summarizeFn, pending });
    assert.equal(notices.length, 0);

    // Second tick with same digest pushes once.
    await watchSessionsOnce([grokSession], notify, { store, summarizeFn, pending });
    assert.equal(notices.length, 1);
    assert.match(notices[0], /\[grok\].*app 跑完了/);
    assert.match(notices[0], /new finished answer/);

    // Third tick with no further change does not duplicate.
    await watchSessionsOnce([grokSession], notify, { store, summarizeFn, pending });
    assert.equal(notices.length, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
