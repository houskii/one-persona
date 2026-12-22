"""Persona-scoped context and tools exposed to native AMA agents."""

import json
import os
import platform
import shutil
from typing import Any, Dict


TOOLCHAIN_VERSION = "persona-im-v1"


DEFAULT_PERSONA_PROMPT_TEMPLATE = """你正在 Persona 的 IM 任务上下文中工作。下面的信息用于确定数据边界、目标会话和执行能力。

数据边界
- 当前 IM 数据源：{{persona_source}}
- 当前账号用户 ID：{{persona_user_id}}
- 当前账号已经固定绑定到本次 Persona 任务。所有 Persona 工具自动使用这个账号，不要自行切换账号。
- 当前读取模式：{{persona_read_mode}}
- 读取消息不会标记已读，也不会改变远端已读状态。只有用户明确要求发送、回复、回应表情或修改状态时，才调用写入工具。

任务绑定
- 当前会话：{{persona_chat}}
- 当前快捷指令：{{persona_rule}}

执行环境
- Agent 引擎：{{persona_harness}}
- 操作系统：{{persona_os}}
- 执行目录：{{persona_workdir}}

当前 IM 能力
{{persona_im_tools}}

当前 IM 工具规则
- 涉及当前 IM 的联系人、会话、消息、发送、回复和表情回应时，只使用上面的 persona_im_* 工具。工具已经自动绑定当前账号。
- 先使用读取工具确认事实，再决定是否需要写入。发送、回复和 react 都需要用户明确提出对应动作。

外部工具能力
{{persona_external_tools}}

外部来源路由
- 当前 IM 的联系人、会话和消息问题，先查当前 IM 工具。
- 用户明确要求邮箱、日历、文档、Base、代码仓库、MR、内部研发平台或其他外部对象时，按上面的能力目录选择对应 CLI 或连接器。
- 外部工具可以补充外部系统的数据，不能替代当前 IM 的本地数据，也不能因为外部来源为空就判断本地没有数据。
- 不要因为工具名称相似就跨账号或跨系统查询。先确认任务对象属于哪个系统。

事实表达
- 回复必须区分已从工具确认的事实、未找到和暂时不可用。不要编造查询结果。

Persona 快捷指令回复要求
{{persona_configured_prompt}}"""


EXTERNAL_TOOL_CATALOG = (
    {
        "name": "gh",
        "kind": "本机 CLI",
        "purpose": "GitHub 统一命令入口，覆盖仓库、Issue、Pull Request、Actions 和 Release。",
        "usage": "gh <command> <subcommand> [flags]",
        "common": "pr 评审与合并，issue 查询与更新，run CI/CD 状态，repo 仓库信息，release 版本发布",
        "rules": "不确定参数时先执行 gh <command> --help。涉及合并、发布、删除等写操作前需确认用户意图。",
    },
    {
        "name": "lark-cli",
        "kind": "本机 CLI",
        "purpose": "飞书服务的统一命令入口，覆盖 IM、联系人、邮件、日历、文档、Drive、Base、任务和会议等服务。",
        "usage": "lark-cli <domain> <command> [flags]",
        "common": "im 消息和群聊，contact 联系人，mail 邮箱和草稿，calendar 日历，docs 文档，drive 文件与评论，base 多维表格，task 任务，wiki 知识库，vc 会议",
        "rules": "优先使用 domain --help 中的 shortcut。需要确认参数、权限和数据结构时先用 schema <service.resource.method>。读取可以用 --jq，写入先看风险级别，高风险写入只有用户确认后才加 --yes。",
    },
)


def _string_schema(description, *, minimum=1, maximum=200):
    return {"type": "string", "description": description, "minLength": minimum, "maxLength": maximum}


def tool_specs():
    """Dynamic tools that always execute through the current Persona Dashboard."""
    return [
        {
            "type": "function",
            "name": "persona_im_account",
            "description": "读取当前绑定的 IM 账号和本地数据源。涉及来源判断时先调用。",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "type": "function",
            "name": "persona_im_search_contacts",
            "description": "在当前 IM 账号的本地联系人目录中按姓名、备注、英文名、拼音、邮箱或数字用户 ID 查询联系人。不会打开会话，也不会标记已读。",
            "inputSchema": {"type": "object", "properties": {
                "query": _string_schema("Name, remark, pinyin, email, or numeric user ID", maximum=100),
            }, "required": ["query"], "additionalProperties": False},
        },
        {
            "type": "function",
            "name": "persona_im_search_conversations",
            "description": "在当前 IM 账号中按会话 ID 或显示名称查找会话。只读取本地会话目录。",
            "inputSchema": {"type": "object", "properties": {
                "query": _string_schema("Conversation ID or name", maximum=200),
            }, "required": ["query"], "additionalProperties": False},
        },
        {
            "type": "function",
            "name": "persona_im_read_messages",
            "description": "读取当前账号会话中的消息。不会发送消息、标记已读或改变远端已读状态。",
            "inputSchema": {"type": "object", "properties": {
                "chat": _string_schema("Conversation ID or name", maximum=200),
                "limit": {"type": "integer", "minimum": 1, "maximum": 200, "default": 20},
                "before": {"type": ["integer", "null"], "description": "Message position cursor from a previous result"},
            }, "required": ["chat"], "additionalProperties": False},
        },
        {
            "type": "function",
            "name": "persona_im_get_message",
            "description": "读取当前账号会话中的单条消息，包括发送人、回复目标、表情回应和已支持的内容字段。",
            "inputSchema": {"type": "object", "properties": {
                "chat": _string_schema("Conversation ID or name", maximum=200),
                "message": _string_schema("Message ID", maximum=40),
            }, "required": ["chat", "message"], "additionalProperties": False},
        },
        {
            "type": "function",
            "name": "persona_im_send_message",
            "description": "通过当前 IM gateway 发送新消息。只有用户明确要求发送或回复时才能调用。",
            "inputSchema": {"type": "object", "properties": {
                "chat": _string_schema("Conversation ID or name", maximum=200),
                "text": _string_schema("Message text", maximum=4000),
                "thread": {"type": ["string", "null"], "description": "Optional thread ID"},
            }, "required": ["chat", "text"], "additionalProperties": False},
        },
        {
            "type": "function",
            "name": "persona_im_reply_message",
            "description": "通过当前 IM gateway 回复指定消息。只有用户明确要求回复时才能调用。",
            "inputSchema": {"type": "object", "properties": {
                "chat": _string_schema("Conversation ID or name", maximum=200),
                "message": _string_schema("Message ID to reply to", maximum=40),
                "text": _string_schema("Reply text", maximum=4000),
                "thread": {"type": ["string", "null"], "description": "Optional thread ID"},
            }, "required": ["chat", "message", "text"], "additionalProperties": False},
        },
        {
            "type": "function",
            "name": "persona_im_react",
            "description": "通过当前 IM gateway 添加或移除消息表情回应。只有用户明确要求表情回应时才能调用。",
            "inputSchema": {"type": "object", "properties": {
                "chat": _string_schema("Conversation ID or name", maximum=200),
                "message": _string_schema("Message ID", maximum=40),
                "type": _string_schema("Reaction type", maximum=64),
                "remove": {"type": "boolean", "default": False},
            }, "required": ["chat", "message", "type"], "additionalProperties": False},
        },
    ]


def _tool_capability_text():
    """Give the model a short capability map in addition to dynamic tool schemas."""
    rows = []
    for spec in tool_specs():
        name = spec["name"]
        description = spec["description"]
        rows.append(f"- {name}：{description}")
    return "\n".join(rows)


def _external_capability_text():
    rows = []
    for item in EXTERNAL_TOOL_CATALOG:
        binary = item["name"]
        status = "当前 PATH 可调用" if shutil.which(binary) else "当前 PATH 未检测到"
        rows.append(
            f"- {binary}（{item['kind']}，{status}）\n"
            f"  用途：{item['purpose']}\n"
            f"  常用范围：{item['common']}\n"
            f"  调用方式：{item['usage']}\n"
            f"  使用规则：{item['rules']}"
        )
    rows.append(
        "- 其他外部连接器、MCP、网页搜索和云端 API\n"
        "  只有用户明确提到对应外部系统，或任务对象明确属于外部系统时才使用。"
        "它们不能代替当前 IM 的 Persona 工具，也不能把外部查询为空解释为当前 IM 没有数据。"
    )
    return "\n".join(rows)


class PersonaToolset:
    """A tool adapter bound to one Dashboard and therefore one IM account."""

    def __init__(self, dashboard, chat=None):
        self.dashboard = dashboard
        self.chat = chat

    def _chat(self, value):
        query = value or self.chat
        if not query:
            raise ValueError("conversation_required")
        return self.dashboard.resolve_chat(query)["match"]["id"] if not str(query).isdigit() else query

    def _message(self, chat, identifier):
        response = self.dashboard.read({"method": "message", "chat": chat, "id": identifier})
        body = response.get("message") if isinstance(response, dict) else None
        return self.dashboard.message(identifier, body, response.get("thread_id") if isinstance(response, dict) else None)

    def handle(self, name: str, arguments: Any) -> Dict[str, Any]:
        if isinstance(arguments, str):
            arguments = json.loads(arguments)
        if not isinstance(arguments, dict):
            raise ValueError("tool_arguments_must_be_object")
        if name == "persona_im_account":
            return {"source": "im-shadow" if self.dashboard.local else "persona-service",
                    "backend": "local-db" if self.dashboard.local else "playwright",
                    "scope": self.dashboard.scope, "account_id": self.dashboard.user,
                    "read_mode": self.dashboard.read_mode}
        if name == "persona_im_search_contacts":
            query = str(arguments.get("query") or "").strip()
            if not query:
                raise ValueError("contact_query_required")
            return self.dashboard.read({"method": "contact_search", "q": query})
        if name == "persona_im_search_conversations":
            return self.dashboard.resolve_chat(arguments.get("query"))
        if name == "persona_im_read_messages":
            chat = self._chat(arguments.get("chat"))
            limit = min(max(int(arguments.get("limit", 20)), 1), 200)
            return self.dashboard.history(chat, before=arguments.get("before"), limit=limit, opened=False)
        if name == "persona_im_get_message":
            chat = self._chat(arguments.get("chat"))
            message = str(arguments.get("message") or "")
            if not message.isdigit():
                raise ValueError("message_id_required")
            return {"chat": chat, "message": self._message(chat, message)}
        if name == "persona_im_send_message":
            chat = self._chat(arguments.get("chat"))
            body = {"chat": chat, "text": str(arguments.get("text") or ""),
                    "thread": arguments.get("thread")}
            return self.dashboard.send(body)
        if name == "persona_im_reply_message":
            chat = self._chat(arguments.get("chat"))
            body = {"chat": chat, "to": str(arguments.get("message") or ""),
                    "text": str(arguments.get("text") or ""),
                    "thread": arguments.get("thread"), "reply_in_thread": True}
            return self.dashboard.send(body)
        if name == "persona_im_react":
            chat = self._chat(arguments.get("chat"))
            return self.dashboard.react({"chat": chat, "message": str(arguments.get("message") or ""),
                                         "type": str(arguments.get("type") or ""),
                                         "remove": arguments.get("remove") is True})
        raise ValueError("unknown_persona_tool")


def context_overview(dashboard):
    """Human-readable summary of the current IM context, built-in tools and external CLI routing."""
    source_label = "本地飞书镜像数据库（im-shadow）" if dashboard.local else "飞书网页兼容数据源"
    read_modes = {
        "manual": "仅手动标记已读（Agent 读取消息不改变远端已读状态）",
        "local": "仅本地记录已读（不向飞书同步已读状态）",
        "auto": "跟随会话同步已读",
    }
    im_tools = [
        {"name": "读取当前绑定账号", "tool": "persona_im_account", "group": "只读查询",
         "summary": "确认当前绑定的飞书账号、数据源和已读策略。"},
        {"name": "查找联系人", "tool": "persona_im_search_contacts", "group": "只读查询",
         "summary": "按姓名、备注、拼音或邮箱在本地联系人目录中搜索，不打开会话。"},
        {"name": "查找会话", "tool": "persona_im_search_conversations", "group": "只读查询",
         "summary": "按名称或会话标识定位私聊与群聊，仅读取本地目录。"},
        {"name": "读取会话消息", "tool": "persona_im_read_messages", "group": "只读查询",
         "summary": "按页读取指定会话的历史消息，不会触发已读回执。"},
        {"name": "读取单条消息", "tool": "persona_im_get_message", "group": "只读查询",
         "summary": "查看某条消息的完整正文、发送人、引用关系与表情回应。"},
        {"name": "发送新消息", "tool": "persona_im_send_message", "group": "需明确指令的写入",
         "summary": "仅在用户明确要求发送消息时调用。"},
        {"name": "回复指定消息", "tool": "persona_im_reply_message", "group": "需明确指令的写入",
         "summary": "仅在用户明确要求回复指定消息或话题时调用。"},
        {"name": "添加或移除表情回应", "tool": "persona_im_react", "group": "需明确指令的写入",
         "summary": "仅在用户明确要求点赞或表情回应时调用。"},
    ]
    external_tools = [
        {
            "name": item["name"],
            "kind": item["kind"],
            "available": bool(shutil.which(item["name"])),
            "purpose": item["purpose"],
            "common": item["common"],
            "usage": item["usage"],
            "rules": item["rules"],
        }
        for item in EXTERNAL_TOOL_CATALOG
    ]
    placeholders = [
        {"token": "{{persona_source}}", "label": "当前 IM 数据源"},
        {"token": "{{persona_user_id}}", "label": "当前绑定账号"},
        {"token": "{{persona_read_mode}}", "label": "已读保护模式"},
        {"token": "{{persona_chat}}", "label": "当前触发会话"},
        {"token": "{{persona_rule}}", "label": "当前快捷指令与步骤"},
        {"token": "{{persona_harness}}", "label": "执行引擎（如 agy / Codex）"},
        {"token": "{{persona_os}}", "label": "运行操作系统"},
        {"token": "{{persona_workdir}}", "label": "任务工作目录"},
        {"token": "{{persona_im_tools}}", "label": "当前 IM 工具清单"},
        {"token": "{{persona_external_tools}}", "label": "外部工具能力说明"},
        {"token": "{{persona_configured_prompt}}", "label": "规则级回复要求"},
    ]
    return {
        "source_label": source_label,
        "read_mode_label": read_modes.get(dashboard.read_mode, dashboard.read_mode),
        "account_bound": True,
        "os": platform.system(),
        "im_tools": im_tools,
        "external_tools": external_tools,
        "placeholders": placeholders,
    }


def system_prompt(dashboard, chat, meta, configured_prompt, workdir, harness, rule=None, prompt_template=""):
    """Build the task boundary and capability map as developer instructions."""
    metadata = meta or {}
    chat_name = metadata.get("chat_name") or (dashboard.chat_metadata.get(chat, {}) or {}).get("name")
    source = "im-shadow 本地数据库" if dashboard.local else "Persona 网页兼容数据源"
    rule = rule or {}
    rule_name = rule.get("name") or rule.get("id")
    steps = rule.get("steps") or []
    step_text = "、".join(str(step.get("type")) for step in steps if isinstance(step, dict)) or "未指定"
    execution_dir = str(workdir) if workdir else "Persona 为本次任务创建的临时工作目录"
    values = {
        "{{persona_source}}": source,
        "{{persona_user_id}}": dashboard.user,
        "{{persona_read_mode}}": dashboard.read_mode,
        "{{persona_chat}}": (chat_name or "未绑定会话") + (f"（chat_id={chat}）" if chat else ""),
        "{{persona_rule}}": (rule_name or "未命名") + "，步骤类型：" + step_text,
        "{{persona_harness}}": str(harness),
        "{{persona_os}}": platform.system(),
        "{{persona_workdir}}": execution_dir,
        "{{persona_im_tools}}": _tool_capability_text(),
        "{{persona_external_tools}}": _external_capability_text(),
        "{{persona_configured_prompt}}": configured_prompt or "（未额外设置）",
    }
    rendered = prompt_template.strip() or DEFAULT_PERSONA_PROMPT_TEMPLATE
    for token, value in values.items():
        rendered = rendered.replace(token, value)
    return rendered
