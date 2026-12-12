import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSessionCompletion } from '../src/sessions.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-grok-'));
  const dir = path.join(root, 'session');
  fs.mkdirSync(dir);
  const db = new DatabaseSync(path.join(dir, 'session.sqlite'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)');
  function blob(bytes) {
    const hash = createHash('sha256').update(bytes).digest();
    db.prepare('INSERT OR IGNORE INTO cursorDiskKV VALUES (?, ?)').run(`agentKv:blob:${hash.toString('hex')}`, bytes);
    return hash;
  }
  const message = (text, overrides = {}) => blob(Buffer.from(JSON.stringify({
    role: 'assistant', content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text }], ...overrides,
  })));
  // Minimal wire fixture: repeated field 1 contains message hashes, field
  // 52 holds the request ID (1) and state (2). 1 = working; 2 = finished.
  const snapshot = (id, hashes, status = 2) => blob(Buffer.concat([
    ...hashes.map(hash => Buffer.concat([Buffer.from([10, 32]), hash])),
    Buffer.from([0xa2, 3, 40, 10, 36]), Buffer.from(id), Buffer.from([16, status]),
  ]));
  const turns = [];
  function end(turnNumber, time, turnId = randomUUID()) {
    turns.push({ turnId, turnNumber, endedAt: new Date(time).toISOString() });
    fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({ turns }));
    return turnId;
  }
  const read = (sinceMs, now = 100_000) => readSessionCompletion('session', {
    kind: 'grok', grokSessionsDir: root, sinceMs, now, first: true,
    runSync: () => ({ status: 0, stdout: '## User\n\nagain\n\n## Assistant\n\nwrong turn' }),
  });
  return { end, message, snapshot, read, blob };
}

test('[REQ-048] Grok joins final messages by turn ID across invisible prompts and repeated user text', t => {
  const { end, message, snapshot, read } = fixture(t);
  const a = end(33, 1000), b = end(34, 2000), c = end(35, 3000);
  const one = message('deployed'), two = message('running'), three = message('verified');
  snapshot(a, [one]);
  snapshot(b, [one, two]);
  snapshot(c, [one, two, three]);
  snapshot(randomUUID(), [one, two, three, message('next reply')], 1);
  assert.equal(read(1000).reply, 'deployed');
  assert.equal(read(1001).reply, 'running');
  assert.equal(read(2001, 3010).reply, 'verified');
  assert.equal(read(3001).turnEnd, null);
});

test('[REQ-048] usage-only child entries never complete an interactive turn', t => {
  const { end, message, snapshot, read } = fixture(t);
  end(1, 1000, `usage:${randomUUID()}`);
  assert.equal(read(0).turnEnd, null);
  snapshot(end(1, 2000), [message('real conclusion')]);
  assert.equal(read(0).turnEnd.time, 2000);
  assert.equal(read(0).reply, 'real conclusion');
});

test('[REQ-048] a partial snapshot cannot leak a previous reply, a tool result or commentary', t => {
  const { end, message, snapshot, read, blob } = fixture(t);
  const previous = message('old');
  const id = end(1, 1000);
  snapshot(id, [previous, message('working')], 1);
  blob(Buffer.concat([Buffer.from([0xa2, 3, 100, 10, 36]), Buffer.from(id)]));
  assert.equal(read(0, 1500).pending, true);
  snapshot(id, [previous, message('done')]);
  assert.equal(read(0, 2000).reply, 'done');
  const tool = message('tool data', { role: 'tool' });
  const note = message('still running', { providerOptions: { cursor: { openaiPhase: 'commentary' } } });
  for (const [n, hash] of [tool, note, Buffer.alloc(32), message('partial', {
    content: [{ type: 'text', text: 'partial' }, { type: 'tool-call' }],
  })].entries()) {
    const time = 3000 + n;
    snapshot(end(n + 2, time), [previous, hash]);
    assert.equal(read(time, time + 50).pending, true);
    const missing = read(time);
    assert.equal(missing.reply, '');
    assert.equal(missing.turnEnd.data.reason.kind, 'reply-unavailable');
  }
});
