# deputy-agent

飞书私聊机器人 → 自研 agent 循环 → 多 agent 委派 → 主动定时推送。

```
飞书用户 ──私聊──> 飞书开放平台 ──长连接(WebSocket)──> src/index.js
                                                        │ 去重 / 白名单 / 按会话串行
                                                        ▼
                                              proxy agent（总控）
                                    ┌───────────────┼───────────────┐
                                 jira            code          reporter
                          (mcp-atlassian)   (bash/文件)    (整理成报告)
                                                        │
                                              回复 ──> 飞书；定时任务 ──> 主动推送
```

## 运行前提

1. **飞书应用**（自建应用）：
   - 开启「机器人」能力
   - 权限：`im:message:send_as_bot`、`im:message.p2p_msg:readonly`（单聊读消息）
   - 事件与回调 → 订阅方式选 **「使用长连接接收事件」**
   - 订阅事件 **`im.message.receive_v1`**
   - 发布版本
2. **上游 MCP 服务**（本机 systemd）：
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

`AGENT_BACKEND` 可选 `llm`（默认）、`grok`、`claude`、`codex`、`custom`。各 CLI 后端直接使用本机权限，不经过 deputy 的工具审批闸门。建议配置 `ALLOWED_OPEN_IDS` 和 `ADMIN_OPEN_IDS`。自定义后端使用 `AGENT_CUSTOM_BIN` 和 `AGENT_CUSTOM_ARGS_JSON`（字符串数组，逐项替换 `{prompt}`、`{cwd}`、`{model}`、`{session}`，不经过 shell）。

在私聊中发 `/agent` 查看后端和可用性，`/agent codex` 切换；配置了管理员时仅管理员能切换。`/model` 查看模型，`/model <模型名>` 设置，`/model reset` 恢复默认。设置按会话和后端隔离，不会丢失 CLI 会话。`MODEL_CHOICES` 可设置模型白名单；未设置时，Grok 尝试列出本地模型。`/reset` 则清空对话及各 CLI 续接记录。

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
| 轮询（兜底） | 只需 `im:message` 读权限（已有） | ≤5s | 只能轮询已知 chat_id |

两者都往同一条 `handleIncoming` 里灌，按 `message_id` 去重，**同时开着不会重复回复**。
长连接配好后轮询可以留着不动（几乎无成本），也可以 `POLL_ENABLED=0` 关掉。

## 远程查看 / 指挥本机 agent

人不在电脑旁时，可以直接在飞书里看本机正在跑的所有 agent 会话（`grok`、`dsh`、`claude`、`codex`），并查看进度、监听或下发后续指令。

| 能力 | 实现来源 |
|---|---|
| 会话发现 | `~/.grok/active_sessions.json`（Grok Build）、`~/.dsh-tui/inject/servers.json`（dsh）、交互式 `claude` / `codex` 进程 + `tasks` 后台任务 |
| 读进度 | `grok export <sessionId>`、dsh 多帧 zstd 转录、Claude / Codex JSONL 转录 |
| 下指令 | dsh 走 Unix socket 注入；`grok` / `claude` / `codex` 走 `-r` / `resume` 续接会话 |

用法：

- `/agents` —— 列出本机所有在跑的会话与后台任务（不走大模型，秒回）
- `/status <id或目录>` —— 查看指定会话最近一次用户指令、助手回复与工具活动
- `/watch <id或目录>` / `/unwatch <id或目录>` —— 监听任意本机会话，每轮完成后推送摘要
- `/send <id或目录> <指令>` —— 直接向指定会话下发后续指令

会话用 **id 前缀**（`2db2d573`）、**工作目录片段**（`deputy-agent`、`ffmpeg-webrtc`）或 **pid** 指代；片段匹配到多个会列出候选让你选。

## 启动独立 agent：herdr 或 macOS 终端

飞书 `/new --agent claude --model <模型> <任务>` 可覆盖启动代理和模型。不指定时沿用对话的 Grok/Claude/Codex，否则用 `SPAWN_AGENT`；不把网关模型传给 CLI。`SPAWN_MODE=auto` 优先 herdr，无 herdr 的 macOS 使用新终端窗口，也可明确设为 `terminal` 或 `herdr`。`SPAWN_TERMINAL_APP` 默认 `Terminal`。终端模式仅跟踪交互进程/窗口退出，不会在每轮回复后推送结论；`/agents` 和 `/tasks` 可查看运行状态。

```bash
node scripts/spawn-agent.mjs "把 docs/design 补上 platform 层说明"
node scripts/spawn-agent.mjs "跑一遍构建" --cwd ~/Workspace/herdr --split
node scripts/spawn-agent.mjs "..." --name build-check --wait   # 等它跑完并打印尾部输出
```

链路（实测 herdr 0.9.5 + dsh-tui）：

```
tab create / pane split → pane run <pane> "dsh dsh-tui" → 等 herdr 识别出 agent
→ agent rename → pane run <pane> "<task>"
```

**为什么不直接用 `herdr agent start/prompt`**：`agent start --kind` 的取值里没有 `dsh-tui`；而 `agent prompt` 对非 `agent start` 拉起的 agent 会报 `not an active named agent`。所以走 pane 层原语绕开 agent 生命周期授权。

起一个 agent 大约 20 秒（要等 dsh TUI 起来并被 herdr 识别），所以是"投递后立即返回"的异步模型。

**`--cwd` 必填**（或设 `AGENT_WORKSPACE`）。以前留空时 herdr 会拿"当前聚焦 pane"的目录，
于是 bot 派出去的 agent 会掉进一个不相干的 checkout 里——现在这种情况直接报错。

### 后台任务：派出去，跑完主动汇报

`spawn_agent` 成功后会写一条 `tasks` 记录，`src/taskwatch.js` 每 10 秒扫一遍：

```
pane 还活着？  ── 否 ──→ gone（用转录兜底，能读到就给正文）
   │
   ├─ 转录里有晚于派发时间的 turn/end？ ── 是 ──→ done，取这一轮最后的助手正文
   ├─ herdr completion_seq 前进且已 idle？ ─ 是 ──→ done
   └─ 都没等到，超过 2 小时 ─────────────→ timeout
```

pane → pid → dsh 会话的对应关系只解析一次并落库（`herdr pane process-info` 拿 pid，
`servers.json` 用它换 sessionId），所以 agent 退出后依然能按会话读到转录。

飞书里：

- `/new <任务>` —— 新开 agent；herdr 跟踪轮次完成，终端模式跟踪会话退出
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
| `/agents` | 列出本机正在运行的 dsh 会话及后台任务 |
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
npm test            # 93 个用例
npm run check:req   # 需求↔测试双向覆盖
npm run verify      # 两者都跑（提交前建议）
```

新增功能或修 bug 的顺序固定为：**先在 `docs/REQUIREMENTS.md` 加一行需求 → 再补一个 `test('[REQ-xxx] …')` → 最后改代码**。

## 设计要点

- **去重**：飞书事件可能重投，`event_id` 落 sqlite 唯一索引，重复直接丢弃。
- **串行**：同一 chat 严格按序处理，避免「确认」指令和上一个写操作抢跑。
- **委派**：子 agent 看不到主对话，`delegate` 的任务描述必须自包含（prompt 里已强制）。
- **写操作**：改 Jira / 改文件必须先向用户说明并等确认（prompt 约束）。
- **收到即贴表情**：不另发消息，直接在你那条消息上贴 `OnIt`（处理中），完成后换成 `DONE`；失败则只移除。表情是 best-effort，发送失败不影响回复。
- **日报 diff**：用 sqlite 里的 `jira_snapshot` 做 key 集合与状态差集，新增/变化/消失分开标，不靠模型自己回忆。
