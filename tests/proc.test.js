import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { runGrouped } from '../src/proc.js';

function isRunning(pid) {
  try {
    const state = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return Boolean(state) && !state.startsWith('Z');
  } catch (err) {
    if (err.status === 1) return false;
    throw err;
  }
}

test('[REQ-029] 运行超时后终止同一进程组中的 sleep 孙进程', { timeout: 10_000 }, async () => {
  const command = 'sleep 60 & printf "%s\\n" "$!"; wait';
  const result = await runGrouped('/bin/bash', ['-c', command], { timeoutMs: 250 });
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(result.error, null);
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  for (let i = 0; i < 10 && isRunning(pid); i++) await delay(20);
  assert.equal(isRunning(pid), false);
});

test('[REQ-029] 超时后忽略 SIGTERM 的进程组会被 SIGKILL 终止', { timeout: 10_000 }, async () => {
  const command = `trap '' TERM; sleep 60 & printf "%s\\n" "$!"; wait`;
  const result = await runGrouped('/bin/bash', ['-c', command], { timeoutMs: 250 });
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGKILL');
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  for (let i = 0; i < 10 && isRunning(pid); i++) await delay(20);
  assert.equal(isRunning(pid), false);
});

test('[REQ-029] stdout/stderr 独立保留最后 maxBytes 字节并返回非零退出码', async () => {
  const result = await runGrouped('/bin/bash', ['-c', 'printf 1234; printf 567890; printf abcdefghij >&2; exit 3'], {
    maxBytes: 4,
  });
  assert.deepEqual(result, { code: 3, signal: null, timedOut: false, stdout: '7890', stderr: 'ghij', error: null,
    aborted: false, stdoutTruncated: true, stderrTruncated: true });
});

test('[REQ-050] 标准输入、提前退出、截断及进程组中止', async () => {
  const exec = (script, opts) => runGrouped(process.execPath, ['-e', script], opts);
  const result = await exec('process.stdin.pipe(process.stdout)', { input: 'abcdef', maxBytes: 3 });
  assert.equal(result.stdout, 'def');
  assert.ok(result.stdoutTruncated);
  assert.equal((await exec('process.exit()', { input: 'x'.repeat(2000000) })).code, 0);
  for (const sig of ['SIGTERM', 'SIGKILL']) {
    const ctrl = new AbortController();
    const p = runGrouped('/bin/bash', ['-c', 'sleep 60 & echo $!; wait'], { signal: ctrl.signal, timeoutMs: 5000 });
    await delay(250);
    ctrl.abort(sig);
    const r = await p;
    assert.ok(r.aborted);
    assert.equal(r.signal, sig);
    const pid = Number(r.stdout.trim());
    assert.ok(pid > 0);
    for (let i = 0; i < 10 && isRunning(pid); i++) await delay(20);
    assert.equal(isRunning(pid), false);
    assert.ok((await exec('process.exit()', { signal: ctrl.signal })).aborted);
  }
});
