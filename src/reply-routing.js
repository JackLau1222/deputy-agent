import { detectSessionKind } from './sessions.js';

const keyFor = (messageId) => `reply:msg:${messageId}`;

export function bindChatReply(store, messageIds, chatId) {
  for (const id of messageIds || []) {
    if (id) store.setJson(keyFor(id), { main: true, chatId });
  }
}

/** Bind one or more sent Feishu message_ids to an agent session so replies route back to it. */
export function bindMessageSession(store, messageIds, target) {
  if (!store?.setJson || (!target?.sessionId && !target?.taskId)) return 0;
  const ids = (Array.isArray(messageIds) ? messageIds : [messageIds])
    .filter((id) => typeof id === 'string' && id.trim());
  if (!ids.length) return 0;

  const record = {
    sessionId: target.sessionId ? String(target.sessionId) : null,
    kind: target.kind || detectSessionKind(target.sessionId) || null,
    ...(target.chatId ? { chatId: target.chatId } : {}),
    cwd: target.cwd || '',
    ...(target.taskId != null ? { taskId: Number(target.taskId) } : {}),
    ...(target.name ? { name: String(target.name) } : {}),
    ts: Date.now(),
  };
  for (const id of ids) store.setJson(keyFor(id), record);
  return ids.length;
}

/** Look up whether an inbound Feishu message is replying to a bound task/agent session message. */
export function resolveReplyBinding(store, msg) {
  if (!store?.getJson || !msg) return null;
  for (const id of [msg.parentId, msg.rootId]) {
    if (!id) continue;
    const hit = store.getJson(keyFor(id));
    if (hit?.moduleId || hit?.sessionId || hit?.taskId || hit?.main) {
      if (hit.chatId && hit.chatId !== msg.chatId) return { error: '引用的消息不属于当前聊天。' };
      if (hit.moduleId) return { type: 'module', ...hit, replyContext: hit.replyContext ?? null };
      return { type: hit.main ? 'main' : 'session', ...hit };
    }
  }
  return null;
}

export function formatSessionBadge(target) {
  if (!target?.sessionId) return '';
  const shortId = String(target.sessionId).slice(0, 8);
  const parts = [];
  if (target.taskId != null) parts.push(`任务 #${target.taskId}`);
  parts.push(`${target.kind || 'agent'} ${shortId}`);
  return parts.join(' · ');
}

export function resolveReplySession(store, msg) {
  const hit = resolveReplyBinding(store, msg);
  return hit?.type === 'module' ? null : hit;
}

export function bindModuleReply(store, messageIds, { moduleId, chatId, replyContext, now = Date.now() }) {
  const ids = [messageIds].flat().filter(id => typeof id === 'string' && id.trim());
  for (const id of ids) store.setJson(keyFor(id), { moduleId, chatId, replyContext, ts: now });
  return ids.length;
}
