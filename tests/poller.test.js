import test from 'node:test';
import assert from 'node:assert/strict';
import { pickFreshMessages } from '../src/poller.js';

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
