import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvFile } from '../src/config.js';

/* ------------------------------ REQ-011 ------------------------------ */

test('[REQ-011] 解析普通键值，跳过注释与空行', () => {
  const parsed = parseEnvFile(
    ['# 这是注释', 'FOO=bar', '', '  # 缩进注释', 'NUM=42'].join('\n'),
  );
  assert.deepEqual(parsed, { FOO: 'bar', NUM: '42' });
});

test('[REQ-011] 支持 export 前缀与引号包裹', () => {
  const parsed = parseEnvFile(
    ['export A="hello world"', "export B='single'", 'C=plain'].join('\n'),
  );
  assert.deepEqual(parsed, { A: 'hello world', B: 'single', C: 'plain' });
});

test('[REQ-011] 空值保留为空串，非键值行被忽略', () => {
  const parsed = parseEnvFile(['EMPTY=', 'garbage line', 'OK=1'].join('\n'));
  assert.equal(parsed.EMPTY, '');
  assert.equal(parsed.OK, '1');
  assert.ok(!('garbage' in parsed));
});

test('[REQ-011] 值里的等号不被截断', () => {
  const parsed = parseEnvFile('TOKEN=abc=def==');
  assert.equal(parsed.TOKEN, 'abc=def==');
});
