import crypto from 'node:crypto';
import path from 'node:path';
import { config } from './config.js';
import { store as defaultStore } from './store.js';

/**
 * Code-enforced human-in-the-loop approval gate for mutating tools.
 *
 * Prompt instructions ("ask the user before writing") are defense-in-depth,
 * not a security boundary: a prompt injection inside a Jira comment or a
 * hallucinating model can still invoke a mutating tool directly.
 *
 * Intercepting mutating tools here guarantees that no write executes until the
 * user explicitly approves it with `/approve <id>`.
 */

export const APPROVAL_PENDING = 'pending';
export const APPROVAL_APPROVED = 'approved';
export const APPROVAL_REJECTED = 'rejected';

export function newApprovalId() {
  return crypto.randomBytes(4).readUInt32BE(0).toString(36).padStart(6, '0').slice(-6);
}

/** Produce a concise, human-readable summary of a pending write action. */
export function summarizeToolAction(tool, input = {}) {
  if (tool === 'jira_add_comment') {
    return `给 Jira ${input.issue_key ?? '?'} 添加评论：${String(input.body ?? '').slice(0, 120)}`;
  }
  if (tool === 'jira_transition_issue') {
    return `将 Jira ${input.issue_key ?? '?'} 流转到「${input.transition_id ?? '?'}」${input.comment ? `（附评论）` : ''}`;
  }
  if (tool === 'jira_update_issue') {
    return `更新 Jira ${input.issue_key ?? '?'} 字段：${String(input.fields ?? '').slice(0, 120)}`;
  }
  if (tool === 'agent_send') {
    return `向会话 ${input.session ?? '?'} 发送指令：${String(input.instruction ?? '').slice(0, 120)}`;
  }
  if (tool === 'write_file') {
    const bytes = Buffer.byteLength(String(input.content ?? ''), 'utf8');
    return `写入文件 ${input.path ?? '?'}（${bytes} 字节）`;
  }
  if (tool === 'send_message') {
    return `向飞书会话 ${input.chat_id ?? '（当前会话）'} 发送：${preview(input.text, 120)}`;
  }
  if (tool === 'spawn_agent') {
    return `启动 agent${input.agent ? ` [${input.agent}]` : ''}${input.model ? ` (${input.model})` : ''} ${input.name ?? '（自动命名）'}：${preview(input.task, 120)}`;
  }
  if (tool === 'bash') return `执行 shell 命令：${preview(input.command, 120)}`;
  return `执行 ${tool} ${JSON.stringify(input).slice(0, 140)}`;
}

function preview(value, limit = 800) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function describeToolAction(tool, input = {}) {
  switch (tool) {
    case 'write_file': {
      const file = path.resolve(config.workspace, String(input.path ?? '.'));
      const content = String(input.content ?? '');
      const bytes = Buffer.byteLength(content);
      const lines = content ? content.split(/\r?\n/) : [];
      const previous = input._baseline
        ? (input._baseline.exists ? `${input._baseline.bytes} 字节` : '不存在（新文件）')
        : '未知';
      return [
        `写入文件：${file}`,
        `现有大小：${previous} → 新内容：${bytes} 字节，${lines.length} 行`,
        '内容预览（最多 30 行）：',
        preview(lines.slice(0, 30).join('\n'), 1500) || '（空）',
        ...(lines.length > 30 ? ['（其余行省略）'] : []),
      ].join('\n');
    }
    case 'jira_add_comment':
      return `给 Jira ${input.issue_key ?? '?'} 添加评论：\n${preview(input.body)}`;
    case 'jira_transition_issue':
      return `将 Jira ${input.issue_key ?? '?'} 流转到「${input.transition_id ?? '?'}」${input.comment ? `\n评论：\n${preview(input.comment)}` : ''}`;
    case 'jira_update_issue':
      return `更新 Jira ${input.issue_key ?? '?'} 字段：\n${preview(input.fields)}`;
    case 'agent_send':
      return `发送指令给会话：${input._target?.label ? `${input._target.label} · ` : ''}${input.session ?? '?'}${input.submit === false ? '（不提交）' : ''}\n指令：\n${preview(input.instruction, 1500)}`;
    case 'send_message':
      return `发送飞书消息到：${input.chat_id ?? '（当前会话）'}\n正文：\n${preview(input.text, 1500)}`;
    case 'spawn_agent':
      return [
        `启动 agent：${input.name ?? '（自动命名）'}`,
        ...(input.agent ? [`代理：${input.agent}`] : []),
        ...(input.model ? [`模型：${input.model}`] : []),
        `目录：${input.cwd || config.workspace}${input.split ? '（分屏）' : ''}`,
        ...(input.artifact ? [`产物：${input.artifact}`] : []),
        `任务：\n${preview(input.task, 1500)}`,
      ].join('\n');
    case 'bash':
      return `执行 shell 命令\n目录：${input.cwd || config.workspace}\n命令：\n${preview(input.command, 1500)}`;
    default:
      return summarizeToolAction(tool, input);
  }
}

export function formatApprovalNotice(rec) {
  let input;
  try {
    input = rec.input ?? JSON.parse(rec.input_json ?? '{}');
  } catch {
    input = {};
  }
  return [
    `待确认操作 #${rec.id}`,
    describeToolAction(rec.tool, input ?? {}),
    `批准：/approve ${rec.id}\n拒绝：/reject ${rec.id}`,
  ].join('\n\n');
}

export function createApprovalManager(store = defaultStore, { ttlMs = () => config.agent.approvalTtlMs } = {}) {
  const resolveTtl = () => {
    const ttl = Number(typeof ttlMs === 'function' ? ttlMs() : ttlMs);
    return Number.isFinite(ttl) && ttl > 0 ? ttl : 15 * 60_000;
  };

  function resolve(id, { chatId, openId, now = Date.now() } = {}, status) {
    const key = String(id ?? '').trim().toLowerCase();
    const rec = store.getApproval(key);
    if (!rec) return { ok: false, reason: 'not-found' };
    if (!chatId || rec.chat_id !== chatId) return { ok: false, reason: 'wrong-chat' };
    if (rec.open_id && openId !== rec.open_id) return { ok: false, reason: 'wrong-user' };
    if (rec.status === 'expired') return { ok: false, reason: 'expired', record: rec };
    if (rec.status !== APPROVAL_PENDING) return { ok: false, reason: 'not-pending', record: rec };
    const resolvedAt = Number(now);
    if (resolvedAt >= Number(rec.expires_at)) {
      store.resolveApproval(key, 'expired', resolvedAt);
      return { ok: false, reason: 'expired', record: rec };
    }
    // Never approve corrupt stored input, since it is not what was reviewed.
    let input;
    if (status === APPROVAL_APPROVED) {
      try {
        input = JSON.parse(rec.input_json);
      } catch {
        return { ok: false, reason: 'invalid-input' };
      }
    }
    if (!store.resolveApproval(key, status, resolvedAt)) {
      return { ok: false, reason: 'raced', record: store.getApproval(key) };
    }
    return { ok: true, record: { ...rec, status, ...(status === APPROVAL_APPROVED ? { input } : {}) } };
  }

  return {
    request({ chatId, openId = null, tool, input = {}, now = Date.now() }) {
      const summary = summarizeToolAction(tool, input);
      const expiresAt = Number(now) + resolveTtl();
      for (let attempt = 0; attempt < 5; attempt++) {
        const id = newApprovalId();
        if (store.getApproval(id)) continue;
        try {
          return store.createApproval({
            id, chatId: String(chatId || 'unknown'), openId, tool, input, summary, createdAt: Number(now), expiresAt,
          });
        } catch (err) {
          if (!/UNIQUE/i.test(String(err?.message ?? ''))) throw err;
        }
      }
      throw new Error('生成审批编号连续冲突，请重试');
    },

    get(id) {
      return store.getApproval(String(id ?? '').trim().toLowerCase());
    },

    listPending(chatId, now = Date.now()) {
      return store.pendingApprovals(String(chatId || ''), Number(now));
    },

    approve(id, scope) {
      return resolve(id, scope, APPROVAL_APPROVED);
    },

    reject(id, scope) {
      return resolve(id, scope, APPROVAL_REJECTED);
    },

    expireStale(now = Date.now()) {
      return store.expireApprovals(now);
    },
  };
}

export const approvals = createApprovalManager(defaultStore);
