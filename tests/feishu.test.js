import test from 'node:test';
import assert from 'node:assert/strict';
import { splitText } from '../src/feishu.js';

/* ------------------------------ REQ-010 ------------------------------ */

test('[REQ-010] 短文本原样返回单条', () => {
  assert.deepEqual(splitText('你好'), ['你好']);
});

test('[REQ-010] 空文本给占位而不是空串', () => {
  assert.deepEqual(splitText(''), ['（空消息）']);
  assert.deepEqual(splitText('   \n  '), ['（空消息）']);
});

test('[REQ-010] 长文本按行切分且拼接后与原文一致', () => {
  const text = Array.from({ length: 200 }, (_, i) => `第 ${i} 行内容`).join('\n');
  const chunks = splitText(text, 200);
  assert.ok(chunks.length > 1, '应该切成多条');
  assert.ok(chunks.every((c) => c.length <= 200), '每条不超限');
  assert.equal(chunks.join('\n'), text, '不得丢字符');
});

test('[REQ-010] 单行超长时硬切，不整段丢弃', () => {
  const line = 'x'.repeat(500);
  const chunks = splitText(line, 120);
  assert.equal(chunks.length, 5);
  assert.equal(chunks.join(''), line);
  assert.ok(chunks.every((c) => c.length <= 120));
});

test('[REQ-010] 首尾空白被裁掉', () => {
  assert.deepEqual(splitText('\n\n  abc  \n\n'), ['abc']);
});
