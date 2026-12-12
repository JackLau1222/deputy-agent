# deputy-agent

通过飞书私聊管理本机交互式 agent。直接回复任务通知，意见会送到原来的 Herdr 窗口；独立任务才用 `/new`。普通聊天、Jira、日报和一次性提醒继续使用各自的后端。

```
飞书 WS / 轮询 → 去重、私聊授权 → 指令 / 引用 / 自然语言分发
                                  ├─ 原会话队列 → Herdr prompt / dsh socket
                                  ├─ 新任务 → Herdr tab 或 macOS Terminal
                                  └─ 主聊天 → 本地 CLI 或 proxy（jira、code、reporter）
周期计划 → 原会话队列       原生转录 → 进度、阻塞、结论 → 飞书可回复通知
```

## 运行前提

1. **飞书应用**（自建应用）：
   - 开启「机器人」能力
   - 权限：`im:message:send_as_bot`、`im:message.p2p_msg:readonly`（单聊读消息）
   - 事件与回调 → 订阅方式选 **「使用长连接接收事件」**
   - 订阅事件 **`im.message.receive_v1`**
   - 发布版本
2. **上游 MCP 服务**（仅相关集成需要，管理本机 CLI 无需启动）：
   - `lark-mcp` → `http://127.0.0.1:3001/mcp`
   - `mcp-atlassian` → `http://127.0.0.1:3002/mcp`
3. **对话后端**：`llm` 使用 Anthropic Messages 网关（`CVIAUTO_API_KEY` 可从 `~/.dsh/.credentials.yaml` 兜底读取）；本地 CLI 后端则需要相应的可执行文件和登录凭证，不需要网关密钥。

## 配置

```bash
cp .env.example ~/.config/deputy-agent/deputy-agent.env
chmod 600 ~/.config/deputy-agent/deputy-agent.env
$EDITOR ~/.config/deputy-agent/deputy-agent.env
```

`LARK_APP_ID` / `LARK_APP_SECRET` 会自动从 `~/.config/lark-mcp/lark-mcp.env` 兜底读取。

`AGENT_BACKEND` 可选 `llm`（默认）、`grok`、`claude`、`codex`、`custom`。各 CLI 后端直接使用本机权限，不经过 deputy 的工具审批闸门。首次部署先发 `/whoami`，将自己的 open_id 写入 `ADMIN_OPEN_IDS` 后重启。未设置时沿用 `ALLOWED_OPEN_IDS`；两者均未配置时仅本机预先绑定的私聊可管理（SQLite 的 `control:ownerChatId`），不会自动信任最近发消息的人。`ADMIN_CHAT_ID` 只设置通知目的地。自定义后端使用 `AGENT_CUSTOM_BIN` 和 `AGENT_CUSTOM_ARGS_JSON`（字符串数组，逐项替换 `{prompt}`、`{cwd}`、`{model}`、`{session}`，不经过 shell）。

在私聊中发 `/agent` 查看后端和可用性，`/agent codex` 切换；配置了管理员时仅管理员能切换。`/model` 查看模型，`/model <模型名>` 设置，`/model reset` 恢复默认。设置按会话和后端隔离，不会丢失 CLI 会话。`MODEL_CHOICES` 可设置模型白名单；未设置时，Grok 尝试列出本地模型。`/reset` 则清空对话及各 CLI 续接记录。

`/new --model neon 检查测试` 只为本次任务选模型；`/model neon` 则保存当前聊天的设置。Deputy 在启动前先查 `MODEL_CHOICES`，未配置时 Grok 使用本机 `grok models` 列表（缓存 5 分钟）。只从列表中选择，完整 ID 优先，支持简称、轻微拼写错误及带空格的名称，如 `--model "Gemini Neon"`、`--model "最新的 Astra"`。多个版本时默认提示候选；明确要求“最新”才会在同一系列内比较版本号。没有唯一匹配时不会启动或改变设置。`/schedule add` 和代理派活也使用相同规则。其他后端没有配置列表时仍按原名传递。

## 本地验证（不经过飞书）

```bash
node src/selftest.js                              # 默认跑一次 Jira 查询
node src/selftest.js "C2600051-2559 卡在哪"        # 自定义任务
node src/selftest.js --report                     # 生成一次日报（见下）
```

## 部署

macOS：使用实际运行服务的 Node（建议 v22.22.3）安装用户 LaunchAgent：

```bash
node scripts/service.mjs install
node scripts/service.mjs status
node scripts/service.mjs restart
node scripts/service.mjs stop       # 本次登录会话内卸载；start 可重新加载
node scripts/service.mjs uninstall  # 移除自动启动
```

登录图形桌面后启动（不是未登录时的系统守护进程）；异常退出后由 launchd 重新拉起。日志在 `~/Library/Logs/deputy-agent/{out,err}.log`。若仓库在 `~/Documents` 且报 `EPERM`，检查 macOS 隐私与安全性中的文件访问权限，或从非受保护的目录部署。升级/移动 Node 或仓库后需重新 install。launchd 不加载交互 shell 的环境，请把代理和 CLI 认证变量放在 `.env` 或 `deputy-agent.env` 中；安装只会复制不含 `@` 的代理变量到 plist。

Linux：

```bash
systemctl --user daemon-reload
systemctl --user enable --now deputy-agent
journalctl --user -u deputy-agent -f
```

## 两种收消息通道

| 通道 | 前提 | 延迟 | 备注 |
|---|---|---|---|
| 长连接（主） | 开放平台「事件与回调 → 订阅方式 → 使用长连接接收事件」+ 订阅 `im.message.receive_v1` + 发布版本 | ~1s | 能自动发现新会话 |
| 轮询（兜底） | 需另行授予历史消息读取权限 | ≤5s | 只能轮询已知 chat_id |

两者都往同一条 `handleIncoming` 里灌，按 `message_id` 去重，**同时开着不会重复回复**。
历史消息缺少会话类型时，轮询会使用长连接已核实的类型或 `im.chat.get` 返回的 `chat_mode`。无法确认时不派发，也不抢占消息去重键或推进游标。
长连接配好后轮询可以留着不动（几乎无成本），也可以 `POLL_ENABLED=0` 关掉。

## 从飞书管理本机 agent

```text
/agents
/name w1:p1 thunderbird
/watch thunderbird
/status thunderbird
/send thunderbird 再检查一下内存占用，补上回归测试
/history thunderbird
```

- `/agents` 同时发现手动打开的会话和 Deputy 创建的任务。名字、原生 ID 前缀、pane、PID、目录片段或 `#任务号` 均可定位。多个候选时请指定完整 ID。`/name` 仅设置 Deputy 别名，不重命名窗口。
- **直接回复**启动回执、进度、结果或状态，就会续接对应的会话。先查父消息，再查根消息。明确的斜杠命令优先。手动输入与飞书输入都出现在同一个 TUI；引用不明、已离线或身份变化时不会另开后台进程。
- 不引用时，可说「让 thunderbird 检查日志」或「#7 再跑测试」。中英文规则只在目标明确，或有且仅有一个近期通知会话（30 分钟内）且是明确追问时自动转发。歧义时询问；新任务用 `/new` 确认。普通聊天仍走主后端，`/chat 内容` 可明确指定主聊天。
- `/watch all` 订阅当前和后续可识别会话。`/watch` 列出订阅，`/unwatch <会话>` 单独排除，`/unwatch all` 取消主动订阅。新任务和发过指令的会话自动跟踪。已派发的任务仍会收尾。请仅在自己的私聊中订阅，结论可能包含项目内容。
- 正在工作时，后续指令按会话排队（最多 10 条，30 分钟过期）。投递前再核对原生 ID、终端和 PID。遇到权限确认或阻塞时会提示去原窗口处理，不会擅自确认。重新登录或关窗后，需在 Herdr 中手动恢复原会话，例如 `grok -r <完整会话ID>`。
- 未确认的投递不会自动重发。若转录缺失导致等待无法结束，先检查原窗口，使用 `/recover <会话>` 查看提示；`/recover <会话> --confirm` 仅在身份仍匹配、窗口空闲且首轮任务已结束时解除等待并取消未发送的排队指令。
- Grok 通过活跃进程表关联，dsh 使用原生 socket，Claude / Codex 使用固定 ID、Herdr 集成或唯一可写转录等证据。仅凭目录不能授权写入。无法确认身份、只有终端进程或不支持输入的窗口只读。其他 CLI 的转录支持取决于具体适配器。

### 周期巡检（独立于日报和提醒）

```text
/schedule add --name mail-check --every 30m --target thunderbird 检查最近变化，无变化只回复 NO_CHANGE
/schedule add --name ci-watch --every 1h --agent grok 检查项目构建结果，无变化只回复 NO_CHANGE
/schedule list
/pause mail-check
/resume mail-check
/schedule remove mail-check
```

指定 `--target` 时从下一个周期开始；否则立即创建一个 Herdr 会话并派发首轮。间隔为正整数加 m、h、d。计划固定在原会话，重启后恢复；错过多次只补一次，不与上一轮重叠。相同结果和明确的 `NO_CHANGE` 静默，失败、长时间未完成或离线时告警。暂停或删除不终止已经运行的工作。`SCHEDULE_ENABLED=0` 只禁用 Jira 日报和一次性提醒。全天运行需要机器保持唤醒、已登录，Herdr 和目标 CLI 可用。

Codex 首次接收指令后才可能创建转录。此时 `/schedule list` 会显示等待原任务确认会话，计划不会重复启动。若首轮结束仍无法核实原窗口，计划暂停，请核对 `/task <任务号>`。

## 启动独立 agent：herdr 或 macOS 终端

飞书 `/new --agent claude --model <模型> <任务>` 可覆盖启动代理和模型。不指定时沿用对话的 Grok/Claude/Codex，否则用 `SPAWN_AGENT`；不把网关模型传给 CLI。`SPAWN_MODE=auto` 优先 herdr，无 herdr 的 macOS 使用新终端窗口，也可明确设为 `terminal` 或 `herdr`。`SPAWN_TERMINAL_APP` 默认 `Terminal`。

终端模式会关联 Grok、Claude 或 Codex 会话。派发的这一轮结束后，飞书会收到助手的结论，不必先关闭窗口；你可以留在原窗口继续交互。如果提前关窗，监督器会报告退出情况，并尽量附上已写入转录的部分回复。用 `/agents` 或 `/tasks` 查看状态。

```bash
node scripts/spawn-agent.mjs "把 docs/design 补上 platform 层说明"
node scripts/spawn-agent.mjs "跑一遍构建" --cwd ~/Workspace/herdr --split
node scripts/spawn-agent.mjs "..." --name build-check --wait   # 等它跑完并打印尾部输出
```

Herdr 模式在新 tab 或分屏内启动交互 CLI，等原窗口就绪后再提交任务。Grok、Claude 固定会话 ID；dsh 走原生注入。`--cwd` 或 `AGENT_WORKSPACE` 指定工作目录。私聊的 `/new` 不等待整轮结束。

### 后台任务：派出去，跑完主动汇报

每 5 秒共享一次发现快照，跟踪首轮任务和后续订阅。使用 Grok 主轮次记录、dsh turn/end、Claude end_turn、Codex task_complete 确认结论，不能把窗口空闲当作已完成。进度限频，阻塞和离线单独上报。Herdr 暂时不可用不会直接判成关窗。首轮任务有跟踪时限，长期计划本身没有这个时限。通知和游标记录在 SQLite 中，失败后重试。

Grok 的 `usage:` 子任务计费记录不代表主会话结束。有 `turnId` 和原生 `session.sqlite` 时，只读查找对应已完成快照，校验消息哈希后仅提取最终助手正文。旧版本缺少原生记录时才使用 Markdown 导出。原生格式属于 Grok 内部实现；若升级后无法核对正文，等待写入最多 60 秒后发出警告，不把其他轮次的内容当作本轮回复。

飞书里：

- `/new <任务>` —— 新开 agent；herdr 和终端模式都会在任务轮次完成时推送结论
- `/tasks` —— 看所有后台任务
- `/task <id>` —— 看某个任务的原任务与结论

任务可以声明 `artifact`（约定的产物文件绝对路径），完成通知里会带上它。

**为什么不让 proxy 自己等**：它的步数预算只有 12 步，等一个长任务就是连着空转。
现在 proxy 只负责"派出去 + 回一句话"，长活全在独立进程里跑，跑完由监督器推消息。
如果它真的把步数用完了，还有两道保底：剩 2 步时会把预算提醒塞进工具结果，
耗尽后追加一次**禁用工具**的收尾调用，用手上已有的信息给出结论——不会再交白卷。

## 自改：让机器人改自己的源码

```
/selfedit 在 /agents 的输出里加上 pid
   → 改代码（code 子 agent）
   → 策略校验（路径白名单 / 文件数 / 行数 / 频率）
   → npm run verify
   → git commit（本地）
   → 回你「验证通过，要生效请回 /selfedit confirm」

/selfedit confirm   → 重启生效，几秒后自己汇报结果
/selfedit status    → 最近的自改记录
/selfedit on | off  → 开关
```

**默认不自动重启**——改完先给你看 diff 摘要，确认了才换版本。

### 安全边界

| 项 | 规则 |
|---|---|
| 可改路径 | `src/` `tests/` `docs/` `scripts/` |
| 禁改 | `package.json`、`package-lock.json`、`.env*`、`README.md`、systemd unit、`.git` |
| 单次规模 | ≤10 文件 / ≤400 行 / 每小时 ≤3 次 |
| 失败处理 | verify 不过 → 还原工作区 + 存补丁到 `state/selfedit/`，不动线上 |
| 重启失败 | 25s 内没看到健康启动 → `git reset --hard` 回滚再重启 |
| 崩溃循环 | 2 分钟内 3 次起不健康 → 自动关闭自改并告警 |

### 为什么重启要交给外部进程

机器人没法汇报自己的重启——它就是被重启的那个。所以 `confirm` 会拉起一个**脱离 bot 的 updater**（Linux 优先用 `systemd-run`，macOS 直接 detach）：它重启服务、轮询 sqlite 里的 `boots.healthy_at`（新进程自己写完健康标记），成功就标记 `applied`，超时就 `git reset --hard` 回滚。下一次启动时 bot 读结果并推消息。

## 一次性定时任务

每日 Jira 日报是「每天固定时刻」的重复任务；「到某个时刻只提醒一次」用 CLI 登记：

```bash
node scripts/once.mjs add --at "2026-12-09 16:00" --text "开周会" --dry-run   # 预演，不写盘
node scripts/once.mjs add --at "2026-12-09 16:00" --text "开周会"
node scripts/once.mjs list          # 只看待触发
node scripts/once.mjs list --all    # 含已发送 / 已错过 / 已取消
node scripts/once.mjs cancel <id>
node scripts/once.mjs run --dry-run # 打印「本应发送什么」，不调飞书
```

- 时间是**服务器本地时区**、精确到分钟；落 sqlite 的 `once_tasks` 表，重启不丢。
- daemon 的 20s tick 顺带检查到期任务；发完置 `fired`，**不会重复发送**（发送前先 `pending → sending` 条件抢占，重启时残留的 `sending` 按已发送回收）。
- 错过补发：默认宽限 30 分钟（`ONCE_CATCHUP_GRACE_MINUTES`）；宽限内补发一次并在正文末尾标注原定时间，超出宽限标 `missed`、永不发送。
- 投递默认 `ADMIN_CHAT_ID`（或最近会话），`--chat oc_xxx` 可指定。

## 对话指令

| 指令 | 作用 |
|---|---|
| `/agents` | 列出本机 agent 会话及后台任务 |
| `/agent`、`/model` | 查看或切换当前会话的后端和模型 |
| `/report` | 立刻生成一次 Jira 日报，不等定时 |
| `/reset` | 清空本会话上下文 |
| `/whoami` | 查看 open_id / chat_id |
| `/help` | 帮助 |

## 目录

```
src/
  index.js        入口：事件归一化、命令、串行队列、启动
  config.js       env 链加载（repo .env → ~/.config/deputy-agent → lark-mcp.env）
  llm.js          Anthropic Messages 客户端（重试/超时）
  mcp.js          极简 MCP streamable-HTTP 客户端（兼容有状态/无状态两种服务）
  tools.js        工具目录 + 执行器（bash/文件/委派/Jira 桥接）
  agents.js       agent 注册表（proxy / jira / code / reporter）
  agent-loop.js   agent 执行循环（tool_use 多轮 + 子 agent 委派）
  feishu.js       长连接接入、消息分片发送
  store.js        sqlite：事件去重 / 会话历史 / kv / 运行记录
  queue.js        按会话串行队列
  control.js      目标解析、指令队列、消息分发与授权
  intent.js       中英文自然语言分发规则
  live.js         Herdr 活跃身份核验、原窗口投递
  monitor.js      订阅、进度、轮次游标和通知
  recurring.js    持久周期巡检
  scheduler.js    每日定时触发
  once-tasks.js   一次性定时任务（本地时间解析 / 落库 / 抢占发送）
  daily-report.js Jira 快照 diff + 生成日报
  selftest.js     不开飞书的本地自检
```

## 开发约定

- **Commit message 用英文**（标题 + 正文），遵循 Conventional Commits：`feat:` / `fix:` / `refactor:` / `docs:` / `chore:`
- 改完验证后重启服务生效：Linux 用 `systemctl --user restart deputy-agent`，macOS 用 `node scripts/service.mjs restart`
- 密钥只写在 `~/.config/deputy-agent/deputy-agent.env`（600），不进仓库

## 需求与回归测试

- **需求台账**：`docs/REQUIREMENTS.md`。每条 `REQ-xxx` 有唯一编号和验收标准，且**必须**对应至少一个测试。
- **用例**：`tests/*.test.js`，用 Node 自带的 `node:test`，**零新增依赖**。外部 I/O 全部用假实现：MCP 用进程内 HTTP server，转录用临时文件合成多帧 zstd。
- **覆盖闸门**：`scripts/check-req-coverage.mjs` 校验「需求 ↔ 测试」双向完整，缺任一边直接退出码 1。

```bash
npm test            # 全部 Node 测试
npm run check:req   # 需求↔测试双向覆盖
npm run verify      # 两者都跑（提交前建议）
```

新增功能或修 bug 的顺序固定为：**先在 `docs/REQUIREMENTS.md` 加一行需求 → 再补一个 `test('[REQ-xxx] …')` → 最后改代码**。

## 设计要点

- **去重**：飞书事件可能重投，`event_id` 落 sqlite 唯一索引，重复直接丢弃。
- **串行**：主聊天按 chat 排队；交互操作按目标会话排队，不等其他 agent 完成。
- **委派**：子 agent 看不到主对话，`delegate` 的任务描述必须自包含（prompt 里已强制）。
- **写操作**：改 Jira / 改文件必须先向用户说明并等确认（prompt 约束）。
- **收到即贴表情**：不另发消息，直接在你那条消息上贴 `OnIt`（处理中），完成后换成 `DONE`；失败则只移除。表情是 best-effort，发送失败不影响回复。
- **日报 diff**：用 sqlite 里的 `jira_snapshot` 做 key 集合与状态差集，新增/变化/消失分开标，不靠模型自己回忆。

## 外部模块（Module Host）

默认读取 `~/.config/deputy-agent/modules.json`，可通过 `DEPUTY_MODULES_CONFIG` 指定路径。缺少文件时不加载任何模块。仅注册可信本地程序，它们以当前用户身份运行。

```json
{"modules":[{"id":"sample-mod","cwd":"/opt/sample-mod","command":["node","main.js"],"commands":["/sample"],"schedules":[{"job":"poll","every":"5m"},{"job":"summary","at":["08:00"]}],"output":{"mode":"dry-run","quietHours":"23:00-08:00","maxPerHour":6}}]}
```

宿主追加 `--deputy-v1`，标准输入为单个 JSON（`v:1`、毫秒时间 `now/deadlineMs`、`type` 为 schedule、command 或 reply，分别携带 job、command/args/rawText 或 text/replyContext）。数据目录和可选配置路径由 DEPUTY_DATA_DIR、DEPUTY_CONFIG_PATH 提供。标准输出只写一个 JSON，例如 `{"ok":true,"outputs":[{"kind":"alert","title":"通知","markdown":"内容","dedupeKey":"a"}]}`。交互响应可带同格式的 reply 和其中的 replyContext，直接发送并支持连续引用。

默认 dry-run 只记录，live 实际投递，muted 忽略新通知。静默期和超限通知延后汇总，urgent 可直接发送。授权私聊使用 `/mod list|reload`、`/mod status|pause|resume <id>`、`/mod run <id> <job>`、`/mod mode <id> dry-run|live|muted`。

显式开启 `ai.enabled` 后，通过 DEPUTY_RPC_SOCKET 指向的 Unix 套接字 POST /v1/ai/complete，使用 Bearer DEPUTY_RPC_TOKEN 和 JSON 请求体（prompt 必填）。授权仅本次运行有效。启用 Grok 前需确认本机版本的空工具列表确实禁用工具；Codex read-only 沙箱允许读取本地文件，不允许联网。
