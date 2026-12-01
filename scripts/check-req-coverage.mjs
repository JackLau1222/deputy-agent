#!/usr/bin/env node
/**
 * Requirement ↔ test coverage gate.
 *
 * Every `REQ-xxx` in docs/REQUIREMENTS.md must be referenced by at least one
 * test name (`[REQ-xxx] ...`), and every referenced id must exist in the doc.
 * Run by `npm run check:req`; exits 1 on any mismatch so CI/pretest catches
 * a requirement added without a regression test.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DOC = path.join(ROOT, 'docs/REQUIREMENTS.md');
const TEST_DIR = path.join(ROOT, 'tests');

const RE = /REQ-\d{3}/g;

function readDocIds() {
  const text = fs.readFileSync(DOC, 'utf8');
  const ids = new Set();
  for (const line of text.split('\n')) {
    // Only the requirement table rows count, not the mapping table below it.
    if (!line.startsWith('| REQ-')) continue;
    const m = line.match(/REQ-\d{3}/);
    if (m) ids.add(m[0]);
  }
  return ids;
}

function readTestIds() {
  const ids = new Map(); // id -> [files]
  if (!fs.existsSync(TEST_DIR)) return ids;
  for (const file of fs.readdirSync(TEST_DIR)) {
    if (!file.endsWith('.test.js')) continue;
    const text = fs.readFileSync(path.join(TEST_DIR, file), 'utf8');
    // Only count ids used in test titles: test('[REQ-xxx] ...')
    for (const m of text.matchAll(/test\(\s*'\[(REQ-\d{3})\]/g)) {
      const id = m[1];
      if (!ids.has(id)) ids.set(id, []);
      ids.get(id).push(file);
    }
  }
  return ids;
}

const docIds = readDocIds();
const testIds = readTestIds();

const missingTests = [...docIds].filter((id) => !testIds.has(id));
const orphanTests = [...testIds.keys()].filter((id) => !docIds.has(id));

console.log(`需求条目: ${docIds.size}  已被测试覆盖: ${testIds.size}`);

let failed = false;

if (missingTests.length) {
  failed = true;
  console.error('\n❌ 以下需求没有对应测试：');
  for (const id of missingTests) console.error(`   ${id}`);
}

if (orphanTests.length) {
  failed = true;
  console.error('\n❌ 以下测试引用了不存在的需求编号：');
  for (const id of orphanTests) console.error(`   ${id}  (${testIds.get(id).join(', ')})`);
}

if (failed) {
  console.error('\n修复方式：在 docs/REQUIREMENTS.md 补需求，或在 tests/ 补 test(\'[REQ-xxx] ...\')');
  process.exit(1);
}

console.log('\n✅ 需求与测试双向覆盖完整');
for (const id of [...docIds].sort()) {
  console.log(`   ${id}  →  ${[...new Set(testIds.get(id))].join(', ')}`);
}
