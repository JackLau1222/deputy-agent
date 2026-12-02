import { log } from './log.js';

/**
 * The scheduled Jira digest.
 *
 * Extracted from the entry point so the failure path can be tested without a
 * network: a scheduled job that dies silently is indistinguishable from one
 * that never ran — which is exactly how the 2026-12-02 08:00 digest was lost
 * (the MCP session had expired). Any failure now pushes an explicit warning.
 */
export function createDailyReportJob({ buildReport, sendText, resolveChatId }) {
  return async function runDailyReport() {
    const chatId = resolveChatId();
    if (!chatId) {
      log.warn('没有可投递的会话（先和机器人说一句话，或设置 ADMIN_CHAT_ID），跳过日报');
      return { ok: false, reason: 'no-chat' };
    }

    try {
      const { text, stats } = await buildReport({ chatId });
      await sendText(chatId, text);
      log.info('Jira 日报已发送', JSON.stringify(stats));
      return { ok: true, stats };
    } catch (err) {
      const message = err?.message ?? String(err);
      log.error('Jira 日报生成失败:', err?.stack ?? err);
      await sendText(
        chatId,
        `⚠️ 今天的 Jira 日报没生成出来\n原因：${message}\n\n想现在补一份就发 /report`,
      ).catch(() => {});
      return { ok: false, error: message };
    }
  };
}
