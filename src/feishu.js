import fs from 'node:fs';
import os from 'node:os';
import * as Lark from '@larksuiteoapi/node-sdk';
import { config } from './config.js';
import { log } from './log.js';

let client;

export function getClient() {
  if (!client) {
    client = new Lark.Client({
      appId: config.feishu.appId,
      appSecret: config.feishu.appSecret,
      loggerLevel: Lark.LoggerLevel.info,
    });
  }
  return client;
}

/** Feishu caps a single text message well above this, but long walls of text
 *  render badly; split on line boundaries so nothing is cut mid-sentence. */
export function splitText(text, limit = 3200) {
  const s = String(text ?? '').trim();
  if (!s) return ['（空消息）'];
  if (s.length <= limit) return [s];

  const chunks = [];
  let buf = '';
  for (const line of s.split('\n')) {
    if (buf.length + line.length + 1 > limit && buf) {
      chunks.push(buf);
      buf = '';
    }
    // A single line longer than the limit still has to be hard-split.
    if (line.length > limit) {
      for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
      continue;
    }
    buf = buf ? `${buf}\n${line}` : line;
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export async function sendText(chatId, text) {
  if (!chatId) throw new Error('sendText: 缺少 chatId');
  const ids = [];
  for (const chunk of splitText(text)) {
    const res = await getClient().im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: chunk }),
      },
    });
    if (res?.code && res.code !== 0) {
      throw new Error(`飞书发送失败 code=${res.code}: ${res.msg ?? JSON.stringify(res).slice(0, 200)}`);
    }
    ids.push(res?.data?.message_id);
  }
  return ids;
}


/**
 * IPv4 of the interface carrying the default route.
 *
 * Switching between Ethernet and Wi-Fi replaces this address, which silently
 * orphans every established socket (our WebSocket included): the old socket is
 * bound to an IP that no longer exists, so it neither errors nor delivers.
 * Watching this value is the fastest reliable signal that a reconnect is due.
 */
function defaultRouteIp() {
  try {
    const lines = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols[1] !== '00000000') continue; // not the default route
      const addrs = os.networkInterfaces()[cols[0]] ?? [];
      const v4 = addrs.find((a) => a.family === 'IPv4' && !a.internal);
      if (v4) return v4.address;
    }
  } catch {
    /* non-Linux or unreadable: fall through */
  }
  return null;
}

/** True when the long connection is currently usable for delivery. */
export function isWsHealthy(wsClient) {
  try {
    return wsClient?.getConnectionStatus?.()?.state === 'connected';
  } catch {
    return false;
  }
}

/**
 * Open the long-connection (WebSocket) event stream.
 *
 * Requires 「事件与回调 → 订阅方式 → 使用长连接接收事件」 plus the event
 * `im.message.receive_v1` **and** the `im:message.p2p_msg:readonly` scope —
 * without that scope Feishu keeps the socket open but silently sends nothing.
 *
 * `pingTimeout` arms a server-liveness watchdog: if a ping goes unanswered the
 * socket is terminated so the SDK's normal reconnect runs. Without it a socket
 * left behind by a network change (DHCP/VPN) stays "connected" forever while
 * delivering nothing — the exact failure we hit on 2026-12-01.
 */
export function startEventStream(onEvent) {
  const wsClient = new Lark.WSClient({
    appId: config.feishu.appId,
    appSecret: config.feishu.appSecret,
    loggerLevel: Lark.LoggerLevel.info,
    autoReconnect: true,
    pingTimeout: 15,
    onReady: () => log.info('飞书长连接已建立，等待消息…'),
    onReconnecting: () => log.warn('飞书长连接断开，正在重连…'),
    onReconnected: () => log.info('飞书长连接已重连'),
    onError: (err) => log.error('飞书长连接错误:', err?.message ?? err),
  });

  const dispatcher = new Lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      try {
        await onEvent(data);
      } catch (err) {
        // Never let a handler throw into the WS state machine.
        log.error('处理飞书事件异常:', err?.stack ?? err);
      }
    },
  });

  // Raw-frame probe: proves whether Feishu pushes *anything* over the socket,
  // independent of which event types we registered. Enabled with WS_RAW_DEBUG=1.
  if (process.env.WS_RAW_DEBUG === '1') {
    const original = dispatcher.invokeWithHandle.bind(dispatcher);
    dispatcher.invokeWithHandle = async (data, handle) => {
      log.info('[ws-raw] 收到帧:', JSON.stringify(data).slice(0, 600));
      return original(data, handle);
    };
  }

  wsClient.start({ eventDispatcher: dispatcher });

  // Watchdog. Two independent failure modes:
  //   1. the interface IP changed (Ethernet <-> Wi-Fi) -> the socket is orphaned
  //      instantly, even though `state` still reads "connected"
  //   2. the client wedged in a reconnect loop
  let boundIp = defaultRouteIp();
  let unhealthyTicks = 0;
  let recycling = false;

  const recycle = async (reason) => {
    if (recycling) return;
    recycling = true;
    try {
      log.warn(`强制重建飞书长连接（${reason}）…`);
      try {
        wsClient.close({ force: true });
      } catch {
        /* ignore */
      }
      await wsClient.start({ eventDispatcher: dispatcher });
      boundIp = defaultRouteIp();
      log.info('飞书长连接已重建');
    } catch (err) {
      log.error('重建长连接失败:', err?.message ?? err);
    } finally {
      recycling = false;
    }
  };

  const watchdog = setInterval(async () => {
    // Fast path: local address changed under us.
    const currentIp = defaultRouteIp();
    if (currentIp && boundIp && currentIp !== boundIp) {
      log.warn(`本机 IP 变化：${boundIp} → ${currentIp}`);
      unhealthyTicks = 0;
      await recycle('网络地址变化');
      return;
    }

    let state = 'unknown';
    try {
      state = wsClient.getConnectionStatus?.()?.state ?? 'unknown';
    } catch {
      /* ignore */
    }

    if (state === 'connected') {
      if (unhealthyTicks) log.info('飞书长连接已恢复');
      unhealthyTicks = 0;
      return;
    }

    unhealthyTicks += 1;
    log.warn(`飞书长连接状态异常（state=${state}, 连续 ${unhealthyTicks} 次）`);
    // 15s * 4 = ~60s of sustained failure before recycling.
    if (unhealthyTicks < 4) return;
    unhealthyTicks = 0;
    await recycle(`状态持续异常 state=${state}`);
  }, 15_000);
  watchdog.unref?.();

  return wsClient;
}

/* ------------------------------------------------------------------ *
 * Reactions — an in-place "已收到 / 处理中" marker on the user's own
 * message. Deliberately silent and best-effort: a failed reaction must
 * never affect the reply path.
 * ------------------------------------------------------------------ */
const EMOJI_WORKING = 'OnIt'; // 处理中
const EMOJI_DONE = 'DONE'; // 已完成

export async function reactWorking(messageId) {
  if (!messageId) return null;
  try {
    const res = await getClient().im.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: EMOJI_WORKING } },
    });
    if (res?.code && res.code !== 0) {
      log.warn(`贴「处理中」表情失败 code=${res.code} ${res.msg ?? ''}`);
      return null;
    }
    return res?.data?.reaction_id ?? null;
  } catch (err) {
    log.warn('贴「处理中」表情异常:', err?.message ?? err);
    return null;
  }
}

/** Swap the working marker for a completion marker (or just clear it). */
export async function reactSettle(messageId, reactionId, ok = true) {
  if (!messageId) return;
  const c = getClient();
  if (reactionId) {
    try {
      await c.im.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } });
    } catch (err) {
      log.debug('移除「处理中」表情失败:', err?.message ?? err);
    }
  }
  if (!ok) return;
  try {
    await c.im.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: EMOJI_DONE } },
    });
  } catch (err) {
    log.debug('贴「完成」表情失败:', err?.message ?? err);
  }
}
