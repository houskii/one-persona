# One Persona v2 架构协议与分阶段实施计划（审阅稿）

> **状态**：✅ **三大边界已冻结（2026-12-23）**
> - 分支策略：同仓库新建 `v2/ts-rust` 分支并行开发（本机现有 Python 版 `one-persona` 全程零中断，Phase 5 验收通过再切 `main`）
> - TS 技术栈：Node.js 22+ LTS + pnpm + 前端 Vite / React / TypeScript（静态打包由 L2 托管，运行时零 Node 前端渲染依赖）
> - Rust 边界：**L4 `op-contextd` 内核 + SQLCipher/WAL 底层引擎全部由纯 Rust 写成单一核心二进制**（L1–L3 全由 TypeScript 承担，双进程通过 Unix Domain Socket 上的 JSON-RPC 2.0 协议通信）

---

## 一、总体架构与数据流走向

### 1.1 五层架构与技术栈边界（TS 主框架 + Rust 核心）

```mermaid
flowchart TD
    subgraph L1["L1 · 接入与展现层 (TypeScript / Multi-Client)"]
        direction LR
        Web["Web 工作台 (apps/web · TS)<br/>三栏工作台 · 话题图谱 · 审批台 · 插件中心"]
        Mobile["手机端 (PWA / 未来原生 App)<br/>Bearer 配对鉴权 · 断点续帧"]
        Headless["Headless / CLI / Bot<br/>Scoped API Key"]
    end

    IG["L2 · 互联网关 · op-server (TypeScript · Fastify/Hono)<br/>统一 REST /api/v1/* · 多路实时流 /api/v1/stream (SSE/WS)<br/>三端鉴权 (Cookie / Bearer Pair / API Key) · 审批操作面"]

    subgraph L3["L3 · 编排层 · packages/orchestration (TypeScript)"]
        direction LR
        subgraph Agents["左侧 · Agent 集群 (AgentPool)"]
            A1["codex / claude / orca"]
            A2["agy / dsh / cli / llm-api"]
        end
        subgraph Scenarios["右侧 · 上下文场景 (Pipeline)"]
            S1["定时任务 (Scheduler)"]
            S2["上下文整理 (Curator / Graph)"]
            S3["Webhook 推送"]
            S4["自动回复 / 分身策略"]
        end
        Scenarios -->|"ContextBundle + Tools"| Agents
    end

    CG["L4 · 上下文网关 · op-contextd (纯 Rust 单二进制核心)<br/>Context Read Protocol v1 · 全局单调 seq SQLite/FTS5 事件库<br/>内置 Rust SQLCipher/WAL 只读引擎 · 四层权限隔离 · 幂等账本 · 外部插件宿主"]

    subgraph L5["L5 · 插件层 (JSON-RPC 2.0 over stdio / Unix Socket)"]
        direction LR
        subgraph LarkSrc["逻辑源: lark"]
            LR["ReadDriver (Rust)<br/>im-shadow-lark-read<br/>SQLCipher WAL 只读"]
            LW["WriteDriver (TS/HTTP)<br/>lark-cookie-write<br/>独立写通道"]
        end
        subgraph WxSrc["逻辑源: wechat"]
            WR["ReadDriver (Rust)<br/>im-shadow-wechat-read<br/>SQLCipher WAL 只读"]
            WW["WriteDriver (Rust/Swift · 预留)<br/>wechat-gui-write<br/>纯 GUI 模拟 · 未实现/默认禁用"]
        end
        Mem["MemoryPlugin<br/>memory-local (SQLite/FTS5)"]
        Other["其他软件插件<br/>邮件 / 日历 / GitHub / 笔记"]
    end

    Web --> IG
    Mobile --> IG
    Headless --> IG
    IG --> Agents
    IG --> Scenarios
    Agents <-->|"Unix Socket / RPC"| CG
    Scenarios <-->|"Unix Socket / RPC"| CG
    CG <-->|"只读流 & 查询"| LR
    CG <-->|"受控写动作"| LW
    CG <-->|"只读流 & 查询"| WR
    CG -.->|"预留受控 GUI 写"| WW
    CG <--> Mem
    CG <--> Other

    style L4 fill:#fff3e0,stroke:#e65100,stroke-width:2px
    style CG fill:#ffe0b2,stroke:#e65100,stroke-width:2px
    style IG fill:#e3f2fd,stroke:#1565c0,stroke-width:2px
    style LR fill:#e8f5e9,stroke:#2e7d32
    style WR fill:#e8f5e9,stroke:#2e7d32
    style LW fill:#fce4ec,stroke:#c2185b
    style WW fill:#f3e5f5,stroke:#6a1b9a,stroke-dasharray: 5 5
```

### 1.2 两条核心数据流走向

#### 数据流 A：上行读取与实时事件流（单向只读、零写副作用）
1. **采集**：实体软件（Lark / WeChat）写入本地加密库与 `-wal`；Rust `ReadDriver` 以纯二进制只读读取加密页，在独立内存/缓存镜像中增量解密（**永不以 SQLite 打开原库、永不改写客户端已读状态**）。
2. **归一化与定序**：`ReadDriver` 按 **Context Read Protocol v1** 输出标准核心字段 + `ext.<platform>` 扩展槽，经插件通道推送给 `op-contextd`。
3. **落盘与广播**：`op-contextd` 为每条事件分配全局单调递增序列号 `seq`，写入本地 `events.sqlite3`（供断线按 `after_seq` 补帧与 FTS5 索引），同时同步更新 `memory-local` 归档。
4. **编排消费**：`op-server` 内的 L3 场景层订阅 `seq` 流——按规则触发防抖聚合分析（Curator）、定时汇报（Scheduler）、签名 Webhook 投递或分身回复草稿（Auto-Reply），需要深度推理时打包 `ContextBundle` 调用左侧 Agent 集群。
5. **多端渲染**：L2 互联网关通过单条多路复用 `/api/v1/stream`（SSE / WS）推送到 Web 工作台、手机端与 Headless 客户端。

#### 数据流 B：下行写入控制流与回执闭环（强门禁、幂等、可审计）
```mermaid
sequenceDiagram
    participant Caller as L1 前端 / L3 自动回复或Agent
    participant IG as L2 互联网关 (op-server)
    participant CG as L4 上下文网关 (op-contextd)
    participant WD as L5 WriteDriver (HTTP / GUI)
    participant RD as L5 ReadDriver (WAL 镜像)

    Caller->>IG: POST /api/v1/actions (source, action, args, idempotency_key)
    IG->>CG: action.request (校验 Scope + Policy)
    alt 策略 = deny 或无 WriteDriver
        CG-->>IG: 403 policy_denied / write_unavailable
    else 策略 = confirm (默认)
        CG->>CG: 调 WD.preview() 生成摘要，写入审批表 (pending)
        CG-->>IG: 202 approval_required (approval_id + preview)
        IG-->>Caller: 推送待审批卡片到 Web/手机端
        Caller->>IG: POST /api/v1/approvals/:id/approve
        IG->>CG: action.approve (approval_id)
    end
    CG->>CG: 幂等账本原子预占 idempotency_key
    CG->>WD: actions.execute (args, idempotency_key)
    WD-->>CG: accepted (driver_ref)
    CG->>RD: 异步等待 5~8s 读回执核验 (匹配目标会话/内容/时间窗)
    alt 读镜像中确认落库
        CG->>CG: 账本置 verified，广播 action.verified
    else 超时未见落库
        CG->>CG: 账本置 unconfirmed (严禁自动重试防重发)
    end
    CG-->>IG: 最终状态通知
```

---

## 二、读取协议规范（Context Read Protocol v1）

### 2.1 设计原则：核心字段最小化 + 命名空间扩展槽
- **Core Fields（必选/稳定）**：全平台统一，编排层（Curator / Graph / Agent / Scheduler）和前端主列表**只依赖核心字段**即可完成 90% 的通用功能（列表渲染、搜索、分析摘要、图谱构建、记忆召回）。
- **Extension Bag（`ext` 扩展槽）**：平台特有数据（飞书交互卡片、话题线程、自定义表情、微信语音时长、引用消息、日历参会人、GitHub PR Diff 状态）统一挂在 `ext.<namespace>` 下（例如 `ext.lark`、`ext.wechat`、`ext.github`）。
  - 规则 1：核心字段严禁出现平台专用名词（不得出现 `chat_type_lark`、`wx_local_type` 等）。
  - 规则 2：消费方遇到不认识的 `ext` 命名空间必须原样透传或忽略，确保向前兼容。
  - 规则 3：`ext` 中不得存放超大二进制（图片/文件统一走 `AttachmentRef` + 按需 `read.media.fetch`）。

### 2.2 全局寻址（URN）与游标分页
- **URN 格式**：`op://<source_id>/<entity>/<native_id>`
  - 示例：`op://lark/conversation/7129415562094166017`、`op://wechat/message/10293847`、`op://memory-local/item/mem_8f2a1c`
- **分页契约**：所有列表接口统一采用**不透明游标分页**（禁止仅依赖不稳定 `offset`），返回 `{ items: T[], next_cursor: string | null, has_more: boolean }`。

### 2.3 核心实体 Schema（TypeScript 单一事实源，运行时由 Zod 生成 JSON Schema）

```ts
// 1. 通用上下文单元（支持 IM / 记忆 / 邮件 / 日历 / GitHub / 本地笔记等任意软件）
export interface ContextItem {
  urn: string;                       // op://<source>/<kind>/<native_id>
  source_id: string;                 // 逻辑源 ID: "lark" | "wechat" | "memory-local" | "github" ...
  kind: "message" | "conversation" | "document" | "event" | "issue" | "memory" | "other";
  title?: string;
  text: string;                      // 归一化纯文本（供搜索、分析、Agent 直接消费）
  timestamp_ms: number;              // Unix 毫秒时间戳
  actors: ActorRef[];                // 相关人物（发件人、参与人等）
  parent_urn?: string | null;        // 所属会话/项目/父文档
  tags?: string[];
  ext?: Record<string, unknown>;     // 命名空间扩展槽: { lark?: {...}, wechat?: {...} }
}

// 2. IM 领域核心：会话（Conversation）
export interface Conversation {
  urn: string;
  source_id: string;                 // 逻辑源 ID（而非插件实现名，便于切换驱动）
  native_id: string;
  title: string;
  kind: "dm" | "group" | "channel" | "bot" | "thread";
  updated_at_ms: number;
  unread_count: number;
  muted: boolean;
  pinned: boolean;
  last_message_preview?: string;
  capabilities: {                    // 由网关合并 ReadDriver + WriteDriver 动态算出
    can_read: boolean;
    can_write: boolean;
    write_mode: "none" | "confirm" | "whitelist";
  };
  ext?: Record<string, unknown>;     // 例: ext.lark = { avatar_key, is_external, thread_mode }
}

// 3. IM 领域核心：消息（Message）
export interface Message {
  urn: string;
  conversation_urn: string;
  source_id: string;
  native_id: string;
  sender: ActorRef;
  is_mine: boolean;
  timestamp_ms: number;
  content_type: "text" | "rich_text" | "image" | "file" | "audio" | "video" | "card" | "system" | "other";
  text: string;                      // 所有富文本/卡片/非文本必须降解出可读文本摘要
  reply_to_urn?: string | null;
  thread_urn?: string | null;
  attachments?: AttachmentRef[];
  status: "normal" | "edited" | "recalled" | "deleted";
  ext?: Record<string, unknown>;     // 例: ext.lark = { reactions, rich_blocks, card_json }
                                     //     ext.wechat = { local_type, voice_ms, refer_msg }
}

export interface ActorRef {
  id: string;                        // 源内稳定 ID
  name: string;
  alias?: string;
  avatar_ref?: string;               // 媒体引用键，按需 fetch
  is_bot?: boolean;
  ext?: Record<string, unknown>;
}

export interface AttachmentRef {
  id: string;
  kind: "image" | "file" | "audio" | "video" | "sticker" | "other";
  name?: string;
  mime_type?: string;
  size_bytes?: number;
  width?: number;
  height?: number;
  fetchable: boolean;                // false 表示受限/未下载，前端不强拉
}

// 4. 统一增量事件信封（带全局单调 seq，支持任意消费者断点续传）
export interface ContextEvent {
  seq: number;                       // 网关分配的全局单调递增序号
  event_id: string;                  // 插件侧幂等事件 ID（用于网关去重）
  source_id: string;
  driver_id: string;                 // 具体产出插件 ID（如 im-shadow-lark-read）
  type:
    | "message.created"
    | "message.updated"
    | "conversation.updated"
    | "item.upserted"
    | "driver.health"
    | "action.state_changed";
  timestamp_ms: number;
  payload: Record<string, unknown>;
}
```

### 2.4 标准读取 RPC 方法（`read.*`）
| 方法 | 关键入参 | 返回核心字段 | 备注 |
| --- | --- | --- | --- |
| `read.conversations.list` | `query?, kind?, cursor?, limit` | `{ items: Conversation[], next_cursor, has_more }` | 按活跃时间/置顶排序 |
| `read.messages.list` | `conversation_id, before_cursor?, after_cursor?, limit` | `{ items: Message[], next_cursor, has_more }` | 严格只读，不改已读 |
| `read.messages.get` | `conversation_id, message_id` | `{ message: Message }` | 供回执核验/引用展开 |
| `read.actors.search` | `query, limit` | `{ items: ActorRef[] }` | 联系人与群成员检索 |
| `read.media.fetch` | `media_ref, max_bytes?` | `{ mime_type, data_base64 \| local_path }` | 惰性按需取图/附件 |
| `read.items.query` | `query, kinds?, since_ms?, cursor?, limit` | `{ items: ContextItem[], next_cursor }` | 面向非 IM 软件（日历/邮件/GitHub）通用入口 |
| `read.events.pull` / 推送 | `after_cursor?` | `ContextEvent[]`（流式通知 `event.emit`） | 实时增量同步 |

---

## 三、权限隔离与读写通道分离协议（Write & Permission Protocol v1）

参考 `nwverse/persona` 的安全隔离思想，但进一步将**逻辑数据源（Source）**拆解为可独立配置的 **ReadDriver + WriteDriver**。

### 3.1 逻辑源与读写驱动绑定模型（配置文件示例）
```json
{
  "sources": {
    "lark": {
      "read_driver": "im-shadow-lark-read",
      "write_driver": "lark-cookie-write",
      "write_policy": {
        "default": "confirm",
        "whitelist_targets": [],
        "rate_limit_per_hour": 30
      }
    },
    "wechat": {
      "read_driver": "im-shadow-wechat-read",
      "write_driver": "wechat-gui-write",
      "write_enabled": false,
      "write_policy": {
        "default": "deny"
      }
    }
  }
}
```
**核心优势**：
1. **读与写彻底解耦**：微信读取走 Rust SQLCipher WAL 镜像，未来写入走纯 GUI 模拟驱动（甚至可换成其他驱动），两者互不依赖、独立进程、独立升级、独立熔断。
2. **权限最小化**：`im-shadow-wechat-read` 进程只拿数据库文件只读权限，**绝不申请 macOS Accessibility / 屏幕控制权限**；反过来未来 `wechat-gui-write` 进程拿 GUI 自动化权限，但**绝不接触 SQLCipher 密钥与解密库**。

### 3.2 四层权限隔离矩阵

| 隔离层 | Read（读权限） | Write（写权限） |
| --- | --- | --- |
| **1. Manifest 声明层** | `role: "read"`，只能声明 `read.*` / `tools.*` 能力，网关物理拒绝其注册任何 `actions.*` | `role: "write"`，必须显式声明每个写动作的 `risk_level`（`low`/`medium`/`high`）与 `transport`（`http`/`gui`） |
| **2. Agent 工具暴露层** | 暴露为只读工具 `tools.*`，Agent 可自由调用做检索、分析、背景调查 | 暴露为受控动作 `actions.*`，**Agent 只能发起 `propose`（提案）**，不能直接触发真实发送 |
| **3. 客户端 Token Scope 层** | `context:read`、`memory:read` | `action:propose`（仅提交草稿）、`action:approve`（仅本人 Web/手机端可持有）、`action:policy`（管理员改白名单） |
| **4. 网关执行门禁层** | 无审批阻塞，仅限频与超时保护 | 强制走 **Policy Gate（`deny`/`confirm`/`allow_whitelist`）→ Preview → Idempotent Ledger → Read-back Verify** |

### 3.3 写动作标准契约（`actions.*`）与微信纯 GUI 写入专项约束

每个 `WriteDriver` 必须实现 3 个方法：
1. `actions.list`：返回支持的动作清单与入参 JSON Schema（如 `send_message`、`reply_message`、`react`、`mark_read`）。
2. `actions.preview(name, args)`：无副作用，返回人类可读的确认摘要（目标会话名称、消息内容、引用原文、风险提示），供前端/手机端审批弹窗展示。
3. `actions.execute(name, args, idempotency_key)`：执行真实写入并返回 `accepted | failed` 与驱动侧凭据。

**针对未来 `wechat-gui-write`（纯 GUI 模拟驱动）的协议级硬约束（提前定死，防止未来实现时翻车）**：
- `transport: "gui"` 的驱动在协议上额外强制 5 条铁律：
  1. **策略上限锁定**：`transport: "gui"` **禁止配置自动白名单静默发送**，仅允许 `deny` 或 `confirm`（除非用户未来显式开启危险开关并限定单一测试会话）。
  2. **全局焦点互斥锁（`gui_mutex`）**：同一时刻全机只允许 1 个 GUI 写动作执行；若检测到用户正在操作键鼠（idle < 2s），立即返回 `user_active_deferred` 而不抢焦点。
  3. **目标会话强校验（`target_verify`）**：输入文本前必须通过 Accessibility 树核对当前微信激活窗口的会话标题与目标 `conversation.title` 精确一致，不匹配立刻中止并返回 `target_mismatch`。
  4. **剪贴板零污染**：若通过剪贴板粘贴中文文本，必须在发送前后备份并恢复原剪贴板内容。
  5. **读通道回执核验 + 审计截图**：执行完发送热键后，由 `im-shadow-wechat-read` 在 8 秒内观察 WAL 镜像确认消息落库（`verified`），超时则标 `unconfirmed` 且严禁重跑 GUI 模拟，并保留失败现场元数据供排查。

### 3.4 写操作状态机（所有 WriteDriver 通用）

```mermaid
stateDiagram-v2
    [*] --> proposed
    proposed --> denied: policy=deny / driver unavailable
    proposed --> pending_approval: policy=confirm
    proposed --> executing: policy=allow_whitelist (仅非 GUI 且命中白名单)
    pending_approval --> rejected: 用户拒绝 / 超时过期
    pending_approval --> executing: 用户批准 (action:approve)
    executing --> failed: 驱动明确报错 (释放幂等锁或标终态)
    executing --> awaiting_receipt: 驱动已提交
    awaiting_receipt --> verified: ReadDriver 在窗口内观测到落库
    awaiting_receipt --> unconfirmed: 超时未见落库 (锁定幂等键, 严禁自动重试)
    denied --> [*]
    rejected --> [*]
    failed --> [*]
    verified --> [*]
    unconfirmed --> [*]
```

---

## 四、插件线协议、双网关与 TS + Rust 工程结构

### 4.1 插件线协议（`Plugin Wire Protocol v1`）
- **Manifest 文件（`one-persona-plugin.json`）**：声明 `protocol_version: "1.0"`、`id`、`version`、`role: "read" | "write" | "memory" | "hybrid"`、`runtime: { kind: "stdio" | "unix_socket", command: [...] }`、`capabilities`、`config_schema`、`permissions`、`auth_command`。
- **传输协议**：**JSON-RPC 2.0 over stdio（NDJSON，每行一帧）** 或 **Unix Domain Socket**。
  - **价值**：TS 宿主（`op-contextd`）可以用同一套代码加载 **Rust 编译产物**、**TypeScript 插件**、甚至 **过渡期的旧 Python `im-shadow`**，实现彻底的语言无关与崩溃隔离。
- **生命周期握手**：`plugin.initialize`（下发配置 + 数据目录 + 能力协商）→ `plugin.health`（标准状态机 `ok | starting | degraded | auth_required | unimplemented | error`）→ `plugin.shutdown`（优雅退出并清理临时镜像）。
- **标准错误码**：`-32001 auth_required`、`-32002 permission_denied`、`-32003 rate_limited`、`-32004 transient_mirror_error`、`-32005 target_mismatch`、`-32006 unimplemented`、`-32007 ambiguous_write`。

### 4.2 互联网关协议（`Interaction Gateway Protocol v1`）
- **三端统一鉴权**：
  - Web 工作台：HttpOnly Cookie + `X-CSRF-Token`（告别把长 token 塞进 `<meta>`）；
  - 手机 App / 远程访问（Tailscale / HTTPS）：一次性配对码交换 `Bearer` Access + Refresh Token；
  - Headless / CLI / 外部脚本：带最小 Scope 的静态 API Key（`opk_...`）。
- **统一响应信封**：`{ ok: true, data, meta: { next_cursor?, server_ts_ms } }` 或 `{ ok: false, error: { code, message, details? } }`。
- **单连接多路事件流**：`GET /api/v1/stream?topics=context,analysis,agent,approval,health&after_seq=<n>`（支持 SSE 与 WebSocket 升级），断线重连按 `after_seq` 无损补帧。

### 4.3 TS + Rust Monorepo 工程目录

```text
one-persona/
├── package.json                       # pnpm workspace 根配置
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── Cargo.toml                         # Rust workspace 根配置
├── docs/
│   └── protocols/                     # 协议 RFC 与生成的 JSON Schema
├── packages/                          # TypeScript 上层框架 (L1–L3)
│   ├── protocol/                      # @one-persona/protocol (Zod Schema + 类型 + JSON Schema 导出)
│   ├── plugin-sdk/                    # @one-persona/plugin-sdk (TS/stdio JSON-RPC 插件与 contextd 客户端 SDK)
│   ├── orchestration/                 # @one-persona/orchestration (L3: AgentPool + 4 大上下文场景)
│   └── interaction-gateway/           # @one-persona/interaction-gateway (进程 2: op-server)
├── crates/                            # Rust 核心底座 (进程 1: op-contextd 单二进制 + 底层驱动)
│   ├── protocol-wire/                 # JSON-RPC 2.0 / Context Read & Write v1 Rust 类型定义
│   ├── sqlcipher-wal/                 # AES-256 SQLCipher 页解密 + WAL 增量帧无锁只读镜像引擎
│   ├── contextd/                      # 单一核心二进制 op-contextd (L4 内核: 事件库/FTS5/权限门禁/幂等账本/插件宿主/内置飞书&微信只读驱动)
│   └── wechat-gui-write/              # 预留独立写驱动: 微信纯 GUI 模拟骨架 (返回 unimplemented)
├── plugins/                           # TS 实现的插件
│   ├── lark-cookie-write/             # 飞书 Web Cookie 独立写驱动 (含 5s 回执核验协同)
│   └── memory-local/                  # 本地记忆 / 归档 / 话题图谱插件
├── apps/
│   ├── cli/                           # one-persona 统一 CLI (contextd / server / plugins / auth / approve)
│   └── web/                           # TypeScript 前端工作台 (Vite 打包纯静态资产，运行时零 Node 依赖)
└── tests/
    └── conformance/                   # 跨语言协议一致性测试套 (TS + Rust 插件都必须跑通同一套测试)
```

> **为什么这样划分 TS 与 Rust（ROI 账本）**：
> - **必须用 Rust 的地方**：本地 579 MB 飞书 / 微信 SQLCipher 数据库解密、WAL 增量页帧合并与高并发只读查询。Rust 消除 GIL 与 Python 内存开销，常驻内存可从 ~85 MB 压到 **<30 MB**，增量帧解密延迟从百毫秒级降到 **<10 ms**，且编译成单文件二进制直接作为 `stdio` 插件运行，全新机器零 Python 环境依赖。
> - **最适合用 TS 的地方**：协议 Schema（Zod 一处定义，前后端+网关+插件共享类型）、L4 控制面宿主、L3 Agent 集群与上下文场景编排、L2 HTTP/SSE/WS 互联网关、L1 前端工作台——生态成熟、迭代速度比 Rust 快 3–5 倍。

---

## 五、分阶段实施路线图与双审治理机制

### 5.1 协同开发与双审闭环（严格执行）

每个阶段按固定 5 步走，绝不跳步：
1. **派发（Orca → DSH）**：你确认本阶段范围后，由我生成精确的阶段任务书（含目标文件、输入契约、DoD、禁止触碰区），通过 **Orca** 派发给 **DSH** 在独立 worktree 分支开发并跑通自测。
2. **双审（Antigravity + Codex 并行 Review）**：DSH 提交完成后，由 **我（架构/协议/端到端视角）** 与 **Codex（代码细节/并发/安全/边界条件视角）** 独立审阅代码 diff 与测试结果，合并输出分级问题清单：
   - **P0（阻断级，必须当场修完）**：违反协议 Schema/状态机、读写权限隔离漏洞（如只读源可执行写/绕过审批/重复发送）、并发数据损坏或死锁、构建/契约测试/端到端主链路失败。
   - **P1 / P2（非阻断级，不修不阻塞）**：代码风格、非关键性能优化、边缘提示文案、未来扩展预留等——统一记入 `docs/review-backlog.md`。
3. **P0 闭环**：仅把 P0 清单发回 DSH 定点修复。
4. **二次复验**：确认 P0 全部清零、所有测试与契约测试全绿。
5. **合并进入下一阶段**：合并阶段分支，解锁下一个 Phase。

### 5.2 六阶段详细计划（Phase 0 → Phase 5）

| 阶段 | 核心目标与交付物 | DSH 任务边界 | 量化验收标准（DoD） | 双审 P0 必查点 |
| --- | --- | --- | --- | --- |
| **Phase 0**<br>协议单一事实源与 Monorepo 骨架 | 搭建 pnpm + Cargo 双 workspace；在 `packages/protocol` 用 Zod 实现全部 v1 协议（Read / Write / Event / Manifest / Interaction Gateway）并自动导出 JSON Schema；在 `crates/protocol-wire` 生成对齐的 Rust 类型；搭建 `tests/conformance` 契约测试套 | 只建骨架、协议包、Mock 插件与契约测试，不碰业务实现 | `pnpm test`、`cargo test`、`conformance` 测试 100% 通过；TS 与 Rust 对同一组黄金 JSON Fixture 编解码 0 差异 | TS/Rust 字段名、可选性、URN 格式、错误码枚举是否 100% 一致；`ext` 透传测试是否覆盖 |
| **Phase 1**<br>纯 Rust L4 上下文网关内核（`op-contextd`）与权限门禁 | 实现纯 Rust 单二进制 `crates/contextd`（`op-contextd`）：Unix Socket JSON-RPC 2.0 服务、stdio 外部插件宿主、逻辑源 ReadDriver/WriteDriver 绑定、全局单调 `seq` SQLite/FTS5 事件库、本地记忆存储、四层权限校验、写审批队列与幂等发送账本；同时在 TS 侧交付 `packages/plugin-sdk`（`contextd` 客户端 + stdio 插件 SDK） | 实现 `crates/contextd` + `packages/plugin-sdk` + 契约与并发测试 | 契约测试全绿；并发 50 次相同 `idempotency_key` 写请求仅执行 1 次；`role=read` 插件注册 `actions.*` 被网关硬拒绝；`transport=gui` 尝试设白名单被拒绝；空载常驻内存 **<15 MB** | 幂等账本原子性（SQLite `BEGIN IMMEDIATE`）；审批状态机不可逆性；`seq` 单调性与 `after_seq` 补帧无漏 |
| **Phase 2**<br>Rust SQLCipher/WAL 只读引擎 + 飞书/微信异构驱动 | 实现 `crates/sqlcipher-wal`（SQLCipher 页解密 + WAL 增量帧安全只读镜像）并集成进 `op-contextd`（暴露 `im-shadow-lark-read` 与 `im-shadow-wechat-read` 两个独立只读驱动）；实现 TS 写驱动 `plugins/lark-cookie-write`（含 5s 读回执核验）；落地 `crates/wechat-gui-write` 骨架（握手 + 健康态 `unimplemented`） | Rust `sqlcipher-wal` 核心 + 飞书/微信只读驱动 + 飞书写驱动 + 微信 GUI 占位 | 全部 `conformance` 测试通过；实测 579 MB 飞书库与本地微信库常驻总内存 **<35 MB**、单次 WAL 增量刷新 **P99 <50 ms**、100 并发读 0 `DatabaseError`；原库 mtime/inode 0 改动 | 零原库写/锁操作；临时解密文件权限严格 `0600`/`0700`；WAL salt 重置原子重建 |
| **Phase 3**<br>L3 编排层（TS Agent 集群 × 上下文场景） | 实现 `packages/orchestration`：左侧统一 `AgentPool`（接入 `codex`/`claude`/`orca`/`agy`/`dsh`/`llm-api`）；右侧 4 大场景统一消费 `op-contextd` 的 `seq` 流——`scheduler`（定时任务）、`curator`（静默聚批分析 + 人物话题图谱）、`webhooks`（HMAC 签名重试）、`auto-reply`（快捷指令 + 仅提案不直发） | 只实现 L3 编排包与单测/集成测，严禁直接读取底层 SQLite 或私有字段 | 飞书与微信消息均能流经同一套 Curator 生成摘要与图谱；定时任务重启不丢状态；自动回复触发的写意图 100% 经过 L4 审批门禁 | L3 是否彻底零平台硬编码（无 `lark` 私有字段直连）；Agent 并发超时/取消是否会泄漏子进程 |
| **Phase 4**<br>L2 互联网关（`op-server`）与三端鉴权 | 实现 `packages/interaction-gateway`（Fastify/Hono）：全部 `/api/v1/*` REST 接口、三端统一鉴权（Web HttpOnly Cookie + CSRF、Mobile 配对码换 Bearer Token、Headless Scoped API Key）、统一 `/api/v1/stream`（SSE + WS 多路复用 + `after_seq` 补帧）、`apps/cli` 统一命令行 | 实现 L2 服务 + CLI + 鉴权与流集成测试 | 三类凭证权限隔离实测通过（`context:read` Key 调审批接口必返 403）；SSE 断线重连按 `after_seq` 0 丢事件；`/api/v1/conversations` 首屏 P95 **<50 ms** | CSRF / Origin 校验、未授权访问漏洞、Token 泄露到 URL/日志、SSE 连接泄漏 |
| **Phase 5**<br>L1 TypeScript Web 工作台与平滑切换 | 实现 `apps/web`（TypeScript 模块化前端，完整继承现有亮暗主题、灵动岛、三栏工作台、右侧分析岛、话题聚类图谱视觉体验）：消除“微信孤岛面板”，飞书/微信/全渠道共用同一套三栏工作台与分析图谱（只读源自动锁输入框）；新增外发审批弹窗、插件中心、定时任务管理页；切本机双 LaunchAgent 到 `op-contextd` + `op-server`，旧 Python 服务归档下线 | 前端完整实现 + 真实 Chrome E2E 验收 + LaunchAgent 平滑切换 | 真机 Chrome 验收全绿（0 console/page errors）；飞书/微信/全渠道三视图与分析图谱、审批弹窗全走通；双进程常驻总内存 **<100 MB** | 前端鉴权/XSS（富文本渲染防注入）、只读源是否彻底禁发、审批弹窗防误触、切流回滚方案 |

---

## 六、已冻结决议（准备启动 Phase 0）

1. **分支策略**：同仓库 `v2/ts-rust` 分支并行开发，Phase 5 全量验收通过后再切 `main`（本机现有 Python 服务零中断）。
2. **TypeScript 技术栈**：Node.js 22+ LTS + pnpm + 前端 Vite / React / TypeScript（静态打包托管）。
3. **Rust 核心边界**：L4 `op-contextd` 内核与 SQLCipher/WAL 底层全部用 Rust 写成单一核心二进制；L1–L3 全部由 TypeScript 承担。
