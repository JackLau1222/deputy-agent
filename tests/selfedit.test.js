import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizePath,
  isPathAllowed,
  classifyChanges,
  checkPolicy,
  decideAfterHealth,
} from '../src/selfedit/policy.js';
import { restoreWorkingTree } from '../src/selfedit/run.js';

// A fixed rule set so the tests do not drift with config defaults.
const rules = {
  allowPaths: ['src/', 'tests/', 'docs/', 'scripts/'],
  denyPaths: ['package.json', 'package-lock.json', '.env', 'README.md'],
  maxFiles: 10,
  maxLines: 400,
  maxPerHour: 3,
};

/* ------------------------------ REQ-016 ------------------------------ */

test('[REQ-016] 只允许白名单目录内的文件', () => {
  for (const ok of ['src/index.js', 'tests/a.test.js', 'docs/x.md', 'scripts/y.mjs']) {
    assert.equal(isPathAllowed(ok, rules).allowed, true, ok);
  }
  for (const bad of ['package.json', 'README.md', '.env', 'node_modules/x', 'state/db']) {
    assert.equal(isPathAllowed(bad, rules).allowed, false, bad);
  }
});

test('[REQ-016] 拒绝越界路径：绝对路径与 ../', () => {
  assert.match(isPathAllowed('/etc/passwd', rules).reason, /越界/);
  assert.match(isPathAllowed('src/../../etc/passwd', rules).reason, /越界/);
});

test('[REQ-016] 路径归一化去掉 ./ 与反斜杠', () => {
  assert.equal(normalizePath('./src\\index.js'), 'src/index.js');
});

test('[REQ-016] 混入禁止文件时整体拒绝，并给出原因', () => {
  const verdict = checkPolicy(
    { files: ['src/a.js', 'package.json'], addedLines: 10, removedLines: 2 },
    rules,
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /禁止修改/);
  assert.equal(verdict.denied.length, 1);
});

test('[REQ-016] 规模上限：文件数、行数、频率', () => {
  const many = Array.from({ length: 11 }, (_, i) => `src/f${i}.js`);
  assert.match(checkPolicy({ files: many, addedLines: 1, removedLines: 1 }, rules).reason, /文件过多/);

  assert.match(
    checkPolicy({ files: ['src/a.js'], addedLines: 300, removedLines: 200 }, rules).reason,
    /行数过多/,
  );

  assert.match(
    checkPolicy({ files: ['src/a.js'], addedLines: 1, removedLines: 1, recentEdits: 3 }, rules).reason,
    /一小时内/,
  );
});

test('[REQ-016] 没有改动、或改动全在允许范围内', () => {
  assert.match(checkPolicy({ files: [] }, rules).reason, /没有任何改动/);
  const ok = checkPolicy({ files: ['src/a.js', 'tests/a.test.js'], addedLines: 20, removedLines: 5 }, rules);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.files, ['src/a.js', 'tests/a.test.js']);
});

test('[REQ-016] classifyChanges 把允许与拒绝分开', () => {
  const { allowed, denied } = classifyChanges(['src/a.js', 'README.md'], rules);
  assert.deepEqual(allowed, ['src/a.js']);
  assert.equal(denied[0].file, 'README.md');
});

/* ------------------------------ REQ-017 ------------------------------ */

test('[REQ-017] 健康则保留，超时则回滚，其余继续等待', () => {
  assert.equal(decideAfterHealth({ healthy: true, elapsedMs: 1, timeoutMs: 25_000 }), 'keep');
  assert.equal(decideAfterHealth({ healthy: false, elapsedMs: 24_999, timeoutMs: 25_000 }), 'wait');
  assert.equal(decideAfterHealth({ healthy: false, elapsedMs: 25_000, timeoutMs: 25_000 }), 'rollback');
  assert.equal(decideAfterHealth({ healthy: false, elapsedMs: 99_999, timeoutMs: 25_000 }), 'rollback');
});

test('[REQ-029] 自改回滚还原跟踪文件，清理白名单并隔离其他新文件', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'state');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const file = (name) => path.join(repo, name);
  git('init', '-q');
  fs.writeFileSync(file('.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(file('README.md'), 'original docs\n');
  fs.writeFileSync(file('src/code.js'), 'original code\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture');

  fs.writeFileSync(file('README.md'), 'tracked outside allowed paths\n');
  fs.writeFileSync(file('src/code.js'), 'tracked inside allowed paths\n');
  fs.writeFileSync(file('src/staged.txt'), 'staged addition\n');
  git('add', 'src');
  fs.writeFileSync(file('src/scratch.txt'), 'scratch\n');
  fs.mkdirSync(file('misc'));
  fs.writeFileSync(file('misc/new\nfile.txt'), 'do not lose');
  fs.symlinkSync('new\nfile.txt', file('misc/link'));
  fs.writeFileSync(file('ignored.txt'), 'ignored work');

  const restored = restoreWorkingTree({ repo, id: 42, dataDir, allowPaths: ['src/'] });
  assert.deepEqual(restored.quarantined.sort(), ['misc/link', 'misc/new\nfile.txt']);
  const quarantine = path.join(dataDir, 'selfedit', '42-untracked', 'misc');
  assert.equal(fs.readFileSync(path.join(quarantine, 'new\nfile.txt'), 'utf8'), 'do not lose');
  assert.equal(fs.readlinkSync(path.join(quarantine, 'link')), 'new\nfile.txt');
  assert.equal(fs.readFileSync(file('README.md'), 'utf8'), 'original docs\n');
  assert.equal(fs.readFileSync(file('src/code.js'), 'utf8'), 'original code\n');
  assert.equal(fs.readFileSync(file('ignored.txt'), 'utf8'), 'ignored work');
  assert.equal(fs.existsSync(file('src/staged.txt')), false);
  assert.equal(fs.existsSync(file('src/scratch.txt')), false);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(restoreWorkingTree({ repo, id: 42, dataDir, allowPaths: ['src/'] }), { quarantined: [] });
});
