import { MAX_MARKDOWN_CHARS, MAX_REPLY_CONTEXT_BYTES } from './runner.js';

export function parseQuietHours(spec) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(spec)) return null;
  const [start, end] = spec.split('-').map(s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3)));
  return { start, end };
}

export function quietWindowEnd(spec, nowMs) {
  const window = parseQuietHours(spec);
  if (!window) return null;
  const { start, end } = window;
  const d = new Date(nowMs);
  const minute = d.getHours() * 60 + d.getMinutes();
  if (start <= end ? minute < start || minute >= end : minute < start && minute >= end) return null;
  if (minute >= end) d.setDate(d.getDate() + 1);
  return d.setHours(0, end, 0, 0);
}

function rollup(id, items) {
  const title = '【' + id + '】汇总通知（' + items.length + ' 条）';
  let markdown = '';
  const context = { rollup: true, items: [] };
  for (const [i, item] of items.entries()) {
    const line = '• ' + item.title.slice(0, 150) + '：' + item.markdown.slice(0, 180) + '\n';
    if (markdown.length + line.length > MAX_MARKDOWN_CHARS - 30) {
      markdown += '… 另有 ' + (items.length - i) + ' 条';
      break;
    }
    markdown += line;
  }
  for (const { title, replyContext } of items) {
    context.items.push({ title, replyContext });
    if (Buffer.byteLength(JSON.stringify(context)) > MAX_REPLY_CONTEXT_BYTES) context.items.pop();
  }
  return { title, markdown, replyContext: items.some(x => x.replyContext != null) ? context : null };
}

export function createModuleOutputPolicy({ store, deliver, bindReply, resolveChatId, log, now = Date.now }) {
  function enqueue(mod, outputs, { modeOverride, chatIdOverride } = {}) {
    const mode = modeOverride ?? mod.output.mode;
    if (mode === 'muted' || !outputs?.length) return { inserted: 0, ignored: 0, muted: mode === 'muted' };
    const t = now();
    return store.enqueueModuleOutputs(outputs.map(payload => {
      const { kind = 'alert', priority = 'normal', dedupeKey } = payload;
      const end = mode === 'live' && priority !== 'urgent' && kind !== 'digest' ? quietWindowEnd(mod.output.quietHours, t) : null;
      return { moduleId: mod.id, chatId: chatIdOverride, dedupeKey, kind, priority, payload, now: t,
        releaseAt: end ?? t, status: mode === 'dry-run' ? 'dry_run' : end != null ? 'held' : 'pending' };
    }));
  }

  async function send({ mod, chatId, rows }) {
    const row = rows[0];
    const limit = mod.output.maxPerHour;
    if (row.kind === 'alert' && row.priority !== 'urgent' && limit > 0 &&
      store.countModuleOutboxSentSince(mod.id, 'alert', now() - 3600000) >= limit) {
      for (const r of rows) store.markModuleOutboxHeld(r.id, { releaseAt: now() + 300000, now: now() });
      return;
    }
    const items = rows.map(r => JSON.parse(r.payload_json));
    const p = items.length > 1 ? rollup(mod.id, items) : items[0];
    let messageIds;
    try {
      messageIds = await deliver(chatId, p.markdown, { title: p.title, template: p.template || 'blue', footer: p.footer || '' });
    } catch (err) {
      for (const r of rows) {
        const attempts = r.attempts + 1;
        const delay = [60, 120, 300, 900][Math.min(3, r.attempts)];
        store.markModuleOutboxRetry(r.id, { attempts, nextAttemptAt: now() + delay * 1000, failed: attempts >= 8, error: err.message, now: now() });
      }
      return;
    }
    for (const r of rows) store.markModuleOutboxSent(r.id, { chatId, messageIds, now: now() });
    if (p.replyContext != null) bindReply?.(store, messageIds, { moduleId: mod.id, chatId, replyContext: p.replyContext, now: now() });
  }

  async function drain(modsById) {
    const groups = new Map();
    for (const row of store.dueModuleOutbox(now(), 50)) {
      const mod = modsById.get(row.module_id);
      const chatId = mod && (row.chat_id || mod.output.chatId || resolveChatId?.());
      if (!chatId || mod.enabled === false) {
        store.markModuleOutboxRetry(row.id, { attempts: row.attempts, nextAttemptAt: now() + 60000, now: now() });
        continue;
      }
      const key = row.status === 'held' ? JSON.stringify([mod.id, chatId]) : row.id;
      if (!groups.has(key)) groups.set(key, { mod, chatId, rows: [] });
      groups.get(key).rows.push(row);
    }
    for (const group of groups.values()) {
      try { await send(group); } catch (err) { log?.warn?.('模块发件箱异常', err.message); }
    }
  }

  // Serialize timer and interactive flushes so they cannot deliver the same row twice.
  let tail = Promise.resolve();
  function flush(modsById) {
    tail = tail.catch(() => {}).then(() => drain(modsById));
    return tail;
  }
  return { enqueue, flush };
}
