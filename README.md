# One Persona

面向飞书个人账号的本地消息代理、收件工作台与 Agent 自动化服务。

One Persona 直接运行在本机，读取你当前登录账号可见的私聊、群聊、话题群与未读状态，在不改动飞书已读进度的前提下，提供统一 CLI、本机 Web 收件看板、对话话题分析、自动回复分身、聊天内快捷指令工作流和签名 Webhook。

## 核心能力

- **低占用本地数据源**：macOS 上默认通过 `im-shadow` 读取飞书桌面端 SQLCipher 数据库的 WAL 增量镜像，不再常驻 Chromium（常驻内存约 56 MB，旧 Playwright 方案约 2 GB）；其他平台或需要完整网页能力时，可切回 Playwright 兼容模式。
- **高保真本机收件看板**：按「关注」「私聊」「提醒群」「免打扰」「全部」整理会话，支持富文本、卡片、话题群、引用回复、表情回应与合并转发；默认手动已读，浏览和切换会话不会消掉飞书红点。
- **对话话题分析与聚类图**：对监听会话按静默 30 分钟自动聚批，输出摘要、优先级、行动项、回复建议与结构化话题标签，支持按天/周生成可离线打开的人物-话题聚类关系图。
- **可控的自动回复分身**：按群聊 `@我` 和私聊分别配置规则（指定对象优先于通用规则），支持固定回复、每次 AI 回答或 AI 判断后再回；内置只读 Agent、冷却时间、每小时限流、前缀/后缀标识与试跑沙箱。
- **聊天内快捷指令与多步工作流**：在飞书里发送 `/ama` 等触发词，直接拉起本机 Agent（`agy`、`Codex`、`Claude Code`、`DSH`）或最多 32 步的混合编排（CLI 命令、条件守卫、分支选择、结果补充与 MR 评审动作），并支持同一会话内的原生多轮续接。
- **统一 CLI 与签名 Webhook**：所有核心读写和看板操作均提供 `one-persona` JSON CLI；事件中心对外推送带 HMAC-SHA256 签名的 Webhook，并按指数退避自动重试。

## 架构概览

One Persona 采用**双进程分离 + 双网关（上下文网关 + 互联网关）+ 全插件化**的五层架构，详见 [docs/architecture.md](docs/architecture.md)：

```mermaid
flowchart TD
    UI["L1 · 前端页面 (web/ 原生 ESM) / 手机 PWA / Headless CLI"] --> IG["L2 · 互联网关 (Interaction Gateway · :8765)<br/>REST /api/v1/* · SSE 事件流 · 鉴权 · 写操作确认门禁"]
    IG --> Agents["L3 · Agent 集群<br/>codex / claude / orca / agy / dsh / cli"]
    IG --> Scenarios["L3 · 上下文场景<br/>定时任务 / 上下文整理 / Webhook / 自动回复"]
    Scenarios --> Agents
    Agents <--> CG["L4 · 上下文网关 (Context Gateway · contextd Unix Socket)<br/>统一数据模型 · 跨源查询 · 事件总线 · 外发幂等账本"]
    Scenarios <--> CG
    CG <--> P1["L5 · im-shadow-lark 插件"]
    CG <--> P2["L5 · im-shadow-wechat 插件 (严格只读)"]
    CG <--> P3["L5 · lark-web 插件 (可选兜底)"]
    CG <--> Mem["L5 · memory-local 用户记忆插件"]
```

核心工程目录如下：

| 目录 / 模块 | 职责 |
| --- | --- |
| `src/one_persona/core/` | 零外部依赖的统一数据模型（`Conversation`/`Message`/`ContextEvent`/`MemoryItem`）与插件协议 |
| `src/one_persona/context_gateway/` | 进程 1（`one-persona contextd`）：插件注册表、跨源聚合、写门禁策略与 Unix Socket 服务 |
| `src/one_persona/plugins/` | 数据源与记忆插件：`im_shadow_lark`、`im_shadow_wechat`、`lark_web`（可选）、`memory_local` |
| `src/one_persona/orchestration/` | 编排层：左侧 `agents/`（Agent 集群与快捷指令）+ 右侧 `scenarios/`（定时任务/分析整理/Webhook/自动回复） |
| `src/one_persona/interaction_gateway/` | 进程 2（`one-persona server`）：`/api/v1/*` 互联网关、兼容 `/api/*` 路由、SSE 推送与静态前端托管 |
| `src/one_persona/storage/` & `cli/` | 本地 SQLite WAL 基础设施、外发幂等账本、统一 CLI（`bin/one-persona`）与远程部署 |
| `web/` | 零构建原生 ES Modules 前端（`index.html` + `styles/*.css` + `src/*.mjs` + `assets/`） |
| `tests/` | 单元测试、双网关契约测试（`test_context_gateway.py`）与 JS 桥接测试（`test_web_bridge.js`） |

## 快速开始

### 环境要求

- Python 3.10+
- **macOS 本地模式（默认）**：已登录的飞书桌面客户端，以及相邻检出的 `im-shadow` 仓库（也可通过环境变量 `IMSHADOW_ROOT` 指定路径）
- **网页兼容模式（可选）**：Playwright 与 Chromium（用于一次性浏览器登录导出 Cookie，或在非 macOS 环境下作为后备后端）

### 安装与链接 CLI

```sh
git clone https://github.com/houskii/one-persona.git
cd one-persona

python3 -m venv .venv
.venv/bin/pip install playwright
.venv/bin/playwright install chromium

# 将 one-persona 链接到 PATH（以 Apple Silicon Homebrew 目录为例）
ln -sf "$(pwd)/bin/one-persona" /opt/homebrew/bin/one-persona
```

### 登录、启动服务与打开看板

1. **一键提取本地密钥 / 一次性登录**：
   - 飞书 / 微信本地镜像一键授权（完成后自动清理临时影子目录与 Keychain 项）：
     ```sh
     one-persona auth lark
     one-persona auth wechat
     ```
   - 如需飞书受控发消息 / 回复，可执行一次网页登录导出 Cookie（企业专属域名通过 `--url` 或 `ONE_PERSONA_LARK_URL` 指定）：
     ```sh
     one-persona login --url "https://www.feishu.cn/next/messenger/"
     ```

2. **启动进程 1 — 底层上下文网关与数据源守护进程（`contextd`）**：

```sh
one-persona contextd
```

3. **启动进程 2 — 编排层与互联网关 / Web 看板（`server`）**：

```sh
one-persona server --port 8765
```

4. **查看所有已接入插件健康状态**：

```sh
one-persona plugins
```

打开 `http://127.0.0.1:8765/` 即可使用收件看板，并通过左上角通道切换器在「飞书」「微信」「全渠道融合」之间实时切换。

## 数据源与运行模式

### macOS 本地镜像模式（`--backend local`）

- **私有解密镜像与单写锁**：通过 `im-shadow` 的 `MessagePipeline` 在 `~/Library/Caches/one-persona/im-shadow/<账号摘要>/` 下维护临时解密镜像，目录权限仅当前用户可读。每个桌面账号独立加锁，正常退出自动清理，异常退出后下次启动先在锁内清理残留再重建。
- **低内存与去重事件流**：Hub 订阅一次本地推送，后台线程沿用检查点补查漏收历史，两条路径按会话和消息 ID 去重；置顶会话（上限 50 个）调整时直接更新订阅范围，无需重启监听进程。
- **手动已读保护**：默认启用 `--manual-read`，打开、滚动和切换会话均不改写飞书未读数。只有显式点击「标为已读」或调用 `one-persona mark-read` 时才通过网关提交已读请求；若改用 `--local-read`，阅读进度只记在本地，不回写飞书。
- **写操作回执核验**：发送、回复与表情回应经网关提交后，API 在本地镜像上等待最长 5 秒做最终态回查（校验请求 ID、账号、会话与引用目标）。匹配时返回 `read_back_verified`；超时返回 `unconfirmed` 且 `reason=receipt_timeout`，绝不自动重发。
- **当前边界**：受限会话仅展示已有预览和贴纸，不做原图下载与 OCR；数字 ID 自定义表情、应用卡片交互、通用附件下载和 `mark_unread` 暂未接入本地源，有需要时可显式切换 `--backend playwright`。

### Playwright 兼容模式（`--backend playwright`）

Playwright 模式由独立子进程托管一个专用 Chromium 配置目录（`~/.one-persona/browser/default`），经网页消息 SDK 读写完整历史、附件、合并转发与 `mark_unread`。由于网页 SDK 会把消息持续写入 IndexedDB，服务会自动监控渲染进程物理内存（`phys_footprint`）和 IndexedDB 体积：启动时库超 512 MB 或运行中渲染进程超 3 GB / 库超 2 GB 时，自动在请求空闲期清空 IndexedDB 并重载页面（两次清理间隔至少 30 分钟），随后由监听进程按检查点补拉增量。

## 收件看板与消息分析

看板采用「本机缓存先行 + SSE 后台刷新」：页面加载时先从本地 SQLite 读取首屏（缓存命中时首屏 P50 约 6 ms），再通过 `GET /api/events` 接收实时更新，断线重连用 `Last-Event-ID` 续接。看板打开期间，从未读变为已读的会话会暂时保留在上半区并标记「刚读」，离开前台 8 分钟后归位，避免读完一条消息后列表瞬间跳走。

消息分析默认覆盖已置顶（Pin）会话，启动看板时加 `--account` 可扩展至全账号：

- 同一会话在最后一条消息到达后**静默满 30 分钟**才进入分析，期间有新发言重新计时；只含本人发言的批次自动跳过。
- 分析结果包含摘要、分类、优先级、是否需要回复、原因、行动项、回复建议与结构化 `topics` 标签，保留最近 30 天记录。
- 「聚类关系图」按天或按周汇总人物与话题关联，也可通过命令行导出离线 HTML：

```sh
one-persona graph --chat "$CHAT_ID" --range week --date 2026-12-03 --output cluster.html
one-persona graph --chat "$CHAT_ID" --json
```

分析提供方配置位于 `~/.one-persona/dashboard/agent.json`，支持 Anthropic 兼容网关、`codex exec` 只读沙箱或自定义 `command` 提供方，改动后在下一次分析生效。

## 自动回复与快捷指令

### 自动回复

在看板的「自动回复」页可分别添加「群聊 `@我`」和「私聊」规则。新增规则与总开关默认关闭：

- **匹配优先级**：指定群/指定人优先于通用规则（所有或排除）；同一场景至多启用一条通用规则；每条来信至多触发一次。群聊只响应直接 `@本人` 的新消息，单独 `@所有人` 不触发；自动忽略本人消息、系统消息、机器人私聊、编辑与撤回事件。
- **回复方式**：支持固定文本、每次由 AI 回答、AI 判断是否回复；回复形态可选完整文本、简略文本或表情回应，并可为 AI 实际发出的文字自动附加标识后缀。
- **安全护栏**：自动回复强制使用只读 Agent，不能从来信触发任何本地 CLI 步骤；默认每人每会话冷却 60 秒、每小时上限 30 条；内置「模拟回复」入口，不发真实消息也不写入正式历史。

### 快捷指令与多步编排

快捷指令支持按聊天排队的原生多轮会话（`Codex` 使用 `app-server` 线程事件，`agy` 使用 `stream-json`），进程空闲 15 分钟自动释放，原生会话 ID 保存在账号的 `agent.sqlite3` 中，重启可按 ID 恢复，连续 72 小时无活动自动新建。在聊天中可用 `--continue` 或 `--continue=<会话ID>` 手动续接历史会话。

每条规则支持按顺序编排最多 32 个步骤：

| 步骤类型 | 用途 |
| --- | --- |
| `cli` | 执行固定程序名的本机命令，支持 `stdin` 传入 `{prev}`，试跑时只使用配置的模拟输出 |
| `agent` | 交由所选 Agent（`agy` / `Codex` / `Claude Code` / `DSH`）处理任务 |
| `guard` | 让 Agent 判断条件是否满足，不满足或不明确时立即终止流程 |
| `decide` | 从空格分隔的分支名中择一路由，后续步骤通过 `when` 匹配生效 |
| `note` | 在上一步输出后追加补充说明，失败时保留已有结果 |
| `text` | 直接通过模板变量组装输出文本，不调用模型 |
| `mr_status` / `mr_approve` | 可选 MR 评审状态查询与点赞核验（主机与 CLI 通过环境变量配置） |

步骤间可引用 `{query}`、`{quote}`、`{chat}`、`{number}`、`{mr_id}`、`{route}`、`{prev}`、`{step1}` 以及 `{step1.data.0.id}` 等 JSON 路径。包含本地 CLI 或评审写操作的规则强制仅允许本人触发，程序名固定且不经 Shell 解释管道或重定向，防止消息内容注入命令。

编排示例（根据意图决定转大写或静默跳过）：

```json
[
  {"type": "decide", "routes": "run skip", "prompt": "仅在用户明确要求大写转换时选 run，否则选 skip。"},
  {"type": "cli", "when": "run", "command": "printf '%s' {query}", "sample": "hello"},
  {"type": "cli", "when": "run", "command": "tr a-z A-Z", "stdin": "{prev}", "sample": "HELLO", "response": "brief"},
  {"type": "text", "when": "skip", "prompt": "无需处理", "response": "none"}
]
```

## 命令行参考

所有命令均输出 JSON（部分阅读命令支持 `--text` 切换为可读文本）。其中标注「看板」的命令依赖运行中的 `dashboard.py`。

### 服务与日常读写

```sh
one-persona login                                   # 一次性浏览器登录（支持 --headless 截二维码）
one-persona serve [--backend local|auto|playwright] # 启动本地 Socket 服务
one-persona status [--memory]                       # 查看服务、后端、内存、看板与分析状态
one-persona chats [--unread] [--all] [--limit 50]   # 查询会话列表与未读状态
one-persona messages --chat "$CHAT_ID" --limit 50   # 读取会话历史（支持 --thread / --unread / --all）
one-persona message --chat "$CHAT_ID" --id "$MSG"   # 按 ID 读取单条消息
one-persona forward --chat "$CHAT_ID" --message "$MSG" [--item 2.1]
one-persona send --chat "$CHAT_ID" --text '你好' [--dry-run]
one-persona reply --chat "$CHAT_ID" --to "$MSG" --text '收到' [--thread "$TID"] [--dry-run]
one-persona react --chat "$CHAT_ID" --message "$MSG" --type THUMBSUP [--remove] [--dry-run]
one-persona mark-read --chat "$CHAT_ID" [--message "$MSG"]
one-persona mark-unread --chat "$CHAT_ID"           # Playwright 模式支持
```

### 归档与增量监听

```sh
one-persona messages --chat "$CHAT_ID" --all --archive ~/.one-persona/history/"$CHAT_ID".sqlite3
one-persona archive-account --directory ~/.one-persona/account-history --jobs 4
one-persona archive-account --directory ~/.one-persona/account-history --refresh
one-persona watch --chat "$CHAT_ID" --callback http://127.0.0.1:8080/updates
one-persona watch --account --include-message --callback http://127.0.0.1:8080/updates
one-persona watch-status [--chat "$CHAT_ID"] [--unread]
```

### 看板、分析与 Webhook

```sh
one-persona inbox [--filter focus|p2p|groups|muted|all]  # 按看板分组列会话（看板）
one-persona recent "$CHAT_NAME_OR_ID" -n 20 --text       # 快速查看最近消息（看板）
one-persona ask --chat "$CHAT_NAME_OR_ID" "总结待办" --text # 向分析 Agent 提问（看板）
one-persona pin --chat "$CHAT_ID"                        # 置顶并开启后台监听（看板）
one-persona unpin --chat "$CHAT_ID"                      # 取消置顶（看板）
one-persona mute --chat "$CHAT_ID"                       # 仅在本地看板归入免打扰（看板）
one-persona analyze --chat "$CHAT_ID" [--since 3d]       # 立即触发分析或回补（看板）
one-persona analyses [--chat "$CHAT_ID"]                 # 查看历史分析记录（看板）
one-persona agent show|prompt|set|test                   # 管理分析配置与本地试跑
one-persona events [--follow] [--type 类型]               # 订阅看板事件流（看板）
one-persona webhooks list|events|add|remove|enable|disable|test|deliveries
one-persona contacts                                     # 查看联系人与入群申请
one-persona reset-storage --yes                          # 清空 Playwright 网页缓存并重开
```

## Webhook

使用 `one-persona webhooks add --url <地址> [--events 类型,类型]` 订阅看板事件，不传 `--events` 时接收全部类型：

| 事件 | 触发时机 |
| --- | --- |
| `message.received` | 监听会话收到他人新消息 |
| `message.mentioned` | 新消息 `@本人` 或 `@所有人` |
| `message.replied` | 新消息回复了本人发出的消息 |
| `message.updated` | 消息被编辑、撤回或删除 |
| `analysis.created` | 完成一次对话分析 |
| `contact.requested` | 收到新的联系人申请 |
| `chat.join_requested` | 有人申请加入本人管理的群 |
| `session.login_required` / `session.restored` | 登录态失效或恢复 |
| `watch.gap` | 推送中断或重试，期间可能存在漏收 |
| `webhook.test` | `one-persona webhooks test` 测试事件 |

请求体为 `{"id", "type", "created_at", "account", "data"}`，重试沿用相同 `id` 便于接收端幂等去重。请求头包含 `X-Persona-Event`、`X-Persona-Delivery` 和 `X-Persona-Signature: t=<秒>,v1=<hex>`，其中签名使用添加 webhook 时返回的 `secret` 对 `<秒>.<请求体>` 计算 HMAC-SHA256。返回 2xx 视为送达；网络异常、超时、408、409、425、429 和 5xx 按 10 秒、30 秒、2 分钟、10 分钟、30 分钟、1 小时、3 小时退避重试，不跟随重定向。

## 环境变量与本地数据

| 环境变量 | 说明 |
| --- | --- |
| `ONE_PERSONA_LARK_URL` | 飞书网页版入口地址（默认 `https://www.feishu.cn/next/messenger/`，企业专属域名可在此覆盖） |
| `ONE_PERSONA_LOCAL_SCOPE` | 本地镜像数据源的账号作用域标识（默认 `https://feishu.local/local`） |
| `PERSONA_BACKEND` | 服务后端选择：`local`、`auto` 或 `playwright` |
| `IMSHADOW_ROOT` | `im-shadow` 仓库目录（默认同级 `../im-shadow`） |
| `IMSHADOW_BIN` / `IMSHADOW_WEB_COOKIES` | `imshadow` 可执行文件与 Web Cookie 路径（默认 `~/.im-shadow/lark/web-cookies.json`） |
| `ONE_PERSONA_MR_BASE_URL` / `ONE_PERSONA_MR_CLI` / `ONE_PERSONA_MR_SUBCMD` | 可选 MR 评审动作的主机前缀、CLI 程序名与子命令前缀 |
| `ONE_PERSONA_DEFAULT_MODEL` | 默认消息分析模型标识（默认 `claude-sonnet-4-5`） |
| `PERSONA_WORKER_PYTHON` | Playwright worker 使用的 Python 解释器路径 |

本地状态默认存放在 `~/.one-persona/`，Socket、凭据文件与归档 SQLite 均使用 `0600` 权限，私有目录使用 `0700` 权限。

## 开发与测试

```sh
# Python 单元测试
.venv/bin/python -m unittest discover -p 'test_*.py'

# 网页桥接 JS 单元测试
node test_web_bridge.js
```
