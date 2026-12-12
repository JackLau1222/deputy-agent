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
| REQ-023 | LLM 重试、Prompt Caching 与工具循环正确性 | 非 429 的 4xx 立抛；429/5xx 遵循 `Retry-After` 重试；缓存断点在 system 与末个工具；保留工具轮原始 `thinking` / `redacted_thinking` 块，不作为用户可见文本；只执行 agent 白名单内的工具，连续只读工具并行、其他工具串行且结果按原顺序，单工具异常不打断整批；父 agent 汇总子 agent 的 token 和缓存用量且不继承审批豁免；预算耗尽使用 `tool_choice: none` 保留缓存前缀，不支持时回退一次 |
| REQ-024 | MCP 连接容错降级与按需懒连接 | `connectAll` 并行初始化，单个 MCP 不可达不阻塞启动；未连接客户端在首次 `callTool` 时重连；初始化时 `tools/list` 返回 404 不递归等待自身，普通调用遇到文本或 HTML 的会话过期 404 仍能重连一次 |
| REQ-025 | 写操作审批闸门与敏感文件防护 | 默认拦截 Jira 写操作、文件写入、`agent_send`、`spawn_agent`、跨会话发消息和非只读 shell；系统直接发审批详情；确认或拒绝须匹配会话、发起人和有效期，批准只绕过该工具；文件变更或原目标会话消失则阻止执行；文件与目录工具检查词法路径和真实路径，不区分大小写地拒绝敏感凭证 |
| REQ-026 | 飞书 Schema 2.0 卡片与进度生命周期 | Markdown 和进度卡片只用有效的 Schema 2.0 字段；进度发送、更新有序且限速，收尾等待在途更新；长正文或更新失败时先尽力把进度卡片标为完成，再发纯文本 |
| REQ-027 | 命令路由、审批与提醒隔离 | 短命令和裸词别名不误匹配普通话语；自改管理限授权私聊；`/new` 和 `/approve` 仅绕过对应工具，执行失败明确告知；提醒查看和取消限当前会话（配置的通知会话可管理无归属提醒）；停用调度时警告；`/stats` 显示缓存命中率，`/health` 提示访问与调度配置，`/help` 由注册表生成 |
| REQ-028 | SQLite 用量迁移、汇总与过期清理 | 既有数据库自动增加两项缓存计数列且保留旧记录；`runStats` 汇总请求、状态、token、缓存用量与平均耗时；`prune` 先终结过期的待审批单，再按阈值清理旧记录并保留近期记录 |
| REQ-029 | 自改失败保留补丁与隔离文件，命令超时清理进程组 | 回滚时补丁包含白名单内新文件和所有已跟踪改动，还原跟踪文件，清理白名单内未跟踪文件，将其余未跟踪文件保存在 `state/selfedit/<id>-untracked/`；shell 和 verify 命令超时终止整个进程组（必要时升级 SIGKILL），输出按字节保留尾部 |
| REQ-030 | 支持本地 `grok` CLI 作为对话后端（无需 `CVIAUTO_API_KEY`） | `AGENT_BACKEND=grok` 时 `assertConfig` 不要求 `CVIAUTO_API_KEY`；以 headless JSON 模式调用 `grok` 并按会话续接 `session_id`；解析回复正文、轮数与 token/cache 用量；进程超时或非零退出返回清晰错误 |
| REQ-031 | `/agent` 按会话切换后端 | 私聊授权切换 llm、grok、claude、codex、custom；CLI 用 argv 数组调用，独立续接会话、归一化输出并提示不经过 deputy 的工具审批 |
| REQ-032 | `/model` 按会话与后端选择或重置模型 | 支持模型列表、可选白名单、缺省回退；覆盖值传到 CLI 或网关及委派调用，不清空会话 |
| REQ-033 | `/new` 支持 herdr 和 macOS 终端窗口 | 启动命令安全引用参数，终端脚本记录会话信息、pid 与退出状态；监督器关联 Grok/Claude/Codex 会话（兼容旧窗口），按轮次结束记录保存并推送结论，窗口保留；提前关闭尽量附上部分转录，不误报完成，超时停止跟踪 |
| REQ-034 | macOS 登录自启和服务恢复 | launchd plist 转义 XML，RunAtLoad、KeepAlive、AbandonProcessGroup 生效；日志在 Library/Logs，仅复制不含凭证的代理；更新通过 launchctl 重启 |
| REQ-035 | 跨代理本机会话发现、状态查看、监听与远程下发指令 | 统一发现 `grok`（`~/.grok/active_sessions.json`）、`dsh` 与交互式 `claude`/`codex` 进程；支持 id 前缀 / 目录片段 / pid 解析；支持解析 grok Markdown、codex rollout 与 claude JSONL 转录；发现、查看和订阅不依赖 Herdr；飞书 `/send`、引用回复及写入工具必须核对原窗口（REQ-038），无法核对时只读 |
| REQ-036 | 飞书引用回复自动路由到原任务/会话，且支持 `#任务号` 直达 | 任务通知、监听通知、`/new`、`/task`、`/status`、`/send` 发出的飞书 `message_id` 绑定原会话；用户直接引用回复（`parent_id`/`root_id`）时自动在原会话续接并继续绑定新回复；`/send #任务号` 与 `/status #任务号` 无需手动查 session id |
| REQ-037 | 续接指令只针对原会话 | Grok / Claude 会话被占用时不自动分叉或重试；返回不同会话 ID 时报告异常，`/send` 和引用回复均不切换任务或消息绑定 |
| REQ-038 | Herdr 原窗口控制 | 以会话身份核对 pane、进程和 agent；只向原交互窗口提交，忙碌、阻塞、身份歧义或断线不得盲发；新建会话保留类型、模型、目录和可追踪身份 |
| REQ-039 | Herdr 多代理任务跟踪 | 支持 Grok、Claude、Codex、dsh 本轮结论，临时无法读取 Herdr 不判退出，保留原任务和通知绑定 |
| REQ-040 | 持久周期巡检 | 每个计划固定目标和会话，重启恢复，不重叠，错过周期合并，支持增删查、暂停恢复、异常告警和无变化静默 |
| REQ-041 | 自然语言分发 | 识别中英文指定目标、追问、进度查询和新建意图；歧义时澄清，不把普通聊天或追问误派新任务 |
| REQ-042 | 会话管理和飞书分发 | 持久会话名、订阅和轮次；引用优先、私聊授权、按会话串行，多入口共用投递逻辑，重启保留绑定，避免串话 |
| REQ-043 | 进度和结果通知 | 全量或单会话订阅，按聊天推送限频进度、阻塞、异常、离线和每轮结论；去重、失败重试、可回复 |
| REQ-044 | 异常恢复与隔离 | 未确认的投递不自动重放；可显式清理空闲会话的卡住状态并取消排队；旧轮次不能结束当前计划；某个窗口的通知异常不阻断其他计划 |
| REQ-045 | 轮询引用与 WebSocket 一致 | 历史消息缺少会话类型时，只从已核实的会话元数据补全；无法确认时不消耗去重键或游标 |
| REQ-046 | 排队期间二次核验 | 真正写入前发现目标转忙时保留队首与原始时限；未知投递结果不得自动重发 |
| REQ-047 | Codex 延迟注册 | 已启动但未拿到会话 ID 的周期任务按原任务号持久等待，不能重复启动或凭目录猜测，身份确认后才允许后续下发 |
| REQ-048 | Grok 原生轮次与正文精确关联 | 忽略 `usage:` 子任务计费行；按原生 turnId 定位已完成快照和最终助手正文，不依赖导出 Markdown 的第 N 个用户提示。支持系统触发、重复提问、跨轮补发；不得转发工具、推理或其他轮次内容；无法确认正文时不得报告空白成功 |
| REQ-049 | 按可用模型列表解析模型简称 | `/new --model`、`/model` 和 `spawn_agent` 使用目标后端的模型列表（优先 `MODEL_CHOICES`）；完整 ID 优先，支持简称、带引号的自然语言名称和轻微拼写错误。唯一匹配时显示并使用规范 ID；歧义或无匹配时提示候选，不启动、不改设置、不猜版本 |
| REQ-050 | 外部模块注册校验与子进程协议 | 绝对路径、指令防冲突、Node 路径解析、进程组超时与同步中止、模块串行、JSON 收发与截断限制 |
| REQ-051 | 受限模块 AI Unix 套接字网关 | 私有短路径、恒时鉴权、撤销及断连中止、次数与并发限制、截止时间、受限 CLI、隐藏临时会话、仅记录用量 |
| REQ-052 | 外部模块调度器与故障隔离 | 非阻塞防重入、间隔合并、定点六小时补跑、状态按变更持久化、退避与限频告警 |
| REQ-053 | 外部模块原子发件箱与输出策略 | 试运行不影响正式去重、动态目标、跨夜静默汇总、限流折叠与紧急放行、重试及按模块清理 |
| REQ-054 | 外部模块飞书指令与引用回复路由 | 私聊授权管理与动态帮助、异步派发、父消息优先于根消息与裸指令、连续绑定和清理 |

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
| REQ-023 | `tests/llm.test.js`, `tests/agent-loop.test.js` |
| REQ-024 | `tests/mcp.test.js` |
| REQ-025 | `tests/approvals.test.js` |
| REQ-026 | `tests/feishu.test.js` |
| REQ-027 | `tests/commands.test.js` |
| REQ-028 | `tests/store.test.js` |
| REQ-029 | `tests/selfedit.test.js`, `tests/proc.test.js` |
| REQ-030 | `tests/grok-cli.test.js` |
| REQ-031 | `tests/cli-agents.test.js`, `tests/commands.test.js` |
| REQ-032 | `tests/commands.test.js`, `tests/llm.test.js`, `tests/agent-loop.test.js` |
| REQ-033 | `tests/spawn.test.js`, `tests/taskwatch.test.js`, `tests/sessions.test.js`, `tests/commands.test.js` |
| REQ-034 | `tests/service.test.js` |
| REQ-035 | `tests/sessions.test.js`, `tests/watcher.test.js`, `tests/commands.test.js` |
| REQ-036 | `tests/reply-routing.test.js`, `tests/commands.test.js` |
| REQ-037 | `tests/sessions.test.js`, `tests/cli-agents.test.js` |
| REQ-038 | `tests/herdr-live.test.js` |
| REQ-039 | `tests/taskwatch.test.js`, `tests/tasks.test.js` |
| REQ-040 | `tests/recurring.test.js` |
| REQ-041 | `tests/intent.test.js` |
| REQ-042 | `tests/control.test.js` |
| REQ-043 | `tests/control.test.js`, `tests/sessions.test.js` |
| REQ-044 | `tests/control.test.js` |
| REQ-045 | `tests/poller.test.js` |
| REQ-046 | `tests/control.test.js` |
| REQ-047 | `tests/recurring.test.js`, `tests/taskwatch.test.js` |
| REQ-048 | `tests/grok-turns.test.js`, `tests/sessions.test.js`, `tests/control.test.js` |
| REQ-049 | `tests/commands.test.js`, `tests/spawn.test.js`, `tests/recurring.test.js` |
| REQ-050 | `tests/proc.test.js`, `tests/modules-host.test.js` |
| REQ-051 | `tests/modules-rpc.test.js` |
| REQ-052 | `tests/modules-host.test.js` |
| REQ-053 | `tests/modules-output.test.js` |
| REQ-054 | `tests/reply-routing.test.js`, `tests/modules-host.test.js` |
