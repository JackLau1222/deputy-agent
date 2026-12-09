import crypto from 'node:crypto';
import { log } from './log.js';

/**
 * One-off reminders: schedule an arbitrary text for a single wall-clock minute.
 *
 * Deliberately separate from the daily job. The daily job is "time of day,
 * repeat forever"; this is "absolute datetime, fire at most once". Keeping them
 * apart means the daily path (and its on-disk shape) does not change at all.
 *
 * Delivery is at-most-once by design: a row is claimed with a conditional
 * UPDATE (pending -> sending) before the Feishu call, and a row left in
 * `sending` by a crash is treated as delivered on the next boot. A duplicate
 * reminder is worse than a rare lost one, and the requirement is explicit that
 * a task must never fire twice.
 */

export const ONCE_PENDING = 'pending';
export const ONCE_SENDING = 'sending';
export const ONCE_FIRED = 'fired';
export const ONCE_MISSED = 'missed';
export const ONCE_FAILED = 'failed';
export const ONCE_CANCELED = 'canceled';

/**
 * How late a reminder may still be delivered after a restart / long tick.
 * Beyond this it is marked `missed` and never sent: a "16:00 standup" reminder
 * arriving at 19:00 is noise, not information.
 */
export const DEFAULT_GRACE_MS = 30 * 60_000;

/** A reminder that is more than this late gets an explicit 「补发」 footer. */
const LATE_NOTICE_MS = 60_000;

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/;
const pad = (n) => String(n).padStart(2, '0');

/** Local wall-clock `YYYY-MM-DD HH:MM` — the same clock the daily job uses. */
export function formatLocalDateTime(ms) {
  const d = new Date(Number(ms));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Server-local IANA zone name, for CLI output only. */
export function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
  } catch {
    return 'local';
  }
}

/**
 * Parse `YYYY-MM-DD HH:MM` (a `T` separator is accepted too) as **local** time.
 *
 * Built from components rather than `Date.parse` so the string is never
 * reinterpreted as UTC, and round-tripped so `2026-02-30` is rejected instead
 * of silently rolling into March.
 */
export function parseLocalDateTime(input) {
  const raw = String(input ?? '').trim();
  const m = LOCAL_RE.exec(raw);
  if (!m) {
    return { error: '时间格式应为 YYYY-MM-DD HH:MM（24 小时制，本地时区），例如 2026-12-09 16:00' };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);

  const d = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day ||
    d.getHours() !== hour ||
    d.getMinutes() !== minute
  ) {
    return { error: `无效的日期时间：${raw}` };
  }
  return { ms: d.getTime(), text: formatLocalDateTime(d.getTime()) };
}

/** 8 chars of base36 (~40 bits) — short enough to type, wide enough to not clash. */
export function newOnceId() {
  return crypto.randomBytes(5).readUIntBE(0, 5).toString(36).padStart(8, '0');
}

function normalizeGrace(graceMs) {
  const n = Number(graceMs);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_GRACE_MS;
  return n;
}

/**
 * CRUD + the firing loop over a `store` (see store.js). The store is injected
 * so tests can point at a temp SQLite file instead of the live one.
 */
export function createOnceTaskRegistry(store, { graceMs = DEFAULT_GRACE_MS, logger = log } = {}) {
  const grace = normalizeGrace(graceMs);

  function add({ at, text, chatId = null, kind = 'text', now = Date.now() }) {
    let parsed;
    if (typeof at === 'number') {
      if (!Number.isFinite(at)) throw new Error('无效的触发时间');
      parsed = { ms: at };
    } else {
      parsed = parseLocalDateTime(at);
    }
    if (parsed.error) throw new Error(parsed.error);
    if (kind !== 'text') throw new Error(`暂不支持的任务类型：${kind}（目前只有 text）`);

    const body = String(text ?? '').trim();
    if (!body) throw new Error('消息文本不能为空（--text）');

    const createdAt = Number(now);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = newOnceId();
      try {
        return store.createOnceTask({
          id,
          dueAt: parsed.ms,
          kind,
          text: body,
          chatId: chatId || null,
          createdAt,
        });
      } catch (err) {
        // A 40-bit id clash is astronomically unlikely; retry rather than fail.
        if (!/UNIQUE/i.test(String(err?.message ?? ''))) throw err;
      }
    }
    throw new Error('生成任务 id 连续冲突，请重试');
  }

  function get(id) {
    return store.getOnceTask(String(id ?? '').trim());
  }

  function pending(limit = 100, { chatId = null, includeNull = false } = {}) {
    return chatId == null
      ? store.onceTasksByStatus(ONCE_PENDING, limit)
      : store.onceTasksByStatusForChat(ONCE_PENDING, chatId, includeNull, limit);
  }

  function all(limit = 200, { chatId = null, includeNull = false } = {}) {
    return chatId == null
      ? store.allOnceTasks(limit)
      : store.allOnceTasksForChat(chatId, includeNull, limit);
  }

  /** Returns `{ ok, task }` or `{ ok:false, reason, task? }`. */
  function cancel(id, { chatId = null, includeNull = false } = {}) {
    const key = String(id ?? '').trim();
    const row = store.getOnceTask(key);
    if (!row || (chatId != null && row.chat_id !== chatId && !(includeNull && row.chat_id == null))) {
      return { ok: false, reason: 'not-found' };
    }
    if (row.status !== ONCE_PENDING) return { ok: false, reason: 'not-pending', task: row };

    const done = store.cancelOnceTask(key, '手动取消');
    if (!done) return { ok: false, reason: 'raced', task: store.getOnceTask(key) };
    return { ok: true, task: store.getOnceTask(key) };
  }

  /** Startup only: rows mid-send when the process died are assumed delivered. */
  function recoverStale() {
    const note = '进程重启前已进入发送阶段，按已投递处理（保证不重复发送）';
    const n = store.recoverSendingOnceTasks(note);
    if (n > 0) logger.warn(`回收 ${n} 条中断的一次性任务：按已发送处理，不再补发`);
    return n;
  }

  /**
   * Fire every due row. Returns one outcome per row so the CLI and tests can
   * assert on what happened without reading logs.
   *
   * `now` is injectable; `dryRun` never claims, sends, or mutates state.
   */
  async function runDue({ send, resolveChatId = () => '', now = Date.now(), dryRun = false, limit = 50 } = {}) {
    if (!dryRun && typeof send !== 'function') throw new Error('runDue: 缺少 send(chatId, text)');

    const due = store.dueOnceTasks(Number(now), limit);
    const outcomes = [];

    for (const row of due) {
      const dueAt = Number(row.due_at);
      const lateMs = Number(now) - dueAt;

      // Too old to be useful: expire it without sending.
      if (lateMs > grace) {
        const note = `超过补发窗口 ${Math.round(grace / 60_000)} 分钟（原定 ${formatLocalDateTime(dueAt)}），标记为错过`;
        if (dryRun) {
          outcomes.push({ action: 'would-miss', task: row, lateMs, note });
          continue;
        }
        if (!store.claimOnceTask(row.id, note)) continue; // canceled / claimed elsewhere
        store.finishOnceTask(row.id, { status: ONCE_MISSED, firedAt: null, note });
        logger.warn(`一次性任务 ${row.id} 已错过：原定 ${formatLocalDateTime(dueAt)}，${Math.round(lateMs / 60_000)} 分钟前，不补发`);
        outcomes.push({ action: 'missed', task: row, lateMs, note });
        continue;
      }

      const late = lateMs >= LATE_NOTICE_MS;
      const payload = late ? `${row.text}\n\n（补发：原定 ${formatLocalDateTime(dueAt)}）` : row.text;

      if (dryRun) {
        const target = row.chat_id || resolveChatId?.() || '';
        outcomes.push({
          action: late ? 'would-send-late' : 'would-send',
          task: row,
          lateMs,
          chatId: target,
          text: payload,
        });
        continue;
      }

      // Claim first: only the winning caller may send. This is the whole
      // anti-duplicate guarantee, including across daemon + CLI processes.
      if (!store.claimOnceTask(row.id, `领取于 ${formatLocalDateTime(now)}`)) continue;

      const chatId = row.chat_id || resolveChatId?.() || '';
      if (!chatId) {
        // Put it back so a later tick (inside the grace window) can still try.
        store.finishOnceTask(row.id, { status: ONCE_PENDING, firedAt: null, note: '没有可投递会话，等待重试' });
        logger.warn(`一次性任务 ${row.id} 没有投递会话，暂不发送（宽限期内会重试）`);
        outcomes.push({ action: 'no-chat', task: row, lateMs });
        continue;
      }

      try {
        await send(chatId, payload);
        store.finishOnceTask(row.id, {
          status: ONCE_FIRED,
          firedAt: Number(now),
          note: late ? `补发，延迟 ${Math.round(lateMs / 60_000)} 分钟` : null,
        });
        logger.info(
          `一次性任务 ${row.id} 已发送 → ${chatId}${late ? `（补发，延迟 ${Math.round(lateMs / 60_000)} 分钟）` : ''}`,
        );
        outcomes.push({ action: late ? 'sent-late' : 'sent', task: row, chatId, text: payload, lateMs });
      } catch (err) {
        const message = String(err?.message ?? err);
        store.finishOnceTask(row.id, { status: ONCE_FAILED, firedAt: null, note: message });
        logger.error(`一次性任务 ${row.id} 发送失败:`, message);
        outcomes.push({ action: 'failed', task: row, chatId, error: message, lateMs });
      }
    }

    return outcomes;
  }

  return { graceMs: grace, add, get, pending, all, cancel, recoverStale, runDue };
}
