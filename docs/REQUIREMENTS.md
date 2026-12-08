# 需求与回归基线

每条需求有唯一 `REQ-xxx` 编号，**至少对应一个测试**；测试名里带 `[REQ-xxx]` 前缀。
`npm test` 会跑用例，`npm run check:req` 会校验「需求 ↔ 测试」双向覆盖（缺一边就报错）。

新增功能或修 bug 时：先在这里加一行需求 → 再补一个带该编号的测试 → 最后写代码。

| 编号 | 需求 | 验收标准 |
|---|---|---|
| REQ-001 | MCP 响应必须能解析 SSE | 支持 `\r\n` 行尾、`data:` 前缀、单事件跨多行 data；多事件时取最后一个；空响应不抛错 |
| REQ-002 | MCP 客户端同时适配有状态与无状态服务 | 有状态服务：`initialize` 下发 `mcp-session-id`，后续请求必须回传；无状态服务：不带该头也能跑通；两者都能列出工具并取回 `tools/call` 的文本 |
| REQ-003 | 同一条飞书事件不得重复处理 | 相同 `event_id`/`message_id` 第二次进入 `markEvent` 返回 false；不同 id 各自独立 |
| REQ-004 | 会话历史按对话轮次存取且有序 | `history()` 返回最近 N 条且为时间正序；`clearHistory` 后为空 |
| REQ-005 | 轮询只处理游标之后的新消息 | 过滤掉 `createTime <= lastSeen` 的、以及非用户发送的消息；结果按时间升序 |
| REQ-006 | 会话定位支持 id 前缀与 cwd 片段 | 唯一匹配命中；多匹配返回候选并报歧义；无匹配报错；无会话时提示 |
| REQ-007 | 转录是多帧 zstd，必须能读到尾部 | 合成多帧文件后，`frames=N` 只解最后 N 帧；不因「只能读首帧」而丢失最新事件 |
| REQ-008 | 会话每轮完成要生成可读通知 | 通知包含工作目录、完成时间、工具调用数、最后的助手正文；非正常结束标 ⚠️ |
| REQ-009 | Jira 日报必须区分新增 / 状态变化 / 消失 | 三者分类正确，`current` 反映最新状态映射 |
| REQ-010 | 长回复按行切分且不丢字符 | 拼接结果等于原文；单行超长时硬切；空文本给出占位 |
| REQ-011 | 环境变量文件解析 | 忽略注释/空行，支持 `export` 前缀与引号包裹，不覆盖已存在的变量优先级语义由调用方保证 |
| REQ-012 | MCP 会话失效必须自愈 | 服务端返回 404 `Session not found` 时，客户端重新 `initialize` 并**重试原请求一次**；不得把失败直接抛给业务 |
| REQ-013 | 定时任务失败必须告警 | 日报生成失败要往会话推一条带失败原因的提示，不能静默；没有可投递会话时返回 `no-chat` 而不假装成功 |
| REQ-014 | 一条命令在 herdr 里新开 agent 跑独立任务 | 创建独立 tab/分屏 → 启动 dsh → 等到 herdr 识别出 agent 才投递任务；agent 名字符合 `[a-z][a-z0-9_-]{0,31}`，非法名要报错；任务文本压成单行（`pane run` 每个换行都是一次回车） |
| REQ-015 | `/new` 直接派活，不经过大模型 | 从聊天命令解析出任务 / `--cwd` / `--name` / `--split` 并直接调 `spawn_agent`；缺任务、缺参数、未知参数都要明确报错而不是瞎猜 |
| REQ-016 | 自改只允许白名单路径与规模上限 | 仅 `src/ tests/ docs/ scripts/`；禁止 `package.json`/README/env；拒绝绝对路径与 `../`；单次 ≤10 文件 / ≤400 行 / 每小时 ≤3 次；违规整体拒绝并说明原因 |
| REQ-017 | 自改必须跑 verify，重启失败要回滚 | verify 不通过就还原工作区并留补丁；重启后 25s 内没见到健康启动则 `git reset --hard` 回滚再重启 |
| REQ-018 | 重启后必须上报自改结果 | 只有 `applied`/`rolled_back` 进待上报队列，且上报后不重复；启动时写入 boot 记录并在就绪后标记健康 |
| REQ-019 | 步数预算用尽也必须给出结论 | 剩余 ≤2 步时把预算提醒塞进同一条 `tool_result` 消息（不新开一轮，避免破坏 user/assistant 交替）；耗尽后追加一次禁用工具的收尾调用，成功即返回真实结论并标 `recovered`，失败才退回占位文本并说明原因 |
| REQ-020 | 后台任务必须登记且可回看 | 任务落库（pane / cwd / 原任务 / 约定产物 / 状态）；完成判定优先看转录里**晚于派发时间**的 `turn/end`，其次看 herdr `completion_seq` 前进且已 idle；pane 消失判 `gone`、超时判 `timeout`；通知含任务号 / 名字 / 产物 / 正文，且只发一次 |
| REQ-021 | 任务监督器必须主动把结果推给用户 | 每轮只调一次 `herdr agent list` 覆盖全部任务；pane → pid → 会话只解析一次并持久化；进程重启后补发已结束但未通知的任务；产物文件不存在时仍然发正文；pane 丢了用转录兜底 |
| REQ-022 | 一次性定时任务只触发一次，重启不丢也不重发 | 绝对本地时间（分钟精度）落 sqlite；`pending → sending → fired` 用条件更新抢占，并发/多进程只发一次；重启时 `sending` 残留按已发送回收；宽限期内补发一次并标注原定时间，超出宽限标 `missed` 永不发送；CLI 支持 add/list/cancel/run，`--dry-run` 只打印本应发送的内容且不改状态；每日日报任务的定义与行为保持不变 |

## 测试与需求的映射

| 编号 | 测试文件 |
|---|---|
| REQ-001 / REQ-002 | `tests/mcp.test.js` |
| REQ-003 / REQ-004 | `tests/store.test.js` |
| REQ-005 | `tests/poller.test.js` |
| REQ-006 / REQ-007 | `tests/dsh.test.js` |
| REQ-008 | `tests/watcher.test.js` |
| REQ-009 | `tests/report.test.js` |
| REQ-010 | `tests/feishu.test.js` |
| REQ-011 | `tests/config.test.js` |
| REQ-012 | `tests/mcp.test.js` |
| REQ-013 | `tests/daily-job.test.js` |
| REQ-014 | `tests/spawn.test.js` |
| REQ-015 | `tests/spawn.test.js` |
| REQ-016 / REQ-017 | `tests/selfedit.test.js` |
| REQ-018 | `tests/store.test.js` |
| REQ-019 | `tests/agent-loop.test.js` |
| REQ-020 | `tests/tasks.test.js` |
| REQ-021 | `tests/taskwatch.test.js` |
| REQ-022 | `tests/once-tasks.test.js` |
