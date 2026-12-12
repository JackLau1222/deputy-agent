import test from 'node:test';
import assert from 'node:assert/strict';
import { inferIntent } from '../src/intent.js';

const mail = { name: 'Thunderbird', sessionId: 'mail-abc123', taskId: 7, kind: 'grok', cwd: '/work/mail' };
const web = { name: 'Website', sessionId: 'web-def456', taskId: 8, kind: 'codex', cwd: '/work/site' };
const now = 1_800_000_000_000;
const notification = (session, age = 1000) => ({ sessionId: session.sessionId, ts: now - age });
const route = (text, recent = [], sessions = [mail, web]) => inferIntent(text, { sessions, recent, now });

test('[REQ-041] 中英文明确指令去掉目标，保留原文、大小写和换行，不受最近通知干扰', () => {
  for (const [text, instruction] of [
    ['Tell the Thunderbird agent to check memory consumption as well', 'check memory consumption as well'],
    ['Ask MAIL to run the tests', 'run the tests'],
    ['让thunderbird继续处理内存问题', '继续处理内存问题'],
    ['让thunderbird检查服务器状态', '检查服务器状态'],
    ['让thunderbird继续', '继续'],
    ['让 Thunderbird 先跑一段时间，看看效果', '先跑一段时间，看看效果'],
    ['请让 Thunderbird 助手 再跑一下测试', '再跑一下测试'],
    ['Thunderbird agent, check the logs', 'check the logs'],
    ['Thunderbird: Check RAM\nand report back.', 'Check RAM\nand report back.'],
    ['#7 再看一下日志', '再看一下日志'],
    ['#7: Fix issue #23', 'Fix issue #23'],
  ]) {
    assert.deepEqual(route(text, [notification(web)]), { action: 'send', session: mail, instruction }, text);
  }
});

test('[REQ-041] 查询进展与要求执行检查是不同意图', () => {
  for (const text of [
    'Thunderbird 的进度怎么样了？', '看看 #7 的进展', 'Thunderbird 现在怎么样了？',
    'How is the Thunderbird agent doing?', 'status of Thunderbird', 'Check the progress of Thunderbird', '#7', '#7: status?',
  ]) {
    assert.deepEqual(route(text, [notification(web)]), { action: 'status', session: mail }, text);
  }
  assert.deepEqual(route('进度怎么样了？', [notification(mail)]), { action: 'status', session: mail });
  assert.deepEqual(route('Tell Thunderbird to check status and rerun tests'), {
    action: 'send', session: mail, instruction: 'check status and rerun tests',
  });
  for (const text of ['有哪些正在运行的代理？', 'List all agents', '所有任务的进度']) {
    assert.deepEqual(route(text), { action: 'list' }, text);
  }
});

test('[REQ-041] 同一会话多条通知只算一个上下文，过期通知不干扰', () => {
  const recent = [notification(mail), notification(mail, 3000), notification(web, 86_400_000)];
  for (const instruction of ['可以 先跑一段时间看看效果', 'Add more tests and check memory consumption', '继续处理', 'Keep going']) {
    assert.deepEqual(route(instruction, recent), { action: 'send', session: mail, instruction });
  }
});

test('[REQ-041] 上下文缺失、过期、目标消失或有多个候选时不推测', () => {
  for (const recent of [
    [], [notification(mail, 86_400_000)], [notification(mail, -1000)],
    [notification(mail), notification(web)], [notification(mail), notification({ sessionId: 'gone' })],
  ]) {
    for (const text of ['可以 先跑一段时间看看效果', 'Add more tests and check memory consumption', '进展如何？']) {
      const result = route(text, recent);
      assert.equal(result.action, 'clarify', text);
      assert.match(result.message, /Thunderbird/);
      assert.match(result.message, /Website/);
      assert.match(result.message, /\/send /);
    }
  }
});

test('[REQ-041] 不把未知、歧义或离线目标的工作转给最近活跃的会话', () => {
  const duplicate = { ...web, name: 'Thunderbird' };
  for (const text of [
    '让不存在的代理继续处理', 'Tell the unknown agent to fix it', 'Unknown: run tests', '#71 继续',
    'status of unknown', '让Thunderbird和Website继续处理', '让Thunderbird，Website继续处理',
    '#7 and #8 run the tests', '让代理继续', '继续处理 #8 的任务', '继续处理 Website 的任务',
  ]) {
    assert.equal(route(text, [notification(mail)]).action, 'clarify', text);
  }
  const ambiguous = route('Tell Thunderbird to continue', [notification(mail)], [mail, duplicate]);
  assert.equal(ambiguous.action, 'clarify');
  assert.match(ambiguous.message, /#7/);
  assert.match(ambiguous.message, /#8/);
  for (const state of [{ offline: true }, { status: 'offline' }]) {
    for (const text of ['#7 继续', 'Thunderbird 进展如何？', '继续处理']) {
      const result = route(text, [notification(mail)], [{ ...mail, ...state }, web]);
      assert.equal(result.action, 'clarify');
      assert.match(result.message, /离线/);
    }
  }
});

test('[REQ-041] 独立任务只提示确认新建，不自动派发', () => {
  for (const text of ['新建一个任务，分析日志', 'Start a new agent to review the docs', 'Build a REST API', '帮我写一个备份脚本']) {
    const result = route(text, [notification(mail)]);
    assert.equal(result.action, 'new', text);
    assert.match(result.message, /确认.*\/new/);
  }
});

test('[REQ-041] 普通对话、提到代理的闲聊和命令均不自动下发', () => {
  for (const text of [
    '', '好的', '谢谢', '可以吗？', '今天天气怎么样？', '让我们聊聊 Thunderbird', 'Thunderbird 是什么？',
    'Tell me about Thunderbird', 'What is memory consumption?', 'I like Thunderbird', 'Check out this photo',
    '继续聊天吧', 'Continue our conversation', 'Thunderbird, my favorite app', 'How do I add more tests?', '/send #7 continue',
  ]) {
    assert.deepEqual(route(text, [notification(mail)]), { action: 'chat' }, text);
  }
  assert.deepEqual(inferIntent('hello'), { action: 'chat' });
});
