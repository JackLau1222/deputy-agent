import { store } from './store.js';
import { runAgent } from './agent-loop.js';
import { log } from './log.js';

const SNAPSHOT_KEY = 'jira_snapshot';
const FIELDS = 'summary,status,priority,issuetype,project,updated,duedate,reporter';
const JQL = 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC';

const statusName = (issue) => issue?.status?.name ?? '(无状态)';
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * Compare today's issue list against the stored key→status snapshot.
 * Pure so the three-way classification can be tested without Jira.
 */
export function diffSnapshot(issues, prevKeys = {}) {
  const current = Object.fromEntries(issues.map((i) => [i.key, statusName(i)]));
  const added = issues.filter((i) => !(i.key in prevKeys));
  const changed = issues
    .filter((i) => i.key in prevKeys && prevKeys[i.key] !== statusName(i))
    .map((i) => ({ key: i.key, summary: i.summary, from: prevKeys[i.key], to: statusName(i) }));
  const resolved = Object.keys(prevKeys).filter((k) => !(k in current));
  return { current, added, changed, resolved };
}

function daysSince(dateText) {
  if (!dateText) return null;
  // Jira returns "2026-11-30 16:08:37 CST"; normalise to ISO before parsing.
  const iso = dateText.replace(' CST', '+08:00').replace(' ', 'T');
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.floor((Date.now() - t) / 86_400_000);
}

function isOverdue(issue) {
  if (!issue.duedate) return false;
  return issue.duedate < ymd();
}

async function fetchIssues(mcp) {
  const res = await mcp.atlassian.callTool('jira_search', { jql: JQL, limit: 50, fields: FIELDS });
  if (res.isError) throw new Error(`jira_search 失败: ${res.text.slice(0, 300)}`);
  try {
    return JSON.parse(res.text);
  } catch {
    throw new Error(`jira_search 返回非 JSON: ${res.text.slice(0, 200)}`);
  }
}

/** Deterministic fallback if the reporter agent is unavailable. */
function fallbackReport({ issues, added, changed, resolved }) {
  const lines = [`【Jira 日报 ${ymd()}】未解决 ${issues.length} 条，新增 ${added.length}，状态变化 ${changed.length}`];
  if (added.length) lines.push('', '🆕 新增：', ...added.map((i) => `· ${i.key} ${i.summary}`));
  if (changed.length) lines.push('', '🔄 变化：', ...changed.map((c) => `· ${c.key} ${c.from} → ${c.to}`));
  if (resolved.length) lines.push('', `✅ 已不在清单（可能已解决）：${resolved.join(', ')}`);
  return lines.join('\n');
}

/**
 * Daily proactive check: diff today's unresolved list against the stored
 * snapshot, then let the `reporter` agent turn the facts into a readable report.
 */
export async function buildDailyJiraReport({ mcp, sendText, chatId }) {
  const data = await fetchIssues(mcp);
  const issues = data.issues ?? [];

  const snapshot = store.getJson(SNAPSHOT_KEY, { keys: {} });
  const prevKeys = snapshot.keys ?? {};
  const { current, added, changed, resolved } = diffSnapshot(issues, prevKeys);

  const facts = issues.map((i) => {
    const age = daysSince(i.updated);
    return {
      key: i.key,
      summary: i.summary,
      status: statusName(i),
      priority: i.priority?.name ?? '',
      type: i.issuetype?.name ?? '',
      project: i.project?.name ?? '',
      updated: i.updated,
      staleDays: age,
      duedate: i.duedate ?? '',
      overdue: isOverdue(i),
      flag: !(i.key in prevKeys) ? 'NEW' : prevKeys[i.key] !== statusName(i) ? 'CHANGED' : '',
    };
  });

  const prompt = `请基于下面的真实数据，写一条给用户本人的 Jira 日报。

今天是 ${ymd()}。
未解决总数：${issues.length}；本次新增：${added.length}；状态变化：${changed.length}；从清单消失：${resolved.length}。

明细（flag=NEW 是今天新出现的，CHANGED 是状态变过的，staleDays 是距上次更新的天数，overdue 表示已过截止日）：
${JSON.stringify(facts, null, 1)}

已从清单消失的 key：${resolved.join(', ') || '（无）'}

要求：
- 如果新增为 0 且没有 overdue/stale 超过 7 天的项，第一句就明确说"今天没有需要立刻处理的事"，然后给一个极简概览即可。
- 有 NEW 或 overdue 时，把它们放在最前面并标出。
- 表格列：单号 | 标题 | 状态 | 优先级 | 停滞天数 | 截止。
- 最后给 2-3 条具体建议动作。`;

  let text;
  try {
    const out = await runAgent({
      agentName: 'reporter',
      task: prompt,
      ctx: { chatId, mcp, sendText },
      history: [],
    });
    text = out.text?.trim();
  } catch (err) {
    log.warn('reporter agent 失败，改用兜底报表:', err?.message ?? err);
  }

  if (!text) text = fallbackReport({ issues, added, changed, resolved });

  store.setJson(SNAPSHOT_KEY, { at: Date.now(), keys: current });
  return { text, stats: { total: issues.length, added: added.length, changed: changed.length, resolved: resolved.length } };
}
