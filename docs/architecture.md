# one-persona 架构重构设计方案

> **设计目标**：保留现有 `one-persona` 轻量（单机 SQLite、零 Docker/Postgres、内存 <100 MB）和高信息密度看板的优势，同时严格按照目标架构图重构为**双网关（上下文网关 + 互联网关）+ 全插件化（数据源 / 记忆 / Agent / 场景）**的清晰工程体系，彻底消除 45,000 行代码平铺根目录、飞书语义硬编码贯穿全栈的结构性债务。

---

## 1. 现状诊断（基于代码盘点）

当前 `one-persona` 重构前共 **45,123 行代码**、43 个文件几乎全平铺在仓库根目录，存在 4 个根因级结构问题：

| 痛点 | 代码现状证据 | 架构后果 |
| --- | --- | --- |
| **目录无分层** | 源码、测试（11 个 `test_*.py`）、JS 桥接（4 个）、前端单文件（`prototypes/persona-dashboard.html` 13,625 行）混放根目录 | 新人无法区分页面、核心内核、数据源与测试，模块边界形同虚设 |
| **5 个巨型上帝文件** | `dashboard.py`（2,645 行）、`agent.py`（2,503 行）、`persona.py`（1,913 行）、`ama.py`（1,774 行）、`local_lark_source.py`（1,186 行） | HTTP 网关、认证、看板逻辑、分析引擎、Agent 执行高度耦合，改一处牵一串 |
| **IM 数据源硬编码** | `local_lark_source.py` 强绑飞书字段格式，`persona.py` / `hub.py` / `agent.py` / `dashboard.py` 直接消费飞书专用字段；`im-shadow` 靠运行时临时拼路径引入 | 无法零侵入接入微信（`im-shadow-wechat`）或其他软件；新机器部署极易缺依赖 |
| **编排层边界模糊** | `hub.py`（935 行）同时负责事件分发、分析队列调度、快捷指令路由、Webhook 投递；`ama.py` 把多种 Agent 执行器与业务命令揉在一起 | 无法独立插拔新 Agent（Codex / Claude / Orca / Agy / DSH / CLI）或新场景（定时任务 / 自动回复 / 上下文整理） |

---

## 2. 目标五层架构（严格对齐架构图）

```mermaid
flowchart TD
    subgraph L1["L1 · 接入与展现层 (Clients)"]
        WebUI["前端页面 (Web Workbench / PWA)"]
        MobileApp["手机 App (iOS / Android / PWA)"]
        Headless["Headless 服务 (CLI / Cron / Bot)"]
    end

    IG["L2 · 互联网关 (Interaction Gateway)<br/>HTTP/REST · SSE/WS 事件流 · 鉴权/配对 · 写操作确认门禁"]

    subgraph L3["L3 · 编排层 (Orchestration)"]
        subgraph Agents["Agent 集群 (Agent Pool)"]
            A1["orca"]
            A2["codex"]
            A3["claude"]
            A4["agy"]
            A5["dsh"]
            A6["cli"]
        end
        subgraph Scenarios["上下文场景 (Scenarios)"]
            S1["定时任务 (Scheduler)"]
            S2["上下文整理 (Curator / Analyst)"]
            S3["Webhook 引擎"]
            S4["自动回复 / 分身策略"]
        end
        Scenarios -->|"调用推理/执行"| Agents
    end

    CG["L4 · 上下文网关 (Context Gateway)<br/>统一数据模型 · 只读查询 · 实时事件总线 · 受控写与幂等账本 · 插件注册表"]

    subgraph L5["L5 · 数据源与记忆插件层 (Plugins)"]
        subgraph IMBox["IM 上下文"]
            P1["im-shadow-lark 插件"]
            P2["im-shadow-wechat 插件"]
            P3["lark-web 插件 (可选兜底)"]
            AppLark["实体软件: Lark"]
            AppWechat["实体软件: WeChat"]
            AppLark -.->|"只读 WAL / Web Cookie"| P1
            AppLark -.->|"Web Bridge"| P3
            AppWechat -.->|"只读 WAL"| P2
        end
        Mem["用户记忆插件<br/>(长期记忆 / 联系人画像 / 话题图谱)"]
        Other["其他软件插件<br/>(邮件 / 日历 / GitHub / 本地笔记)"]
    end

    WebUI --> IG
    MobileApp --> IG
    Headless --> IG

    IG --> Agents
    IG --> Scenarios

    Agents <--> CG
    Scenarios <--> CG

    CG <--> P1
    CG <--> P2
    CG <--> P3
    CG <--> Mem
    CG <--> Other
```

### 硬性架构红线（单向依赖律 & 双进程边界）
1. **双进程物理隔离（已确认）**：
   - **进程 1：`one-persona contextd`（L4 上下文网关 + L5 插件守护进程）**：专职常驻运行所有数据源与记忆插件（`im-shadow-lark`、`im-shadow-wechat`、`memory-local`、可选 `lark-web`），维护 WAL 镜像串行读锁、本地 SQLite 归档与外发幂等账本，通过 `~/.one-persona/context.sock` 向上暴露统一 Context Gateway RPC + 事件流。Web/编排层重启或升级完全不影响底层采集。
   - **进程 2：`one-persona server`（L3 编排层 + L2 互联网关 + L1 前端托管）**：通过 `context.sock` 消费上下文网关，承载左侧 Agent 集群、右侧上下文场景、对外 HTTP/SSE/WS 互联网关（默认 `:8765`）与静态前端产物托管，支持随时热重启与迭代。
2. **L5 数据源插件**只依赖 `core` 里的统一数据模型与协议接口，**严禁**导入任何编排层（`agents` / `scenarios`）或 `interaction_gateway` 代码。
3. **L3 编排层**（Agent 集群 + 上下文场景）只通过 **L4 上下文网关**读写 IM、记忆与其他软件，**绝不直接碰**飞书/微信私有字段、SQLite 文件或 `im-shadow` 内部实现。
4. **L1 所有前端/移动端/Headless** 只通过 **L2 互联网关**通信，彻底斩断前端直连底层 SQLite 和内部对象的耦合。
5. **轻量自托管底线**：核心存储继续保持**单机 SQLite（WAL 模式）**，不引入 Docker / Postgres / 消息队列中间件，双进程常驻总内存控制在 **120 MB 以内**，开机 LaunchAgent 秒级启动。

---

## 3. 核心协议设计：双网关契约

### 3.1 上下文网关协议（Context Gateway）

上下文网关是 `one-persona` 能否持续扩展数据源的决定性接口，由 **统一数据模型 + 4 组插件能力 + 写操作安全账本** 组成。

#### A. 统一实体模型（Canonical Model）
所有数据源在进入编排层前，必须由各自插件归一化为统一结构：

```python
@dataclass(frozen=True)
class SourceRef:
    plugin_id: str          # 例: "im-shadow-lark" | "im-shadow-wechat" | "memory-local"
    kind: str               # "im" | "memory" | "mail" | "calendar" | "repo"

@dataclass
class Conversation:
    urn: str                # 全局唯一: "urn:op:im-shadow-lark:chat:7129415562094166017"
    source: str             # plugin_id
    native_id: str          # 原平台 ID
    title: str
    kind: Literal["dm", "group", "channel", "bot", "thread"]
    updated_at_ms: int
    unread_count: int = 0
    muted: bool = False
    participants: list[str] = field(default_factory=list)
    meta: dict[str, Any] = field(default_factory=dict)  # 仅放展示辅助元数据，核心逻辑不依赖

@dataclass
class Message:
    urn: str                # "urn:op:im-shadow-lark:msg:7722099813877075228"
    conversation_urn: str
    source: str
    native_id: str
    sender_id: str
    sender_name: str
    is_mine: bool
    timestamp_ms: int
    text: str
    msg_type: Literal["text", "image", "file", "card", "audio", "system", "other"]
    reply_to_urn: str | None = None
    attachments: list[AttachmentRef] = field(default_factory=list)
    raw_ref: dict[str, Any] = field(default_factory=dict)

@dataclass
class ContextEvent:
    event_id: str
    source: str
    event_type: Literal["message.created", "message.updated", "conversation.updated", "memory.updated", "source.health"]
    timestamp_ms: int
    payload: dict[str, Any]
```

#### B. 插件能力接口（Capabilities）
一个插件按需声明自己支持的能力（`capabilities`），避免强迫只读插件实现写接口：

| 接口协议 | 方法签名 | 说明 |
| --- | --- | --- |
| **`ContextPlugin`（必选基类）** | `manifest() -> PluginManifest`<br>`health() -> HealthStatus`<br>`start(emit) / stop()` | 插件自描述、生命周期、健康检查与配置校验 |
| **`ReadCapability`（只读查询）** | `list_conversations(query, limit, cursor)`<br>`list_messages(conv_id, limit, before, after)`<br>`list_contacts(query, limit)`<br>`get_attachment(att_id) -> bytes \| Path` | 支撑看板浏览、话题整理、Agent 查上下文；**严格只读，绝不改动客户端已读状态** |
| **`EventStreamCapability`（实时推送）** | `watch(on_event: Callable[[ContextEvent], None])` | 内部通过 `im-shadow` WAL 镜像增量监听，有新消息毫秒级推入网关事件总线 |
| **`WriteCapability`（受控写操作）** | `list_actions() -> list[ActionSpec]`<br>`describe_action(name, args) -> ActionPreview`<br>`execute_action(name, args, idempotency_key) -> ActionResult` | 仅声明支持的插件暴露（如 `im-shadow-lark` 支持 `send_message` / `react`，`im-shadow-wechat` 不声明即严格只读） |
| **`MemoryCapability`（用户记忆）** | `remember(item: MemoryItem)`<br>`recall(query, filters, limit) -> list[MemoryHit]`<br>`upsert_profile(entity_id, facts)` | 将历史归档、联系人画像、AI 每日总结与话题图谱沉淀为独立可查询记忆层 |

#### C. 插件运行模式：轻量优先、按需进程隔离
- **默认模式（In-Process Python Plugin）**：插件以独立 Python 包/模块加载到 `one-persona` 进程内，零 IPC 序列化开销、零多进程运维负担（`im-shadow-lark`、`im-shadow-wechat`、`memory-local` 均走此模式，且内部对 WAL 镜像加 `RLock` 串行化，彻底杜绝并发 `DatabaseError`）。
- **扩展模式（Out-of-Process JSON-RPC over stdio）**：当第三方或非 Python 插件（如 Go / Node / 需独立环境隔离的插件）接入时，上下文网关提供标准 `StdioPluginProxy`，使用与 `ContextPlugin` 同构的 JSON-RPC 方法名（`manifest` / `health` / `read.conversations` / `read.messages` / `write.execute` / `event.emit`），上层无感知。

#### D. 外发写操作安全门禁（吸收 Persona 最精华的设计）
所有经过 `WriteCapability` 的动作默认走**三段式保护**：
1. **策略门禁（Policy Gate）**：每个 Action 绑定策略级别——`confirm`（默认，必须人工在 Web/手机端点击批准）、`allow_whitelist`（允许自动回复白名单会话/关键词，支撑“自动回复”场景）、`deny`（强制只读）。
2. **预览确认（Preview）**：生成人类可读的发送摘要（目标会话、内容、引用消息、发起方来源）推送到互联网关待审批队列。
3. **幂等账本（Idempotent Send Ledger）**：在 `~/.one-persona/state/send_ledger.db` 记录 `idempotency_key -> pending/sent/failed`，网络超时或重试绝不重复发消息。

---

### 3.2 互联网关协议（Interaction Gateway）

互联网关把当前 `dashboard.py` 里混杂的 2,600 行逻辑剥离为干净的协议层，同时服务 **Web 前端 / 手机 App / Headless CLI**：

| 路由分组 | 核心接口 | 职责 |
| --- | --- | --- |
| **系统与鉴权** | `GET /api/v1/health`<br>`POST /api/v1/auth/pair` / `login`<br>`GET /api/v1/plugins` / `POST /api/v1/plugins/{id}/toggle` | 本地 loopback 免密或 Token 鉴权；远程访问（Tailscale / HTTPS 反代）强制 Bearer Token / 一次性配对码 |
| **实时事件流** | `GET /api/v1/stream`（SSE）<br>`WS /api/v1/ws`（预留给手机端双向） | 统一推送新消息、分析卡片、Agent 流式输出、待审批写入请求、插件健康状态 |
| **上下文视图** | `GET /api/v1/conversations`（支持按 `source` 筛选飞书/微信/全部）<br>`GET /api/v1/conversations/{urn}/messages`<br>`GET /api/v1/memory/search` & `/graph` | 给前端看板和手机端提供跨平台统一信息流、话题聚类图谱与全文检索 |
| **编排：Agent 集群** | `GET /api/v1/agents/runtimes`<br>`POST /api/v1/agents/sessions`<br>`POST /api/v1/agents/sessions/{id}/turn` | 创建/继续会话、切换执行器（codex / claude / orca / agy / cli）、自动注入指定会话/记忆上下文 |
| **编排：上下文场景** | `GET/POST /api/v1/scenarios/schedules`（定时任务）<br>`GET/POST /api/v1/scenarios/curations`（每日/话题整理）<br>`GET/POST /api/v1/scenarios/webhooks`<br>`GET/POST /api/v1/scenarios/auto-reply` | 统一管理定时分析、AI 摘要、Webhook 触发与受控自动回复规则 |
| **写操作审批** | `GET /api/v1/approvals`<br>`POST /api/v1/approvals/{id}/approve \| reject` | 任何 Agent 或自动回复触发的外部写操作在此集中审批与审计 |

> **渐进兼容原则**：P0–P2 迁移期间保留 `/api/*` 旧端点作为兼容薄壳转发到 `/api/v1/*`，确保现有 Dashboard 前端一天都不断服。

---

### 3.3 编排层：Agent 集群 × 上下文场景解耦

#### 左侧：Agent 集群（`orchestration/agents/`）
统一抽象 `AgentRuntime` 接口：
```python
class AgentRuntime(Protocol):
    id: str                      # "codex" | "claude" | "orca" | "agy" | "dsh" | "cli" | "llm-api"
    capabilities: set[str]       # {"chat", "tools", "code", "streaming", "session_resume"}
    def run_turn(self, session: AgentSession, prompt: str, context: ContextBundle, on_delta) -> TurnResult: ...
```
- 把当前散落在 `ama.py`、`ama_sessions.py`、`agent.py` 中的 `codex exec`、`claude`、Anthropic/Magpie API 全部收口为可注册 Runtime；
- 新增 `orca` / `agy` / `dsh` / 任意 `cli` 只需写一个 80~150 行的 adapter 注册进 `AgentPool`；
- Agent 执行时通过标准工具集调用 **Context Gateway**（查飞书/微信历史、搜个人记忆、提交带审批的回复草稿）。

#### 右侧：上下文场景（`orchestration/scenarios/`）
四个场景全部变成**事件驱动或时间驱动的标准化编排器**，只消费 `ContextGateway` 和 `AgentPool`：
1. **定时任务（`scheduler.py`）**：轻量内置 Cron/Interval 调度器（持久化到 SQLite，支持早报、晚报、周期话题汇总、过期缓存清理），触发后调用指定整理管线或 Agent。
2. **上下文整理（`curator.py`）**：接管原 `agent.py` 的核心精华——防抖聚合、优先级/分类标注、未回复提醒、每日/按话题聚类摘要，结果写回 `memory-local` 插件供全站检索。
3. **Webhook 引擎（`webhooks.py`）**：监听 `ContextEvent` 与 `CurationResult`，按规则推送到外部服务（飞书机器人、Slack、自定义 HTTP、本地脚本）。
4. **自动回复 / 分身策略（`auto_reply.py`）**：接管原 `ama.py` 的快捷指令（如 `/ama`、`/agent`）与分身草稿/白名单自动回复，**所有外发动作统一过 Context Gateway 写门禁**，支持“仅生成草稿 → 人工审批 → 白名单自动发”三级开关。

---

## 4. 新工程目录结构与现有文件映射

### 4.1 目标目录树

```text
one-persona/
├── pyproject.toml                       # 规范 Python 包、可选依赖组 [im-shadow], [lark-web], [dev]
├── README.md
├── docs/
│   ├── architecture.md                  # 架构与协议文档
│   ├── plugin-dev.md                    # 如何编写自定义数据源 / Agent 插件
│   └── im-shadow-setup.md               # 新机器一键接入 im-shadow 指南
├── bin/
│   └── one-persona                      # CLI 入口（同时支持 pipx / editable 安装的 console_script）
├── src/
│   └── one_persona/
│       ├── __init__.py
│       ├── core/                        # 零外部依赖的领域模型与协议定义
│       │   ├── models.py                # Conversation, Message, ContextEvent, MemoryItem, ActionSpec
│       │   ├── protocols.py             # ContextPlugin, Read/Write/Event/Memory/AgentRuntime 协议
│       │   ├── config.py                # 统一配置加载（~/.one-persona/config.toml|json）
│       │   └── errors.py
│       ├── storage/                     # 本地 SQLite 基础设施（轻量、零外部 DB）
│       │   ├── sqlite.py                # 统一 WAL 连接池与迁移管理
│       │   ├── event_store.py           # 事件与归档索引
│       │   └── send_ledger.py           # 外发幂等账本与审批记录
│       ├── context_gateway/             # L4 · 上下文网关
│       │   ├── gateway.py               # 统一读写路由、跨源聚合、事件总线
│       │   ├── registry.py              # 插件发现、加载、生命周期与健康监控
│       │   ├── policy.py                # 外发写入确认门禁与白名单策略
│       │   └── stdio_proxy.py           # 外部进程插件 JSON-RPC 桥接（预留）
│       ├── plugins/                     # L5 · 内置与官方插件
│       │   ├── im_shadow_common/        # 共享 WAL 镜像串行锁、解密状态管理与一键授权调用
│       │   ├── im_shadow_lark/          # 飞书插件（WAL 只读 + Web Cookie 受控写）
│       │   ├── im_shadow_wechat/        # 微信插件（WAL 严格只读 + 多账号识别）
│       │   ├── lark_web/                # 可选兜底插件（Playwright 浏览器桥接，含 js/）
│       │   └── memory_local/            # 用户记忆插件（归档、联系人画像、话题图谱、OCR 缓存）
│       ├── orchestration/               # L3 · 编排层
│       │   ├── agents/                  # Agent 集群
│       │   │   ├── pool.py              # 会话池、上下文打包、统一工具注入
│       │   │   ├── toolset.py           # 面向 Agent 暴露的 Context Gateway 工具
│       │   │   ├── runtime_llm.py       # Anthropic / OpenAI / Magpie 直连
│       │   │   ├── runtime_cli.py       # codex / claude / orca / agy / dsh / 通用 CLI 适配器
│       │   │   └── workflows/           # 专项流程（如 MR 评审流等）
│       │   └── scenarios/               # 上下文场景
│       │       ├── hub.py               # 编排事件中枢（仅做轻量串联）
│       │       ├── scheduler.py         # 定时任务引擎
│       │       ├── curator.py           # 上下文整理 / 分析 / 摘要 / 回复提醒
│       │       ├── webhooks.py          # Webhook 规则与投递
│       │       └── auto_reply.py        # 快捷指令与受控自动回复/分身
│       ├── interaction_gateway/         # L2 · 互联网关
│       │   ├── server.py                # HTTP + SSE 服务启动与生命周期
│       │   ├── auth.py                  # Loopback / Token / 一次性配对鉴权
│       │   ├── routes_context.py        # /api/v1/conversations, messages, memory, graph
│       │   ├── routes_orchestration.py  # /api/v1/agents, scenarios, approvals
│       │   ├── routes_system.py         # /api/v1/health, plugins, settings, stream
│       │   └── compat_legacy.py         # 旧 /api/* 过渡适配层（确保现有 UI 零中断）
│       └── cli/                         # Headless CLI & 运维命令
│           ├── main.py                  # serve / status / doctor / plugin / auth / deploy
│           └── devbox_deploy.py         # 远程隧道/部署工具
├── web/                                 # L1 · 前端页面（彻底脱离 prototypes/）
│   ├── index.html                       # 过渡期保留现有完整交互，后续按模块拆分
│   ├── assets/
│   │   ├── cluster-graph.js
│   │   └── emoji_aliases.json
│   └── README.md
└── tests/                               # 全部测试迁离根目录，按层组织
    ├── unit/
    ├── contract/                        # 双网关契约测试（所有新插件必过）
    └── integration/
```

### 4.2 现有 43 个平铺文件迁移映射表

| 现有文件（根目录） | 目标归属 | 处理策略 |
| --- | --- | --- |
| `local_lark_source.py`, `local_content.py`, `local_media.py`, `local_receipts.py`, `local_events.py`, `message_cards.py`, `emoji.py`, `attachments.py` | `src/one_persona/plugins/im_shadow_lark/` + `im_shadow_common/` | 拆出共享 WAL 安全读锁，封装为标准 `im-shadow-lark` 插件；同步新增 `im-shadow-wechat` 插件 |
| `browser_worker.py`, `playwright_worker.py`, `web_bridge.js`, `attachment_bridge.js`, `browser_jobs.js` | `src/one_persona/plugins/lark_web/` | 收拢为可选插件，主流程默认不依赖 Playwright |
| `account_watch.py`, `history_archive.py`, `history_watch.py`, `graph.py`, `vision_ocr.py` | `src/one_persona/storage/` + `src/one_persona/plugins/memory_local/` | 底层 SQLite 抽入 `storage/`，归档/图谱/OCR 升级为标准 `memory-local` 插件 |
| `ama.py`, `ama_sessions.py`, `ama_tools.py`, `ama_flow.py`, `ama_mr.py`, `commands.py` | `src/one_persona/orchestration/agents/` + `scenarios/auto_reply.py` | 拆清“Agent 执行器/会话池”与“指令/自动回复场景” |
| `agent.py` | `src/one_persona/orchestration/scenarios/curator.py` + `agents/runtime_llm.py` | 拆分“LLM 调用器”和“消息整理/提醒业务” |
| `hub.py`, `webhooks.py` | `src/one_persona/orchestration/scenarios/hub.py`, `webhooks.py`, `scheduler.py` | `hub.py` 瘦身为纯事件串联器，补齐原生定时任务引擎 |
| `dashboard.py`, `persona.py`, `hub_client.py` | `src/one_persona/context_gateway/daemon.py` + `interaction_gateway/` + `cli/main.py` | 保持双进程清晰分离：`contextd`（原 `persona.py` 进化）专注 L4+L5 采集与上下文网关，`server`（原 `dashboard.py` 进化）专注 L3+L2 编排与互联网关 |
| `devbox_deploy.py` | `src/one_persona/cli/devbox_deploy.py` | 归入 CLI 运维子命令 |
| `prototypes/persona-dashboard.html`, `prototypes/cluster-graph.js`, `emoji_aliases.json` | `web/` | 迁入正式前端目录，消除“原型”命名歧义 |
| 11 个 `test_*.py` / `test_web_bridge.js` | `tests/` | 按单元/契约/集成归类，CI 与本地 `pytest` 一键跑全量 |

### 4.3 `im-shadow` 在全新机器上的标准接入方案

解决你之前提出的“全新机器上怎么引入和使用 `im-shadow`”问题：
1. **声明式依赖**：在 `one-persona/pyproject.toml` 里将 `im-shadow` 作为可选依赖组 `[project.optional-dependencies] im-shadow = ["im-shadow @ git+https://github.com/houskii/im-shadow.git"]`（本地开发时 `pip install -e ../im-shadow` 即可，不再硬编码路径或改 `sys.path`）。
2. **一条命令完成授权与清理**：`one-persona auth lark` / `one-persona auth wechat` 直接委托调用 `imshadow auth`（自动完成密钥提取并在结束后自动清理 `/tmp/LarkGTA.app`、影子目录与临时 Keychain 项）。
3. **无 `im-shadow` 也可运行**：全新机器不装 `im-shadow` 时，`one-persona` 照常启动，插件列表明确提示 `im-shadow-lark: not_installed` 并给出 1 条安装命令，用户也可以只启用 `lark-web` 或其他插件。

---

## 5. 分阶段渐进重构路线图（零中断、每阶段全测通过）

| 阶段 | 核心交付 | 验收标准（DoD） |
| --- | --- | --- |
| **P0 · 工程骨架与目录归位** | 建立 `pyproject.toml`、`src/one_persona/`、`web/`、`tests/`；把现有 43 个平铺文件规范迁入；消除根目录散乱状态；保留旧 CLI 与 LaunchAgent 入口 | 现有 342+ 测试全绿；`one-persona status` 与 `http://127.0.0.1:8765/` 行为 100% 兼容 |
| **P1 · 上下文网关 + IM 双插件** | 落地 `core` 模型与 `context_gateway`；将 `local_lark_source` 重构为 `im-shadow-lark` 插件；新增 `im-shadow-wechat` 插件（含 WAL 并发读锁修复）；`lark-web` 变为可选插件 | 通过 `tests/contract/` 契约测试；Dashboard 可同时看到飞书与微信会话流且 0 `DatabaseError` |
| **P2 · 互联网关 + 编排层左右解耦** | 合并 `persona.py` + `dashboard.py` 为统一的 `interaction_gateway`（`/api/v1/*` + SSE + 外发确认门禁 + 旧 `/api/*` 兼容层）；将 `ama.py` + `agent.py` + `hub.py` 拆为左侧 `AgentPool` 与右侧 `Scenarios`（补齐定时任务调度器） | 支持在配置中声明式注册 `codex`/`claude`/`orca`/`cli` 执行器；定时任务、分析整理、Webhook、自动回复完全解耦可独立开关 |
| **P3 · 用户记忆插件 + 远程/移动访问 + 前端模块化** | 把历史归档、联系人画像、话题图谱升级为 `memory-local` 插件；互联网关支持一次性配对码/Bearer Token，配合 Tailscale 让手机浏览器/PWA 随时访问；将 `web/index.html` 渐进拆分为模块化前端 | 手机端可远程登录查看飞书/微信上下文、审批待发回复、触发 Agent；新增一个外部软件插件（如 GitHub/日历）无需改动编排层和前端核心代码 |

---

## 5.5 前端改造专项方案（针对 13,625 行单文件）

原有 `prototypes/persona-dashboard.html` 的实际构成：
- **4,252 行 CSS**（完整亮/暗双主题、灵动岛、三栏聊天 + 右侧上下文岛、响应式样式）
- **1,497 行 HTML**（5 大工作区：`chat` / `analysis` / `autopilot` / `runtime` / `settings` + 顶栏通道切换 `channel-switcher` + 已有 `wechat-channel-panel` 占位）
- **7,862 行内联 Vanilla JS**（245 个全局函数，调用 23 个 `/api/*` 接口 + `cluster-graph.js`，零外部 npm 依赖）

**核心原则：继承现有顺手的视觉与交互资产，绝不推倒重画丑 UI，只治“单文件不可维护 + 缺插件化扩展视图”的病。**

提供两条工程路线供选：

| 维度 | 路线 A（推荐）：两步平滑迁 Vite + React + TypeScript | 路线 B：纯原生 ES Modules 拆文件（零构建） |
| --- | --- | --- |
| **P0–P1 阶段（立即可用）** | 先把单 HTML 拆成 `web/legacy/{styles,js}` 并把 `channel-switcher` 里的微信占位直接接活到 `im-shadow-wechat`（同时支持“全部/飞书/微信”流），零空窗期 | 把 13,625 行直接按职责拆成 `web/styles/*.css` + `web/src/*.mjs`（原生 `<script type="module">`），直接接活 `im-shadow-wechat` |
| **P2–P3 阶段（长期架构）** | 引入 Vite + React + TS，复用现有 CSS Design Tokens，按架构图建 6 个清晰模块：`context/`、`analysis/`、`agents/`、`scenarios/`、`approvals/`、`plugins/`；打包静态 `web/dist/` 由 `interaction_gateway` 直接托管（**运行时零 Node 进程**，顺带加 PWA 支持手机访问） | 继续无构建维护，新增 Agent 集群、审批队列、插件管理视图也以 `.mjs` 模块增量追加 |
| **优势** | 有 TS 类型契约（直接对齐 `/api/v1/*`）、组件状态隔离、适合后续持续加多 Agent/审批/插件动态表单与移动端 PWA | 仓库零 `node_modules`、零构建步骤、改一行刷新浏览器即生效 |
| **代价** | 开发期需要 Node/Vite 构建（生产运行仍纯静态文件，不需要 Node） | 8,000+ 行无类型 JS 在后续加复杂流式 Agent 与动态表单时容易状态打架 |

---

## 6. 已确认决策与唯一待定项

- **进程形态（已确认）**：保持双进程分离——底层 `one-persona contextd`（L4 上下文网关 + L5 插件采集守护进程）与上层 `one-persona server`（L3 编排层 + L2 互联网关 + L1 前端托管）独立运行、互不拖累。
- **微信接入节奏（已确认）**：P1 同步接入 `im-shadow-lark` 与 `im-shadow-wechat`，直接激活前端通道切换并支持统一流/按来源筛选。
- **待确认**：前端采用 **路线 A（P0–P1 先拆活旧版接微信，P2–P3 迁 Vite + React + TS 静态打包）** 还是 **路线 B（全程原生 ES Modules 零构建拆文件）**？确认后即启动 P0 实施。
