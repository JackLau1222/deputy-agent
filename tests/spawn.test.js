import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeName, flattenTask } from '../scripts/spawn-agent.mjs';

/* ------------------------------ REQ-014 ------------------------------ */

test('[REQ-014] agent 名字按 herdr 规则生成与归一', () => {
  assert.equal(sanitizeName('', 'spawn-120000'), 'spawn-120000', '空值用默认名');
  assert.equal(sanitizeName('Build Check!', 'x'), 'build-check', '非法字符折成短横');
  assert.equal(sanitizeName('  --Foo__Bar--  ', 'x'), 'foo__bar', '首尾短横被裁掉');
});

test('[REQ-014] 非法 agent 名字要报错而不是硬塞给 herdr', () => {
  assert.throws(() => sanitizeName('123abc', 'x'), /不合法/, '不能以数字开头');
  assert.throws(() => sanitizeName('a'.repeat(40), 'x'), /不合法/, '超过 32 字符');
});

test('[REQ-014] 任务文本压成单行（pane run 每个换行都会回车）', () => {
  const task = '第一行\n第二行\n\n  第三行  ';
  assert.equal(flattenTask(task), '第一行 第二行 第三行');
});

test('[REQ-014] 空白任务归一为空串，交给调用方判断', () => {
  assert.equal(flattenTask('   \n\t\n '), '');
  assert.equal(flattenTask(undefined), '');
});
