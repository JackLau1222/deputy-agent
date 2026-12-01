import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS seen_events (
    event_id TEXT PRIMARY KEY,
    ts       INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT    NOT NULL,
    role    TEXT    NOT NULL,
    content TEXT    NOT NULL,
    ts      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages (chat_id, id);

  CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT    NOT NULL,
    ts    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id    TEXT,
    agent      TEXT,
    task       TEXT,
    status     TEXT,
    reply      TEXT,
    tokens_in  INTEGER,
    tokens_out INTEGER,
    started_at INTEGER,
    ended_at   INTEGER
  );
`;

/**
 * Build a store over an arbitrary database file. Exposed so tests can run
 * against a temp directory instead of the live state database.
 */
export function createStore(dbPath, historyLimit = () => config.agent.historyMessages) {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);

  const stmts = {
    seenInsert: db.prepare('INSERT OR IGNORE INTO seen_events (event_id, ts) VALUES (?, ?)'),
    seenGet: db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?'),
    msgInsert: db.prepare('INSERT INTO messages (chat_id, role, content, ts) VALUES (?, ?, ?, ?)'),
    msgRecent: db.prepare(
      'SELECT role, content, ts FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?',
    ),
    msgClear: db.prepare('DELETE FROM messages WHERE chat_id = ?'),
    kvGet: db.prepare('SELECT value FROM kv WHERE key = ?'),
    kvSet: db.prepare(
      'INSERT INTO kv (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts',
    ),
    runStart: db.prepare(
      'INSERT INTO runs (chat_id, agent, task, status, started_at) VALUES (?, ?, ?, ?, ?)',
    ),
    runFinish: db.prepare(
      'UPDATE runs SET status = ?, reply = ?, tokens_in = ?, tokens_out = ?, ended_at = ? WHERE id = ?',
    ),
  };

  return {
    /** Returns true the first time an event id is seen; false on redelivery. */
    markEvent(eventId) {
      if (!eventId) return true;
      const hit = stmts.seenGet.get(eventId);
      if (hit) return false;
      stmts.seenInsert.run(eventId, Date.now());
      return true;
    },

    appendMessage(chatId, role, content) {
      stmts.msgInsert.run(chatId, role, content, Date.now());
    },

    /** Oldest-first recent history, shaped for the Messages API. */
    history(chatId, limit = historyLimit()) {
      const rows = stmts.msgRecent.all(chatId, limit).reverse();
      return rows.map((r) => ({ role: r.role, content: r.content }));
    },

    clearHistory(chatId) {
      stmts.msgClear.run(chatId);
    },

    getJson(key, fallback = null) {
      const row = stmts.kvGet.get(key);
      if (!row) return fallback;
      try {
        return JSON.parse(row.value);
      } catch {
        return fallback;
      }
    },

    setJson(key, value) {
      stmts.kvSet.run(key, JSON.stringify(value), Date.now());
    },

    startRun({ chatId, agent, task }) {
      const info = stmts.runStart.run(chatId ?? null, agent ?? null, task ?? null, 'running', Date.now());
      return Number(info.lastInsertRowid);
    },

    finishRun(id, { status, reply, tokensIn = 0, tokensOut = 0 }) {
      try {
        stmts.runFinish.run(status, reply ?? null, tokensIn, tokensOut, Date.now(), id);
      } catch {
        /* bookkeeping must never break a reply */
      }
    },

    close() {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    },
  };
}

export const store = createStore(path.join(config.dataDir, 'deputy-agent.db'));
