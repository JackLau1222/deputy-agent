/**
 * Local self-test — exercises the agent stack without Feishu.
 *
 *   node src/selftest.js                 # default: Jira 未解决清单
 *   node src/selftest.js "你的问题"       # custom task
 *
 * Verifies: MCP connections -> agent loop -> tool calls -> final text.
 */
import { config } from './config.js';
import { log } from './log.js';
import { connectAll } from './mcp.js';
import { runAgent } from './agent-loop.js';
import { buildDailyJiraReport } from './daily-report.js';

const argv = process.argv.slice(2);
const wantReport = argv.includes('--report');
const task = argv.filter((a) => a !== '--report').join(' ').trim() || '查一下我当前未解决的 Jira 问题，给个简表，标出最该先处理的。';

async function main() {
  const started = Date.now();
  log.info(`自检开始，模型 ${config.llm.model}`);

  const mcp = await connectAll(config.mcp);

  if (wantReport) {
    log.info('生成 Jira 日报…');
    const { text, stats } = await buildDailyJiraReport({
      mcp,
      sendText: async (_id, t) => {
        log.info(`[sendText 模拟] ${t.slice(0, 120)}`);
        return ['mock'];
      },
      chatId: 'selftest',
    });
    console.log('\n================ 日报 ================');
    console.log(text);
    console.log('======================================');
    log.info(`日报生成完成 ${JSON.stringify(stats)}`);
    return;
  }

  log.info(`任务：${task}`);
  log.info('开始执行 agent…');
  const result = await runAgent({
    agentName: 'proxy',
    task,
    ctx: {
      chatId: 'selftest',
      openId: 'selftest',
      mcp,
      workspace: config.workspace,
      depth: 0,
      sendText: async (_id, text) => {
        log.info(`[sendText 模拟] ${text.slice(0, 200)}`);
        return ['mock'];
      },
    },
    history: [],
  });

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log('\n================ 最终回复 ================');
  console.log(result.text);
  console.log('==========================================');
  log.info(
    `自检完成：steps=${result.steps} tokens in/out=${result.usage?.tokensIn}/${result.usage?.tokensOut} 用时 ${elapsed}s`,
  );
}

main().catch((err) => {
  log.error('自检失败:', err?.stack ?? err);
  process.exit(1);
});
