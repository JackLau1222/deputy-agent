import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Grok Build's session.sqlite is an internal, content-addressed store. Its
// protobuf snapshots contain ordered message hashes (field 1) and a turn
// descriptor (field 52). Only read those fields; never search message text
// for the answer or assume SQLite insertion order is conversation order.
function* fields(bytes) {
  let pos = 0;
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 70 && pos < bytes.length; shift += 7) {
      const byte = bytes[pos++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Incomplete varint');
  }
  while (pos < bytes.length) {
    const tag = varint();
    if (tag < 8 || tag > 0xffffffff) throw new Error('Invalid field');
    const field = tag >>> 3;
    switch (tag & 7) {
      case 0: yield [field, varint()]; break;
      case 1: pos += 8; break;
      case 2: {
        const length = varint();
        if (length > bytes.length - pos) throw new Error('Truncated field');
        yield [field, bytes.subarray(pos, pos + length)];
        pos += length;
        break;
      }
      case 5: pos += 4; break;
      default: throw new Error('Unsupported wire type');
    }
    if (pos > bytes.length) throw new Error('Truncated field');
  }
}

function finalHash(bytes, turnId) {
  let last, completed = false;
  for (const [field, value] of fields(bytes)) {
    if (field === 1) last = value;
    if (field === 52 && Buffer.isBuffer(value)) {
      const descriptor = new Map(fields(value));
      completed = descriptor.get(1)?.toString() === turnId && descriptor.get(2) === 2;
    }
  }
  return completed && last?.length === 32 ? last : null;
}

function visibleText(bytes, hash) {
  if (!bytes || !createHash('sha256').update(bytes).digest().equals(hash)) return '';
  const msg = JSON.parse(Buffer.from(bytes).toString('utf8'));
  const phase = msg.providerOptions?.cursor?.openaiPhase;
  if (msg.role !== 'assistant' || (phase && phase !== 'final_answer') || !Array.isArray(msg.content)) return '';
  if (msg.content.some(c => c.type !== 'text' && c.type !== 'reasoning')) return '';
  return msg.content.filter(c => c.type === 'text' && typeof c.text === 'string')
    .map(c => c.text).join('\n').trim();
}

/** null = legacy format; '' = identity present, no verified final text yet.
 * Never substitute an ordinal Markdown match in the latter case. */
export function readGrokTurn(file, turnId) {
  if (!turnId || !existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const snapshots = db.prepare(`
      SELECT value FROM cursorDiskKV
      WHERE key GLOB 'agentKv:blob:*' AND typeof(value) = 'blob'
        AND length(value) <= 8388608 AND instr(value, ?) > 0
      ORDER BY rowid DESC`);
    const message = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
    for (const { value } of snapshots.iterate(Buffer.from(turnId))) {
      let hash;
      try { hash = finalHash(Buffer.from(value), turnId); }
      catch { continue; } // Other blob types can also contain the request ID.
      if (hash) return visibleText(message.get(`agentKv:blob:${hash.toString('hex')}`)?.value, hash);
    }
    return '';
  } catch {
    // A transient read failure must not authorize a different turn's text.
    return '';
  } finally {
    db?.close();
  }
}
