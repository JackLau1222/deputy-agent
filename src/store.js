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

  CREATE TABLE IF NOT EXISTS module_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, module_id TEXT NOT NULL, dedupe_key TEXT, chat_id TEXT,
    kind TEXT NOT NULL, priority TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL,
    release_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
    message_ids_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_module_outbox_live_dedupe ON module_outbox(module_id, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status != 'dry_run';
  CREATE INDEX IF NOT EXISTS idx_module_outbox_due ON module_outbox(status, release_at, next_attempt_at);
  CREATE INDEX IF NOT EXISTS idx_module_outbox_rate ON module_outbox(module_id, kind, status, updated_at);

  CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT    NOT NULL,
    ts    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS selfedit (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    request     TEXT    NOT NULL,
    status      TEXT    NOT NULL,
    head_before TEXT,
    head_after  TEXT,
    verify_ok   INTEGER,
    verify_tail TEXT,
    diff_stat   TEXT,
    notified_at INTEGER,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS boots (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    pid        INTEGER,
    version    TEXT,
    started_at INTEGER NOT NULL,
    healthy_at INTEGER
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

  -- A task is work handed to an agent that outlives a single chat turn: the
  -- spawner returns immediately and this row is how we find the pane, the
  -- transcript and the conclusion again later.
  CREATE TABLE IF NOT EXISTS tasks (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT,
    pane_id      TEXT,
    tab_id       TEXT,
    cwd          TEXT,
    task         TEXT,
    artifact     TEXT,
    chat_id      TEXT,
    status       TEXT NOT NULL,
    session_id   TEXT,
    baseline_seq INTEGER,
    result       TEXT,
    reason       TEXT,
    notified_at  INTEGER,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks (status, id);

  -- A one-off reminder fires once at a wall-clock minute and then expires.
  -- status is the whole state machine: pending -> sending -> fired, with
  -- missed/failed/canceled as terminals. Claiming is a conditional UPDATE so
  -- two processes (daemon + CLI) can never both send the same row.
  CREATE TABLE IF NOT EXISTS once_tasks (
    id         TEXT PRIMARY KEY,
    due_at     INTEGER NOT NULL,
    kind       TEXT    NOT NULL DEFAULT 'text',
    text       TEXT    NOT NULL,
    chat_id    TEXT,
    status     TEXT    NOT NULL,
    note       TEXT,
    created_at INTEGER NOT NULL,
    fired_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_once_tasks_due ON once_tasks (status, due_at);

  -- Code-enforced human-in-the-loop approvals for mutating tools.
  CREATE TABLE IF NOT EXISTS approvals (
    id          TEXT PRIMARY KEY,
    chat_id     TEXT    NOT NULL,
    open_id     TEXT,
    tool        TEXT    NOT NULL,
    input_json  TEXT    NOT NULL,
    summary     TEXT    NOT NULL,
    status      TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_approvals_chat ON approvals (chat_id, status, created_at);
`;

/**
 * Build a store over an arbitrary database file. Exposed so tests can run
 * against a temp directory instead of the live state database.
 */
export function createStore(dbPath, historyLimit = () => config.agent.historyMessages) {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  // Hold a write lock while inspecting the schema so concurrent opens cannot
  // both try to add the same columns.
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(runs)').all().map(({ name }) => name));
    if (!columns.has('cache_read')) db.exec('ALTER TABLE runs ADD COLUMN cache_read INTEGER DEFAULT 0');
    if (!columns.has('cache_creation')) db.exec('ALTER TABLE runs ADD COLUMN cache_creation INTEGER DEFAULT 0');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    db.close();
    throw err;
  }

  const stmts = {
    seenInsert: db.prepare('INSERT OR IGNORE INTO seen_events (event_id, ts) VALUES (?, ?)'),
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
    selfInsert: db.prepare(
      'INSERT INTO selfedit (request, status, head_before, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ),
    selfGet: db.prepare('SELECT * FROM selfedit WHERE id = ?'),
    selfLatest: db.prepare('SELECT * FROM selfedit ORDER BY id DESC LIMIT 1'),
    selfList: db.prepare('SELECT * FROM selfedit ORDER BY id DESC LIMIT ?'),
    selfUpdate: db.prepare(
      'UPDATE selfedit SET status = ?, head_after = ?, verify_ok = ?, verify_tail = ?, diff_stat = ?, updated_at = ? WHERE id = ?',
    ),
    selfCountSince: db.prepare('SELECT count(*) AS c FROM selfedit WHERE created_at >= ?'),
    selfPendingNotices: db.prepare(
      "SELECT * FROM selfedit WHERE status IN ('applied','rolled_back') AND notified_at IS NULL ORDER BY id",
    ),
    selfMarkNotified: db.prepare('UPDATE selfedit SET notified_at = ?, updated_at = ? WHERE id = ?'),
    bootInsert: db.prepare('INSERT INTO boots (pid, version, started_at) VALUES (?, ?, ?)'),
    bootHealthy: db.prepare('UPDATE boots SET healthy_at = ? WHERE id = ?'),
    bootLatest: db.prepare('SELECT * FROM boots ORDER BY id DESC LIMIT 1'),
    bootCountSince: db.prepare('SELECT count(*) AS c FROM boots WHERE started_at >= ?'),
    bootUnhealthySince: db.prepare(
      'SELECT count(*) AS c FROM boots WHERE started_at >= ? AND healthy_at IS NULL',
    ),

    runFinish: db.prepare(
      'UPDATE runs SET status = ?, reply = ?, tokens_in = ?, tokens_out = ?, cache_read = ?, cache_creation = ?, ended_at = ? WHERE id = ?',
    ),

    taskInsert: db.prepare(
      `INSERT INTO tasks (name, pane_id, tab_id, cwd, task, artifact, chat_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    taskGet: db.prepare('SELECT * FROM tasks WHERE id = ?'),
    taskByStatus: db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY id DESC LIMIT ?'),
    taskRecent: db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?'),
    taskSetStatus: db.prepare(
      'UPDATE tasks SET status = ?, result = ?, reason = ?, updated_at = ? WHERE id = ?',
    ),
    taskSetSession: db.prepare(
      'UPDATE tasks SET session_id = ?, baseline_seq = ?, updated_at = ? WHERE id = ?',
    ),
    taskSetBaseline: db.prepare('UPDATE tasks SET baseline_seq = ?, updated_at = ? WHERE id = ?'),
    taskMarkNotified: db.prepare('UPDATE tasks SET notified_at = ?, updated_at = ? WHERE id = ?'),
    taskUnnotified: db.prepare(
      "SELECT * FROM tasks WHERE status != 'running' AND notified_at IS NULL ORDER BY id",
    ),

    onceInsert: db.prepare(
      `INSERT INTO once_tasks (id, due_at, kind, text, chat_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    ),
    onceGet: db.prepare('SELECT * FROM once_tasks WHERE id = ?'),
    onceByStatus: db.prepare(
      'SELECT * FROM once_tasks WHERE status = ? ORDER BY due_at ASC, created_at ASC LIMIT ?',
    ),
    onceAll: db.prepare('SELECT * FROM once_tasks ORDER BY due_at ASC, created_at ASC LIMIT ?'),
    onceByStatusForChat: db.prepare(
      'SELECT * FROM once_tasks WHERE status = ? AND (chat_id = ? OR (? = 1 AND chat_id IS NULL)) ORDER BY due_at ASC, created_at ASC LIMIT ?',
    ),
    onceAllForChat: db.prepare(
      'SELECT * FROM once_tasks WHERE (chat_id = ? OR (? = 1 AND chat_id IS NULL)) ORDER BY due_at ASC, created_at ASC LIMIT ?',
    ),
    onceDue: db.prepare(
      "SELECT * FROM once_tasks WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT ?",
    ),
    onceClaim: db.prepare(
      "UPDATE once_tasks SET status = 'sending', note = ? WHERE id = ? AND status = 'pending'",
    ),
    onceFinish: db.prepare(
      'UPDATE once_tasks SET status = ?, fired_at = ?, note = ? WHERE id = ?',
    ),
    onceCancel: db.prepare(
      "UPDATE once_tasks SET status = 'canceled', note = ? WHERE id = ? AND status = 'pending'",
    ),
    onceRecoverSending: db.prepare(
      "UPDATE once_tasks SET status = 'fired', fired_at = ?, note = ? WHERE status = 'sending'",
    ),

    approvalInsert: db.prepare(
      `INSERT INTO approvals (id, chat_id, open_id, tool, input_json, summary, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ),
    approvalGet: db.prepare('SELECT * FROM approvals WHERE id = ?'),
    approvalPendingForChat: db.prepare(
      "SELECT * FROM approvals WHERE chat_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT ?",
    ),
    approvalResolve: db.prepare(
      "UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
    ),
    approvalExpire: db.prepare(
      "UPDATE approvals SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND expires_at <= ?",
    ),

    pruneSeen: db.prepare('DELETE FROM seen_events WHERE ts < ?'),
    pruneRuns: db.prepare('DELETE FROM runs WHERE started_at < ?'),
    pruneApprovals: db.prepare("DELETE FROM approvals WHERE status != 'pending' AND created_at < ?"),

    runStats: db.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_count,
         SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count,
         SUM(CASE WHEN status = 'truncated' THEN 1 ELSE 0 END) AS truncated_count,
         COALESCE(SUM(tokens_in), 0) AS tokens_in,
         COALESCE(SUM(tokens_out), 0) AS tokens_out,
         COALESCE(SUM(cache_read), 0) AS cache_read,
         COALESCE(SUM(cache_creation), 0) AS cache_creation,
         COALESCE(AVG(CASE WHEN ended_at IS NOT NULL AND started_at IS NOT NULL THEN ended_at - started_at END), 0) AS avg_ms
       FROM runs
       WHERE started_at >= ?`,
    ),
  };

  function expireApprovals(now = Date.now()) {
    return Number(stmts.approvalExpire.run(now, now).changes);
  }

  return {
    /** Returns true the first time an event id is seen; false on redelivery. */
    markEvent(eventId) {
      if (!eventId) return true;
      return stmts.seenInsert.run(eventId, Date.now()).changes === 1;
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

    enqueueModuleOutputs(rows) {
      const insert = db.prepare(`INSERT OR IGNORE INTO module_outbox
        (module_id,dedupe_key,chat_id,kind,priority,payload_json,status,release_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      let inserted = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of rows) {
          const t = r.now ?? r.createdAt ?? Date.now();
          inserted += insert.run(r.moduleId, r.dedupeKey ?? null, r.chatId ?? null, r.kind, r.priority,
            r.payloadJson ?? JSON.stringify(r.payload), r.status, r.releaseAt, t, t).changes;
        }
        db.exec('COMMIT');
        return { inserted, ignored: rows.length - inserted };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    dueModuleOutbox(now = Date.now(), limit = 50) {
      return db.prepare(`SELECT * FROM module_outbox WHERE status IN ('pending','held') AND release_at <= ?
        AND next_attempt_at <= ? ORDER BY id LIMIT ?`).all(now, now, limit);
    },
    markModuleOutboxSent(id, { chatId, messageIds = [], now = Date.now() }) {
      db.prepare(`UPDATE module_outbox SET status='sent',chat_id=?,message_ids_json=?,error=NULL,updated_at=? WHERE id=?`)
        .run(chatId, JSON.stringify(messageIds), now, id);
    },
    markModuleOutboxHeld(id, { releaseAt, now = Date.now() }) {
      db.prepare("UPDATE module_outbox SET status='held',release_at=?,updated_at=? WHERE id=?").run(releaseAt, now, id);
    },
    markModuleOutboxRetry(id, { attempts, nextAttemptAt, error = null, failed = false, now = Date.now() }) {
      db.prepare(`UPDATE module_outbox SET status=?,attempts=?,next_attempt_at=?,error=?,updated_at=? WHERE id=?`)
        .run(failed ? 'failed' : 'pending', attempts, nextAttemptAt, error, now, id);
    },
    countModuleOutboxSentSince(moduleId, kind, sinceMs) {
      return db.prepare("SELECT count(*) AS n FROM module_outbox WHERE module_id=? AND kind=? AND status='sent' AND updated_at>=?")
        .get(moduleId, kind, sinceMs).n;
    },
    recentModuleDryRuns(moduleId, limit = 5) {
      return db.prepare(`SELECT id,kind,priority,payload_json,created_at FROM module_outbox
        WHERE module_id=? AND status='dry_run' ORDER BY id DESC LIMIT ?`).all(moduleId, limit);
    },
    moduleOutboxSummary(moduleId) {
      const counts = { pending: 0, held: 0, sent: 0, dry_run: 0, failed: 0 };
      for (const row of db.prepare('SELECT status,count(*) AS n FROM module_outbox WHERE module_id=? GROUP BY status').all(moduleId)) {
        counts[row.status] = row.n;
      }
      return counts;
    },
    pruneModuleOutbox(moduleId, beforeMs) {
      return db.prepare("DELETE FROM module_outbox WHERE module_id=? AND status IN ('sent','dry_run','failed') AND updated_at<?")
        .run(moduleId, beforeMs).changes;
    },
    pruneModuleReplyBindings(moduleId, beforeMs) {
      return db.prepare(`DELETE FROM kv WHERE key LIKE 'reply:msg:%' AND json_valid(value)
        AND json_extract(value,'$.moduleId')=? AND json_extract(value,'$.ts')<?`).run(moduleId, beforeMs).changes;
    },

    startRun({ chatId, agent, task }) {
      const info = stmts.runStart.run(chatId ?? null, agent ?? null, task ?? null, 'running', Date.now());
      return Number(info.lastInsertRowid);
    },

    finishRun(id, { status, reply, tokensIn = 0, tokensOut = 0, cacheRead = 0, cacheCreation = 0 }) {
      try {
        stmts.runFinish.run(status, reply ?? null, tokensIn, tokensOut, cacheRead, cacheCreation, Date.now(), id);
      } catch {
        /* bookkeeping must never break a reply */
      }
    },

    /* ---- self-edit bookkeeping ---- */
    createSelfedit({ request, status = 'editing', headBefore = null }) {
      const info = stmts.selfInsert.run(request, status, headBefore, Date.now(), Date.now());
      return Number(info.lastInsertRowid);
    },

    updateSelfedit(id, { status, headAfter = null, verifyOk = null, verifyTail = null, diffStat = null }) {
      stmts.selfUpdate.run(status, headAfter, verifyOk, verifyTail, diffStat, Date.now(), id);
    },

    getSelfedit(id) {
      return stmts.selfGet.get(id) ?? null;
    },

    latestSelfedit() {
      return stmts.selfLatest.get() ?? null;
    },

    listSelfedit(limit = 10) {
      return stmts.selfList.all(limit);
    },

    countSelfeditSince(sinceMs) {
      return Number(stmts.selfCountSince.get(sinceMs)?.c ?? 0);
    },

    pendingSelfeditNotices() {
      return stmts.selfPendingNotices.all();
    },

    markSelfeditNotified(id) {
      stmts.selfMarkNotified.run(Date.now(), Date.now(), id);
    },

    /* ---- boot watchdog ---- */
    recordBoot({ pid, version }) {
      const info = stmts.bootInsert.run(pid ?? null, version ?? null, Date.now());
      return Number(info.lastInsertRowid);
    },

    markBootHealthy(id) {
      stmts.bootHealthy.run(Date.now(), id);
    },

    latestBoot() {
      return stmts.bootLatest.get() ?? null;
    },

    countBootsSince(sinceMs) {
      return Number(stmts.bootCountSince.get(sinceMs)?.c ?? 0);
    },

    /** Boots that never reported healthy — the real crash-loop signal. */
    countUnhealthyBootsSince(sinceMs) {
      return Number(stmts.bootUnhealthySince.get(sinceMs)?.c ?? 0);
    },

    /* ---- background tasks ---- */
    createTask({ name, paneId, tabId, cwd = '', task, artifact = null, chatId = null }) {
      const info = stmts.taskInsert.run(
        name ?? null,
        paneId ?? null,
        tabId ?? null,
        cwd || null,
        task ?? null,
        artifact,
        chatId,
        'running',
        Date.now(),
        Date.now(),
      );
      return Number(info.lastInsertRowid);
    },

    getTask(id) {
      return stmts.taskGet.get(id) ?? null;
    },

    runningTasks(limit = 50) {
      return stmts.taskByStatus.all('running', limit);
    },

    recentTasks(limit = 10) {
      return stmts.taskRecent.all(limit);
    },

    finishTask(id, { status, result = null, reason = null }) {
      stmts.taskSetStatus.run(status, result, reason, Date.now(), id);
    },

    linkTaskSession(id, { sessionId, baselineSeq = null }) {
      stmts.taskSetSession.run(sessionId, baselineSeq, Date.now(), id);
    },

    setTaskBaseline(id, baselineSeq) {
      stmts.taskSetBaseline.run(baselineSeq, Date.now(), id);
    },

    /** Finished tasks whose owner has not been told yet. */
    unnotifiedTasks() {
      return stmts.taskUnnotified.all();
    },

    markTaskNotified(id) {
      stmts.taskMarkNotified.run(Date.now(), Date.now(), id);
    },

    /* ---- one-off scheduled reminders ---- */
    createOnceTask({ id, dueAt, kind = 'text', text, chatId = null, createdAt = Date.now() }) {
      stmts.onceInsert.run(id, dueAt, kind, text, chatId, createdAt);
      return stmts.onceGet.get(id);
    },

    getOnceTask(id) {
      return stmts.onceGet.get(id) ?? null;
    },

    onceTasksByStatus(status, limit = 100) {
      return stmts.onceByStatus.all(status, limit);
    },

    allOnceTasks(limit = 200) {
      return stmts.onceAll.all(limit);
    },

    onceTasksByStatusForChat(status, chatId, includeNull, limit = 100) {
      return stmts.onceByStatusForChat.all(status, chatId, Number(Boolean(includeNull)), limit);
    },

    allOnceTasksForChat(chatId, includeNull, limit = 200) {
      return stmts.onceAllForChat.all(chatId, Number(Boolean(includeNull)), limit);
    },

    dueOnceTasks(now = Date.now(), limit = 50) {
      return stmts.onceDue.all(now, limit);
    },

    /** Conditional claim; true only for the one caller that flipped pending→sending. */
    claimOnceTask(id, note = null) {
      return Number(stmts.onceClaim.run(note, id).changes) === 1;
    },

    finishOnceTask(id, { status, firedAt = null, note = null }) {
      stmts.onceFinish.run(status, firedAt, note, id);
    },

    cancelOnceTask(id, note = null) {
      return Number(stmts.onceCancel.run(note, id).changes) === 1;
    },

    /** Startup: rows stuck in `sending` predate a crash, treat them as delivered. */
    recoverSendingOnceTasks(note = null, firedAt = Date.now()) {
      return Number(stmts.onceRecoverSending.run(firedAt, note).changes);
    },

    /* ---- write-tool approvals ---- */
    createApproval({ id, chatId, openId = null, tool, input, summary, createdAt = Date.now(), expiresAt }) {
      stmts.approvalInsert.run(
        id,
        chatId,
        openId,
        tool,
        JSON.stringify(input ?? {}),
        summary,
        createdAt,
        expiresAt,
      );
      return stmts.approvalGet.get(id);
    },

    getApproval(id) {
      return stmts.approvalGet.get(id) ?? null;
    },

    pendingApprovals(chatId, now = Date.now(), limit = 20) {
      return stmts.approvalPendingForChat.all(chatId, now, limit);
    },

    resolveApproval(id, status, resolvedAt = Date.now()) {
      return Number(stmts.approvalResolve.run(status, resolvedAt, id).changes) === 1;
    },

    expireApprovals,

    /* ---- observability & retention ---- */
    runStats(sinceMs = 0) {
      const row = stmts.runStats.get(sinceMs) ?? {};
      return {
        total: Number(row.total ?? 0),
        ok: Number(row.ok_count ?? 0),
        error: Number(row.error_count ?? 0),
        truncated: Number(row.truncated_count ?? 0),
        tokensIn: Number(row.tokens_in ?? 0),
        tokensOut: Number(row.tokens_out ?? 0),
        cacheRead: Number(row.cache_read ?? 0),
        cacheCreation: Number(row.cache_creation ?? 0),
        avgMs: Math.round(Number(row.avg_ms ?? 0)),
      };
    },

    prune({ seenBeforeMs = 0, runsBeforeMs = 0, approvalsBeforeMs = 0, now = Date.now() } = {}) {
      const expired = expireApprovals(now);
      const seen = seenBeforeMs > 0 ? Number(stmts.pruneSeen.run(seenBeforeMs).changes) : 0;
      const runs = runsBeforeMs > 0 ? Number(stmts.pruneRuns.run(runsBeforeMs).changes) : 0;
      const approvals = approvalsBeforeMs > 0 ? Number(stmts.pruneApprovals.run(approvalsBeforeMs).changes) : 0;
      return { seen, runs, approvals, expired };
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

let defaultStore = null;

function getDefaultStore() {
  if (!defaultStore) {
    defaultStore = createStore(path.join(config.dataDir, 'deputy-agent.db'));
  }
  return defaultStore;
}

/**
 * Lazy singleton proxy over the live database.
 *
 * Opening SQLite lazily means importing `createStore` or any module that
 * references `store` (e.g., in parallel unit tests or pure helpers) never
 * touches or locks `state/deputy-agent.db` until a method is actually called.
 */
export const store = new Proxy(
  {},
  {
    get(_target, prop) {
      const target = getDefaultStore();
      const val = target[prop];
      return typeof val === 'function' ? val.bind(target) : val;
    },
  },
);
