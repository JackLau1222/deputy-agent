import test from 'node:test';
import assert from 'node:assert/strict';
import { pickFreshMessages, pollChat, rememberChatMode } from '../src/poller.js';
import { createStore } from '../src/store.js';

function item(id, senderType, createTime, text = 'hi') {
  return {
    message_id: id,
    chat_id: 'chat',
    chat_type: 'p2p',
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { id: 'ou_user', sender_type: senderType },
    create_time: String(createTime),
  };
}

/* ------------------------------ REQ-005 ------------------------------ */

test('[REQ-005] 只保留游标之后、用户发送的消息', () => {
  const items = [
    item('m1', 'user', 1000),
    item('m2', 'user', 2000),
    item('m3', 'app', 3000),
    item('m4', 'user', 1000),
  ];
  const fresh = pickFreshMessages(items, 1000);
  assert.deepEqual(fresh.map((m) => m.messageId), ['m2']);
});

test('[REQ-005] 结果按时间升序，形状与长连接事件一致', () => {
  const items = [item('late', 'user', 5000), item('early', 'user', 3000)];
  const fresh = pickFreshMessages(items, 0);
  assert.deepEqual(fresh.map((m) => m.messageId), ['early', 'late']);
  assert.deepEqual(
    Object.keys(fresh[0]).sort(),
    ['chatId', 'chatType', 'content', 'createTime', 'messageId', 'msgType', 'openId', 'senderType'],
  );
});

test('[REQ-005] 没有新消息时返回空数组', () => {
  assert.deepEqual(pickFreshMessages([item('m1', 'user', 900)], 1000), []);
  assert.deepEqual(pickFreshMessages([], 1000), []);
});

test('[REQ-045] SDK history missing chat_type uses verified chat mode and preserves the quote', async t => {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const review = { ...item('review', 'user', Date.now()), parent_id: 'progress', root_id: 'root' };
  delete review.chat_type;
  const client = { im: {
    message: { list: async () => ({ data: { items: [review] } }) },
    chat: { get: async () => ({ code: 403 }) },
  } };
  const received = [];
  const poll = () => pollChat('chat', m => {
    if (store.markEvent(m.messageId)) received.push(m);
  }, { client, store });
  await poll();
  assert.equal(received.length, 0);
  assert.equal(store.getJson('poll:last_seen:chat'), null);
  rememberChatMode(store, { chatId: 'chat', chatType: 'p2p' });
  await poll();
  assert.equal(received.length, 1);
  assert.equal(received[0].chatType, 'p2p');
  assert.equal(received[0].parentId, 'progress');
  assert.equal(received[0].rootId, 'root');
  assert.equal(store.markEvent('review'), false);
});

test('[REQ-045] a group is never inferred private from a chat ID or sender and foreign items are excluded', async t => {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const review = { ...item('review', 'user', Date.now()), chat_type: undefined };
  const client = { im: {
    message: { list: async () => ({ data: { items: [review, { ...review, chat_id: 'foreign' }] } }) },
    chat: { get: async ({ path }) => {
      assert.equal(path.chat_id, 'chat');
      return { data: { chat_mode: 'group', chat_type: 'private' } };
    } },
  } };
  const received = [];
  await pollChat('chat', m => received.push(m.chatType), { client, store });
  assert.deepEqual(received, ['group']);
});
