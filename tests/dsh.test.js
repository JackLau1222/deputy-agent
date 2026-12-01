import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { resolveSession, readTailFromFile } from '../src/dsh.js';

const sessions = [
  { sessionId: 'aaaa1111-0000-0000-0000-000000000001', cwd: '/home/jack/Workspace/herdr', pid: 1, startedAt: 3, ageMin: 10 },
  { sessionId: 'bbbb2222-0000-0000-0000-000000000002', cwd: '/home/jack/Workspace/herdr-wt', pid: 2, startedAt: 2, ageMin: 20 },
  { sessionId: 'cccc3333-0000-0000-0000-000000000003', cwd: '/home/jack/VQC0901', pid: 3, startedAt: 1, ageMin: 30 },
];

/* ------------------------------ REQ-006 ------------------------------ */

test('[REQ-006] 按 id 前缀唯一定位', () => {
  assert.equal(resolveSession('aaaa', sessions).session.cwd, '/home/jack/Workspace/herdr');
  assert.equal(resolveSession('CCCC', sessions).session.cwd, '/home/jack/VQC0901', '前缀大小写不敏感');
});

test('[REQ-006] 按 cwd 片段定位；撞车时报歧义并给出候选', () => {
  assert.equal(resolveSession('VQC0901', sessions).session.sessionId.slice(0, 4), 'cccc');
  const ambiguous = resolveSession('herdr', sessions);
  assert.match(ambiguous.error, /多个/);
  assert.equal(ambiguous.sessions.length, 2);
});

test('[REQ-006] 无匹配 / 无会话 分别报错', () => {
  assert.match(resolveSession('zzz', sessions).error, /找不到/);
  assert.match(resolveSession('aaaa', []).error, /没有正在运行/);
  assert.match(resolveSession('', sessions).error, /需要指定会话/);
});

/* ------------------------------ REQ-007 ------------------------------ */

function writeFrames(events) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-dsh-'));
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const parts = events.map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`)));
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}

const HISTORY = [
  { type: 'user/message', seq: 1, time: 1000, data: { message: { content: [{ type: 'text', text: '一' }] } } },
  { type: 'turn/end', seq: 2, time: 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'user/message', seq: 3, time: 3000, data: { message: { content: [{ type: 'text', text: '三' }] } } },
];

test('[REQ-007] 只解尾帧也能拿到最新事件（不会停在第一帧）', () => {
  const file = writeFrames(HISTORY);
  const { events, error } = readTailFromFile(file, { frames: 1 });
  assert.equal(error, undefined);
  assert.equal(events.length, 1);
  assert.equal(events[0].seq, 3, '必须是最新一帧，而不是文件头');
});

test('[REQ-007] frames 覆盖全部时事件按顺序完整返回', () => {
  const file = writeFrames(HISTORY);
  const { events } = readTailFromFile(file, { frames: 10 });
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3]);
});

test('[REQ-007] 文件不存在时返回错误而不是抛异常', () => {
  const { error } = readTailFromFile('/nonexistent/session.v4.jsonl.zstd');
  assert.match(error, /读取转录失败/);
});
