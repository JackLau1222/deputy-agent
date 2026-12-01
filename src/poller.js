import { config } from './config.js';
import { getClient } from './feishu.js';
import { store } from './store.js';
import { log } from './log.js';

/**
 * Polling fallback.
 *
 * The long connection is the primary transport. This poller exists for the case
 * where it is unavailable — but instead of always paying 30s-latency checks it
 * runs on a fast tick and only *acts* on every Nth tick while the primary link
 * is healthy. When the primary is down it polls every tick, so a broken socket
 * costs 5s of latency instead of 30s.
 */
const LOOKBACK_MS = 10 * 60 * 1000;

const seenKey = (chatId) => `poll:last_seen:${chatId}`;

export function toMessage(item) {
  return {
    messageId: item.message_id,
    chatId: item.chat_id,
    chatType: item.chat_type,
    msgType: item.msg_type,
    content: item.body?.content ?? '{}',
    openId: item.sender?.id,
    senderType: item.sender?.sender_type,
    createTime: Number(item.create_time) || 0,
  };
}

async function pollChat(chatId, onMessage) {
  const res = await getClient().im.message.list({
    params: {
      container_id_type: 'chat',
      container_id: chatId,
      page_size: 20,
      sort_type: 'ByCreateTimeDesc',
    },
  });

  if (res?.code && res.code !== 0) {
    log.warn(`轮询 ${chatId} 失败 code=${res.code} ${res.msg ?? ''}`);
    return;
  }

  const items = res?.data?.items ?? [];
  if (!items.length) return;

  let lastSeen = store.getJson(seenKey(chatId));
  if (lastSeen == null) {
    // First run: don't replay history, but do catch anything recent.
    lastSeen = Date.now() - LOOKBACK_MS;
  }

  const fresh = pickFreshMessages(items, lastSeen);
  if (!fresh.length) return; // nothing new → no agent run, no token spend

  for (const msg of fresh) {
    try {
      await onMessage(msg);
    } catch (err) {
      log.error('轮询消息处理异常:', err?.stack ?? err);
    }
  }

  const newest = Math.max(...fresh.map((m) => m.createTime));
  store.setJson(seenKey(chatId), Math.max(newest, lastSeen));
}

/** Messages from the user that are newer than `lastSeen`, oldest first. */
export function pickFreshMessages(items, lastSeen) {
  return items
    .map(toMessage)
    .filter((m) => m.senderType === 'user' && m.createTime > lastSeen)
    .sort((a, b) => a.createTime - b.createTime);
}

export function startPoller({
  onMessage,
  chats,
  isPrimaryHealthy = () => true,
  intervalMs = config.poll.intervalMs,
  slowFactor = config.poll.slowFactor,
}) {
  const targets = [...new Set(chats.filter(Boolean))];
  if (!config.poll.enabled) {
    log.info('轮询兜底已禁用（POLL_ENABLED=0）');
    return null;
  }
  if (!targets.length) {
    log.warn('轮询兜底未启用：没有已知会话 id');
    return null;
  }

  log.info(
    `轮询兜底已启用：${targets.length} 个会话，健康时每 ${(intervalMs * slowFactor) / 1000}s / 异常时每 ${intervalMs / 1000}s`,
  );

  let running = false;
  let tick = 0;

  const run = async () => {
    if (running) return; // never overlap
    running = true;
    try {
      for (const chatId of targets) await pollChat(chatId, onMessage);
    } catch (err) {
      log.warn('轮询异常:', err?.message ?? err);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    tick += 1;
    const healthy = isPrimaryHealthy();
    // Healthy: only every Nth tick. Unhealthy: every tick.
    if (healthy && tick % slowFactor !== 0) return;
    run();
  }, intervalMs);

  timer.unref?.();
  setTimeout(() => {
    tick += 1;
    run();
  }, 1500);
  return timer;
}
