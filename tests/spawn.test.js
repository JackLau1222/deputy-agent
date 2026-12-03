import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeName, flattenTask } from '../scripts/spawn-agent.mjs';
import { parseSpawnArgs } from '../src/spawn-command.js';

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

/* ------------------------------ REQ-015 ------------------------------ */

test('[REQ-015] /new 解析任务与可选参数', () => {
  assert.deepEqual(parseSpawnArgs('把 docs 补上'), {
    task: '把 docs 补上',
    cwd: '',
    name: '',
    split: false,
  });

  assert.deepEqual(parseSpawnArgs('--cwd ~/VQC0901 --name build-check --split 跑一遍构建'), {
    task: '跑一遍构建',
    cwd: '~/VQC0901',
    name: 'build-check',
    split: true,
  });
});

test('[REQ-015] 短选项同样可用', () => {
  const parsed = parseSpawnArgs('-c /tmp -n quick -s 跑一下');
  assert.equal(parsed.cwd, '/tmp');
  assert.equal(parsed.name, 'quick');
  assert.equal(parsed.split, true);
  assert.equal(parsed.task, '跑一下');
});

test('[REQ-015] 缺任务 / 缺参数 / 未知参数都要报错', () => {
  assert.match(parseSpawnArgs('').error, /缺任务描述/);
  assert.match(parseSpawnArgs('   ').error, /缺任务描述/);
  assert.match(parseSpawnArgs('--cwd').error, /缺参数/);
  assert.match(parseSpawnArgs('--nope 任务').error, /未知参数/);
});

test('[REQ-015] 任务里的中文与多词完整保留', () => {
  const parsed = parseSpawnArgs('把  VQC0901   的  design 文档  补齐');
  assert.equal(parsed.task, '把 VQC0901 的 design 文档 补齐');
});
