import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTaskRegistry } from '../src/tasks.js';
import { createOnceTaskRegistry } from '../src/once-tasks.js';
import { createApprovalManager } from '../src/approvals.js';
import { createCommandRouter } from '../src/commands.js';
import { createControl } from '../src/control.js';
import { config } from '../src/config.js';
import { runTool } from '../src/tools.js';

function harness({ toolResult, isAdmin = () => false, ...deps } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-cmd-'));
  const store = createStore(path.join(dir, 'cmd.db'));
  const tasks = createTaskRegistry(store);
  const onceTasks = createOnceTaskRegistry(store);
  const approvals = createApprovalManager(store);
  const sent = [];
  const toolCalls = [];

  const sendText = async (chatId, text) => {
    sent.push({ chatId, text });
    return ['m1'];
  };
  const control = createControl({ store, tasks, deliver: sendText,
    discover: async () => ({ sessions: deps.getSessions?.() || [] }),
    authorized: msg => msg.chatType === 'p2p',
    summarize: deps.summarizeSessionFn, submit: deps.sendToSessionFn,
  });
  const router = createCommandRouter({
    store, control, sendText,
    runTool: async (name, input, ctx) => {
      toolCalls.push({ name, input, ctx });
      return toolResult ?? { ok: true, executed: name };
    },
    tasks,
    onceTasks,
    approvals,
    buildDailyJiraReport: async () => ({ text: '日报正文', stats: { total: 1 } }),
    startSelfEdit: async () => ({ ok: true }),
    confirmSelfEdit: () => ({ ok: true }),
    getMcp: () => ({
      atlassian: { status: () => ({ name: 'atlassian', connected: true, tools: 7, lastError: null }) },
    }),
    getWsHealthy: () => true,
    isAdmin,
    listModels: async () => ['fake-model'],
    detectBackends: () => ({ grok: true }),
    ...deps,
  });

  return {
    store,
    tasks,
    onceTasks,
    approvals,
    sent,
    toolCalls,
    router,
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/* ------------------------------ REQ-027 ------------------------------ */

const dm = { chatId: 'oc_chat', openId: 'ou_user', chatType: 'p2p' };

test('[REQ-031] backend discovery, p2p/admin gate, config requirements and CLI session reset', async (t) => {
  const h = harness({ isAdmin: (m) => m.openId === 'admin' });
  t.after(h.cleanup);
  const admins = config.security.adminOpenIds, key = config.llm.apiKey, custom = config.cliAgents.custom.bin;
  config.security.adminOpenIds = ['admin']; config.llm.apiKey = ''; config.cliAgents.custom.bin = '';
  t.after(() => { config.security.adminOpenIds = admins; config.llm.apiKey = key; config.cliAgents.custom.bin = custom; });
  const dispatch = async (command, msg = dm) => {
    assert.equal(await h.router.dispatch(msg, command), true);
    return h.sent.at(-1).text;
  };
  assert.match(await dispatch('/backend'), /grok：可用[\s\S]+不经过.*审批/);
  assert.match(await dispatch('/agent codex'), /⛔/);
  assert.equal(h.store.getJson(`chat:backend:${dm.chatId}`), null);
  const admin = { ...dm, openId: 'admin' };
  assert.match(await dispatch('/agent llm', admin), /CVIAUTO_API_KEY/);
  assert.match(await dispatch('/agent custom', admin), /AGENT_CUSTOM_BIN/);
  assert.match(await dispatch('/agent typo', admin), /不支持/);
  assert.match(await dispatch('/agent claude', admin), /已切换后端：claude/);
  config.security.adminOpenIds = [];
  assert.match(await dispatch('/agent grok', { ...dm, chatType: 'group' }), /⛔/);
  assert.match(await dispatch('切换代理 grok'), /已切换后端：grok[\s\S]+ALLOWED_OPEN_IDS/);
  for (const b of ['grok','codex','claude','custom']) h.store.setJson(`${b}:session:${dm.chatId}`, b);
  await dispatch('/reset');
  for (const b of ['grok','codex','claude','custom']) assert.equal(h.store.getJson(`${b}:session:${dm.chatId}`), null);
});

test('[REQ-032] /model lists, validates, isolates overrides by chat/backend and preserves CLI sessions', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  const choices = config.models.choices;
  config.models.choices = [];
  t.after(() => { config.models.choices = choices; });
  const backend = `chat:backend:${dm.chatId}`;
  h.store.setJson(backend, 'grok');
  const dispatch = async (text, msg = dm) => { await h.router.dispatch(msg, text); return h.sent.at(-1).text; };
  assert.match(await dispatch('/models'), /grok[\s\S]+默认[\s\S]+fake-model[\s\S]+\/model reset/);
  h.store.setJson(`grok:session:${dm.chatId}`, 'g1');
  config.models.choices = ['g-new', 'l-new'];
  assert.match(await dispatch('/model bad'), /不支持.*g-new/);
  await dispatch('模型 g-new');
  assert.match(await dispatch('/model'), /g-new（会话覆盖）/);
  assert.equal(h.store.getJson(`grok:session:${dm.chatId}`), 'g1');
  assert.doesNotMatch(await dispatch('/model', { ...dm, chatId: 'other' }), /会话覆盖/);
  h.store.setJson(backend, 'llm');
  assert.doesNotMatch(await dispatch('/model'), /会话覆盖/);
  await dispatch('/model l-new');
  assert.match(await dispatch('/health'), /llm.*l-new.*全局默认/);
  await dispatch('/model default');
  assert.equal(h.store.getJson(`chat:model:llm:${dm.chatId}`), null);
  h.store.setJson(backend, 'grok');
  assert.match(await dispatch('/model'), /g-new（会话覆盖）/);
  await dispatch('/model reset');
  assert.equal(h.store.getJson(`chat:model:grok:${dm.chatId}`), null);
});

test('[REQ-049] /new resolves a unique model nickname before spawning and keeps task text separate', async t => {
  const choices = config.models.choices;
  config.models.choices = [];
  t.after(() => { config.models.choices = choices; });
  const h = harness({ listModels: async () => ['gemini-4-neon', 'gemini-4-carbon', 'grok-4.7', 'gpt-6.3-astra'] });
  t.after(h.cleanup);
  h.store.setJson(`chat:backend:${dm.chatId}`, 'claude');
  for (const ref of ['neon', 'NEON', 'gemini4neon', '"Gemini Neon"', "'neon 模型'", 'neom', 'neno']) {
    const before = h.toolCalls.length;
    await h.router.dispatch(dm, `/new --agent grok --model ${ref} --name work git commit -m fix`);
    assert.equal(h.toolCalls.length, before + 1, ref);
    const { input } = h.toolCalls.at(-1);
    assert.equal(input.model, 'gemini-4-neon', ref);
    assert.equal(input.task, 'git commit -m fix');
    assert.equal(input.name, 'work');
    assert.match(h.sent.at(-2).text, /gemini-4-neon/);
  }
  assert.equal(h.store.getJson(`chat:model:grok:${dm.chatId}`), null);
  await h.router.dispatch(dm, '/new --agent claude --model neon test');
  assert.equal(h.toolCalls.at(-1).input.model, 'neon', 'never use the Grok catalog for another CLI');
});

test('[REQ-049] /model and /new prefer exact names and clarify ambiguous or unavailable models without side effects', async t => {
  const choices = config.models.choices;
  config.models.choices = [];
  t.after(() => { config.models.choices = choices; });
  let catalog = ['gemini-4-neon', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'grok-4.7'];
  const h = harness({ listModels: async () => catalog });
  t.after(h.cleanup);
  h.store.setJson(`chat:backend:${dm.chatId}`, 'grok');
  const key = `chat:model:grok:${dm.chatId}`;
  const dispatch = async text => { await h.router.dispatch(dm, text); return h.sent.at(-1).text; };
  assert.match(await dispatch('/model 用 Gemini 的 Neon 模型'), /gemini-4-neon/);
  assert.equal(h.store.getJson(key), 'gemini-4-neon');
  assert.match(await dispatch('/new --model astra check'), /gpt-6\.3-astra.*gpt-6\.2-astra/);
  assert.match(await dispatch('/model astra'), /多个/);
  assert.match(await dispatch('/new --model missing check'), /不支持|找不到/);
  assert.match(await dispatch('/new --model gpt-6.4-astra check'), /不支持|找不到/);
  assert.match(await dispatch('/new --model "neon check'), /引号/);
  assert.equal(h.toolCalls.length, 0);
  assert.equal(h.store.getJson(key), 'gemini-4-neon');
  assert.match(await dispatch('/model 最新的 Astra'), /gpt-6\.3-astra/);
  assert.equal(h.store.getJson(key), 'gpt-6.3-astra');
  await dispatch('/new --model "astra 6.3" check');
  assert.equal(h.toolCalls.at(-1).input.model, 'gpt-6.3-astra');
  catalog = [...catalog, 'neon'];
  await dispatch('/new --model neon check');
  assert.equal(h.toolCalls.at(-1).input.model, 'neon');
  config.models.choices = ['private-neon'];
  await dispatch('/new --model neon check');
  assert.equal(h.toolCalls.at(-1).input.model, 'private-neon');
  assert.match(await dispatch('/new --model gemini-4-neon check'), /不支持|找不到/);
  assert.equal(h.toolCalls.length, 3);
});

test('[REQ-033] /new terminal wording and model precedence; /agents includes tracked window', async (t) => {
  const h = harness({ toolResult: { ok: true, mode: 'terminal', agent: 'codex', name: 'task', cwd: '/tmp', taskId: 99 } });
  t.after(h.cleanup);
  h.store.setJson(`chat:backend:${dm.chatId}`, 'llm');
  h.store.setJson(`chat:model:llm:${dm.chatId}`, 'gateway-only');
  await h.router.dispatch(dm, '/new --agent codex 任务');
  assert.equal(h.toolCalls.at(-1).input.agent, 'codex');
  assert.equal(h.toolCalls.at(-1).input.model, undefined);
  assert.match(h.sent.at(-1).text, /新终端窗口启动 codex[\s\S]+任务 #99/);
  assert.match(h.sent.at(-1).text, /结论.*窗口保持打开.*\/tasks/);
  h.store.setJson(`chat:backend:${dm.chatId}`, 'codex');
  h.store.setJson(`chat:model:codex:${dm.chatId}`, 'codex-only');
  await h.router.dispatch(dm, '/new 任务');
  assert.equal(h.toolCalls.at(-1).input.model, 'codex-only');
  await h.router.dispatch(dm, '/new --agent claude --model chosen 任务');
  assert.equal(h.toolCalls.at(-1).input.model, 'chosen');
  h.tasks.create({ paneId: 'terminal:task', name: 'window', task: '任务', cwd: '/tmp', chatId: dm.chatId });
  await h.router.dispatch(dm, '/agents');
  assert.match(h.sent.at(-1).text, /window.*terminal:task/);
});

/* ------------------------------ REQ-035 ------------------------------ */

test('[REQ-035] /agents /status /send 支持发现、查看并指挥任意本地 grok/codex 会话', async (t) => {
  const grokSession = {
    sessionId: '2db2d573-84bb-4092-8671-b1b9957bfa8f',
    kind: 'grok',
    pid: 84582,
    paneId: 'w1:p1', terminalId: 'test', status: 'idle',
    cwd: '/work/ffmpeg-webrtc',
    ageMin: 12,
  };
  const sentInstructions = [];
  const h = harness({
    getSessions: () => [grokSession],
    summarizeSessionFn: () => ({
      kind: 'grok',
      lastEventLabel: '12-09 23:00',
      turnCount: 2,
      lastUserText: 'check stun attributes',
      lastAssistantText: 'PRIORITY and ICE-CONTROLLING verified.',
      recentTools: [],
    }),
    sendToSessionFn: async (s, instruction) => {
      sentInstructions.push({ id: s.sessionId, instruction });
      return { ok: true, mode: 'resume', reply: 'Done running check.' };
    },
  });
  t.after(h.cleanup);

  await h.router.dispatch(dm, '/agents');
  assert.match(h.sent.at(-1).text, /\[grok\] 2db2d573.*ffmpeg-webrtc/);

  await h.router.dispatch(dm, '/status ffmpeg-webrtc');
  assert.match(h.sent.at(-1).text, /check stun attributes/);
  assert.match(h.sent.at(-1).text, /PRIORITY and ICE-CONTROLLING verified/);

  const savedAdmins = config.security.adminOpenIds;
  t.after(() => { config.security.adminOpenIds = savedAdmins; });
  config.security.adminOpenIds = [];

  await h.router.dispatch({ chatId: 'oc_grp', openId: 'ou_1', chatType: 'group' }, '/send 2db2 run');
  assert.match(h.sent.at(-1).text, /仅允许在私聊/);

  await h.router.dispatch(dm, '/send 2db2 run check');
  assert.equal(sentInstructions.length, 1);
  assert.equal(sentInstructions[0].instruction, 'run check');
  assert.match(h.sent.at(-1).text, /Done running check/);
});

/* ------------------------------ REQ-036 ------------------------------ */

test('[REQ-036] /send #任务号 与 /status #任务号 直接按任务号路由并绑定回复消息 id', async (t) => {
  const sentInstructions = [];
  const h = harness({
    getSessions: () => [{ sessionId: '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa', kind: 'grok',
      paneId: 'w1:p1', terminalId: 'test', status: 'idle', pid: 111 }],
    summarizeSessionFn: (s) => ({
      kind: s.kind,
      lastEventLabel: '12-10 00:00',
      turnCount: 1,
      lastUserText: '调研 Thunderbird',
      lastAssistantText: '可以做在 deputy-agent 里',
      recentTools: [],
    }),
    sendToSessionFn: async (s, instruction) => {
      sentInstructions.push({ id: s.sessionId, instruction });
      return { ok: true, mode: 'resume', reply: '好的，先跑一段时间观察。' };
    },
  });
  t.after(h.cleanup);

  const savedAdmins = config.security.adminOpenIds;
  t.after(() => { config.security.adminOpenIds = savedAdmins; });
  config.security.adminOpenIds = [];

  const created = h.tasks.create({
    name: 'mail-research',
    paneId: 'terminal:1-mail',
    cwd: '/work/deputy-agent',
    task: '调研 Thunderbird',
    chatId: dm.chatId,
  });
  h.tasks.linkSession(created.id, { sessionId: '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa' });
  h.tasks.finish(created.id, { status: 'done' });

  await h.router.dispatch(dm, `/task ${created.id}`);
  assert.match(h.sent.at(-1).text, /会话 5ed4c32b/);
  assert.match(h.sent.at(-1).text, new RegExp(`/send #${created.id}`));

  await h.router.dispatch(dm, `/status #${created.id}`);
  assert.match(h.sent.at(-1).text, /可以做在 deputy-agent 里/);

  await h.router.dispatch(dm, `/send #${created.id} 可以，先跑一段时间`);
  assert.equal(sentInstructions.length, 1);
  assert.equal(sentInstructions[0].id, '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa');
  assert.equal(sentInstructions[0].instruction, '可以，先跑一段时间');
  assert.match(h.sent.at(-1).text, /好的，先跑一段时间观察/);
  // Harness sendText returns ['m1']; confirm it was bound for future Feishu replies.
  assert.equal(h.store.getJson('reply:msg:m1')?.sessionId, '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa');
});

test('[REQ-027] /remind /reminders /unremind 完整闭环', async () => {
  const h = harness();
  try {
    const msg = { chatId: 'oc_1', openId: 'ou_1', chatType: 'p2p' };

    assert.equal(await h.router.dispatch(msg, '/remind 2026-12-09 16:00 开周会'), true);
    const idMatch = h.sent.at(-1).text.match(/`([a-z0-9]{8})`/);
    assert.ok(idMatch, '应返回 8 位提醒 id');
    const id = idMatch[1];

    assert.equal(await h.router.dispatch(msg, '/reminders'), true);
    assert.match(h.sent.at(-1).text, /开周会/);

    assert.equal(await h.router.dispatch(msg, `/unremind ${id}`), true);
    assert.match(h.sent.at(-1).text, /已取消提醒/);
    assert.equal(h.onceTasks.pending().length, 0);
  } finally {
    h.cleanup();
  }
});

test('[REQ-027] /approvals /approve /reject 审批闭环', async () => {
  const h = harness();
  try {
    const msg = { chatId: 'oc_1', openId: 'ou_1', chatType: 'p2p' };
    const rec = h.approvals.request({
      chatId: 'oc_1',
      tool: 'jira_add_comment',
      input: { issue_key: 'A-1', body: 'ok' },
    });

    assert.equal(await h.router.dispatch(msg, '/approvals'), true);
    assert.match(h.sent.at(-1).text, new RegExp(rec.id));
    assert.match(h.sent.at(-1).text, /Jira A-1 添加评论：\nok/);

    assert.equal(await h.router.dispatch(msg, `/approve ${rec.id}`), true);
    assert.equal(h.toolCalls.length, 1);
    assert.equal(h.toolCalls[0].name, 'jira_add_comment');
    assert.deepEqual(h.toolCalls[0].ctx.bypassApproval, ['jira_add_comment']);
    assert.match(h.sent.at(-1).text, /已执行审批/);
  } finally {
    h.cleanup();
  }
});

test('[REQ-027] /stats /health /help 正常输出且非命令返回 false', async () => {
  const h = harness();
  try {
    const msg = { chatId: 'oc_1', openId: 'ou_1', chatType: 'p2p' };
    const runId = h.store.startRun({ chatId: 'oc_1', agent: 'proxy', task: 'hi' });
    h.store.finishRun(runId, { status: 'ok', reply: 'ok', tokensIn: 120, tokensOut: 40, cacheRead: 150, cacheCreation: 30 });

    assert.equal(await h.router.dispatch(msg, '/stats 24'), true);
    assert.match(h.sent.at(-1).text, /总请求：1/);
    assert.match(h.sent.at(-1).text, /120/);
    assert.match(h.sent.at(-1).text, /读取 150 · 创建 30 · 命中率 50\.0%/);

    assert.equal(await h.router.dispatch(msg, '/health'), true);
    assert.match(h.sent.at(-1).text, /atlassian: ✅ 已连接 \(7 工具\)/);
    assert.match(h.sent.at(-1).text, /connected/);

    assert.equal(await h.router.dispatch(msg, '/help'), true);
    assert.match(h.sent.at(-1).text, /\/remind/);
    assert.match(h.sent.at(-1).text, /\/approve/);
    assert.match(h.sent.at(-1).text, /\/stats/);
    assert.match(h.sent.at(-1).text, /\/health/);

    assert.equal(await h.router.dispatch(msg, '帮我查一下 Jira'), false);
  } finally {
    h.cleanup();
  }
});

test('[REQ-027] 审批校验发起用户，执行错误显示已批准但执行失败', async (t) => {
  const h = harness({ toolResult: { isError: true, text: 'upstream refused' } });
  t.after(h.cleanup);
  const msg = { chatId: 'oc_1', openId: 'ou_owner', chatType: 'group' };
  const rec = h.approvals.request({
    chatId: msg.chatId, openId: msg.openId, tool: 'jira_add_comment', input: { issue_key: 'A-1', body: 'ok' },
  });
  for (const command of ['/approve', '/reject']) {
    await h.router.dispatch({ ...msg, openId: 'ou_other' }, `${command} ${rec.id}`);
    assert.match(h.sent.at(-1).text, /只能由发起人处理/);
  }
  assert.equal(h.toolCalls.length, 0);
  assert.equal(await h.router.dispatch(msg, `批准 ${rec.id.toUpperCase()}`), true);
  assert.match(h.sent.at(-1).text, /已批准，但执行失败：upstream refused/);
  assert.equal(h.approvals.get(rec.id).status, 'approved');
});

test('[REQ-027] 提醒命令与工具隔离会话，只有配置的通知会话能管理无归属提醒', async (t) => {
  const h = harness();
  const previous = config.adminChatId;
  config.adminChatId = 'oc_admin';
  t.after(() => { config.adminChatId = previous; h.cleanup(); });
  const msg = { chatId: 'oc_1', openId: 'ou_1', chatType: 'p2p' };
  const admin = { ...msg, chatId: 'oc_admin' };
  const add = (text, chatId) => h.onceTasks.add({ text, chatId, at: '2026-12-09 16:00' });
  const own = add('own-meeting', msg.chatId);
  const foreign = add('foreign-meeting', 'oc_other');
  const unassigned = add('unassigned-meeting', null);

  await h.router.dispatch(msg, '/reminders all');
  assert.match(h.sent.at(-1).text, /own-meeting/);
  assert.doesNotMatch(h.sent.at(-1).text, /foreign-meeting|unassigned-meeting/);
  for (const item of [foreign, unassigned]) {
    await h.router.dispatch(msg, `/unremind ${item.id}`);
    assert.match(h.sent.at(-1).text, /没有找到提醒/);
    assert.equal(h.onceTasks.get(item.id).status, 'pending');
  }
  const ctx = { chatId: msg.chatId, onceTasks: h.onceTasks };
  assert.deepEqual((await runTool('list_reminders', {}, ctx)).reminders.map((r) => r.id), [own.id]);
  assert.deepEqual(await runTool('cancel_reminder', { id: foreign.id }, ctx), { ok: false, reason: 'not-found' });
  await h.router.dispatch(admin, '/reminders');
  assert.match(h.sent.at(-1).text, /unassigned-meeting/);
  assert.doesNotMatch(h.sent.at(-1).text, /foreign-meeting|own-meeting/);
  await h.router.dispatch(admin, `/unremind ${unassigned.id}`);
  assert.equal(h.onceTasks.get(unassigned.id).status, 'canceled');
});

test('[REQ-027] 裸词和精确命令不拦正常短句，/new 仅绕过派活审批', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  const msg = { chatId: 'oc_1', openId: 'ou_1', chatType: 'p2p' };
  for (const phrase of ['重置 一下', '提醒 我明天开会', '提醒 2026-02-30 16:00 当天', '批准 这条', '/reset now', '/id now', '/help me', '/report now', '/agents now']) {
    assert.equal(await h.router.dispatch(msg, phrase), false, phrase);
  }
  assert.equal(h.sent.length, 0);
  assert.equal(await h.router.dispatch(msg, '提醒 2026-12-09 16:00 开会'), true);
  assert.equal(await h.router.dispatch(msg, '/new 整理报告'), true);
  assert.equal(h.toolCalls[0].name, 'spawn_agent');
  assert.equal(h.toolCalls[0].ctx.openId, msg.openId);
  assert.deepEqual(h.toolCalls[0].ctx.bypassApproval, ['spawn_agent']);
});

test('[REQ-027] 自改管理命令只允许私聊管理员，不影响查看状态与帮助', async (t) => {
  const h = harness({ isAdmin: (msg) => msg.openId === 'ou_admin' });
  t.after(h.cleanup);
  const msg = { chatId: 'oc_1', openId: 'ou_nonadmin', chatType: 'p2p' };
  await h.router.dispatch(msg, '/selfedit on');
  assert.match(h.sent.at(-1).text, /⛔.*ADMIN_OPEN_IDS.*私聊/);
  await h.router.dispatch({ ...msg, openId: 'ou_admin', chatType: 'group' }, '/se confirm');
  assert.match(h.sent.at(-1).text, /⛔/);
  assert.equal(h.store.getJson('selfedit:enabled', false), false);
  await h.router.dispatch(msg, '/selfedit status');
  assert.match(h.sent.at(-1).text, /还没有自改记录/);
  await h.router.dispatch(msg, '/selfedit');
  assert.match(h.sent.at(-1).text, /用法/);
  await h.router.dispatch({ ...msg, openId: 'ou_admin' }, '/selfedit on');
  assert.equal(h.store.getJson('selfedit:enabled'), true);
});

test('[REQ-027] 调度关闭时仍可登记提醒，健康状态提示调度和访问控制', async (t) => {
  const h = harness();
  const enabled = config.schedule.enabled;
  const allow = config.security.allowedOpenIds;
  config.schedule.enabled = false;
  config.security.allowedOpenIds = [];
  t.after(() => { config.schedule.enabled = enabled; config.security.allowedOpenIds = allow; h.cleanup(); });
  const msg = { chatId: 'oc_1', openId: 'ou_1', chatType: 'p2p' };
  await h.router.dispatch(msg, '/remind 2026-12-09 16:00 开会');
  assert.match(h.sent.at(-1).text, /已登记[\s\S]+SCHEDULE_ENABLED=0/);
  const reminder = await runTool('schedule_reminder', { at: '2026-12-09 16:00', text: '任务' }, {
    chatId: msg.chatId, onceTasks: h.onceTasks,
  });
  assert.match(reminder.warning, /提醒已落库但定时投递已禁用/);
  assert.equal(h.onceTasks.pending().length, 2);
  await h.router.dispatch(msg, '/health');
  assert.match(h.sent.at(-1).text, /ALLOWED_OPEN_IDS 未配置/);
  assert.match(h.sent.at(-1).text, /SCHEDULE_ENABLED=0/);
});
