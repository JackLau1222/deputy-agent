import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSnapshot } from '../src/daily-report.js';

const issue = (key, status, summary = key) => ({ key, summary, status: { name: status } });

/* ------------------------------ REQ-009 ------------------------------ */

test('[REQ-009] 三类变化分别归类', () => {
  const issues = [issue('A-1', '新建'), issue('B-2', '实施中')];
  const prev = { 'A-1': '新建', 'C-3': '分析' };

  const { current, added, changed, resolved } = diffSnapshot(issues, prev);

  assert.deepEqual(Object.keys(current).sort(), ['A-1', 'B-2']);
  assert.deepEqual(added.map((i) => i.key), ['B-2'], '新出现的问题');
  assert.deepEqual(changed, [], '状态没变不应算变化');
  assert.deepEqual(resolved, ['C-3'], '从清单消失的问题');
});

test('[REQ-009] 状态变化带上 from/to', () => {
  const issues = [issue('B-2', '实施中')];
  const { changed } = diffSnapshot(issues, { 'B-2': '新建' });
  assert.deepEqual(changed, [{ key: 'B-2', summary: 'B-2', from: '新建', to: '实施中' }]);
});

test('[REQ-009] 空快照时整份清单都算新增', () => {
  const issues = [issue('X-1', '新建'), issue('X-2', '新建')];
  const { added, changed, resolved } = diffSnapshot(issues, {});
  assert.equal(added.length, 2);
  assert.equal(changed.length, 0);
  assert.equal(resolved.length, 0);
});

test('[REQ-009] 缺 status 字段时归一为占位而不是崩溃', () => {
  const { current } = diffSnapshot([{ key: 'Z-1', summary: 'z' }], {});
  assert.equal(current['Z-1'], '(无状态)');
});
