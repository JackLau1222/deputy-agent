import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { bindModuleReply, bindChatReply, resolveReplyBinding, bindMessageSession, resolveReplySession, formatSessionBadge } from '../src/reply-routing.js';
import { buildTaskNotice, TASK_DONE } from '../src/tasks.js';
import { toMessage } from '../src/poller.js';

/* ------------------------------ REQ-036 ------------------------------ */

test('[REQ-036] bindMessageSession 与 resolveReplySession 按 parentId/rootId 命中并保留任务元信息', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-reply-'));
  const store = createStore(path.join(dir, 'reply.db'));
  try {
    const count = bindMessageSession(store, ['om_root', 'om_chunk2'], {
      sessionId: '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa',
      kind: 'grok',
      cwd: '/work/deputy-agent',
      taskId: 5,
      name: 'spawn-232506',
    });
    assert.equal(count, 2);

    const byParent = resolveReplySession(store, { parentId: 'om_chunk2' });
    assert.equal(byParent.sessionId, '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa');
    assert.equal(byParent.taskId, 5);
    assert.equal(byParent.kind, 'grok');
    assert.equal(formatSessionBadge(byParent), '任务 #5 · grok 5ed4c32b');

    // Falls back to rootId when replying to a nested message whose parentId is unbound.
    const byRoot = resolveReplySession(store, { parentId: 'om_other', rootId: 'om_root' });
    assert.equal(byRoot.sessionId, '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa');

    // Ordinary non-reply messages return null so they stay on the main chat session.
    assert.equal(resolveReplySession(store, { messageId: 'om_normal' }), null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('[REQ-036] buildTaskNotice 展示短 session id 与引用回复提示；toMessage 按需保留 parentId/rootId', () => {
  const notice = buildTaskNotice(
    { id: 5, name: 'mail-check', cwd: '/work/deputy-agent', created_at: 1000, session_id: '5ed4c32b-1cdd-42cc' },
    { state: TASK_DONE, reason: 'completed', reply: '可以做在现有项目里', endedAt: 61_000 },
  );
  assert.match(notice, /会话 5ed4c32b/);
  assert.match(notice, /直接「回复」本消息即可继续在该会话中追问/);

  const replied = toMessage({
    message_id: 'm2',
    chat_id: 'c',
    chat_type: 'p2p',
    msg_type: 'text',
    body: { content: '{}' },
    sender: { id: 'ou_1', sender_type: 'user' },
    create_time: '2000',
    parent_id: 'm1',
    root_id: 'm0',
  });
  assert.equal(replied.parentId, 'm1');
  assert.equal(replied.rootId, 'm0');
});

test('[REQ-054] 跨类型引用优先父消息，拒绝跨聊天且独立清理模块绑定', t => {
  const store = createStore(':memory:');
  t.after(() => store.close());
  bindChatReply(store, ['main'], 'a');
  bindMessageSession(store, ['session'], { chatId: 'a', sessionId: 's' });
  assert.equal(bindModuleReply(store, ['mod', '', null], { moduleId: 'sample', chatId: 'a', now: 1 }), 1);
  const msg = { chatId: 'a', parentId: 'mod', rootId: 'main' };
  assert.equal(resolveReplySession(store, msg), null);
  assert.equal(resolveReplyBinding(store, msg).type, 'module');
  assert.ok(resolveReplyBinding(store, { ...msg, chatId: 'b' }).error);
  for (const parentId of ['main', 'session']) {
    assert.equal(resolveReplyBinding(store, { ...msg, parentId, rootId: 'mod' }).type, parentId);
  }
  assert.equal(store.pruneModuleReplyBindings('sample', 2), 1);
  assert.equal(resolveReplyBinding(store, msg).type, 'main');
});
