"""CLI commands for the hub, the agent, webhooks and the browser worker. Every command prints JSON."""
from datetime import datetime
import json
from pathlib import Path
import sys
import time
from uuid import uuid4

from one_persona.orchestration.scenarios.agent import (DEBOUNCE_FIELDS, EFFORT_LEVELS, TEST_SAMPLE, AnalysisError, load_config, private_file, prompt_text, save_config,
                   test_run, validate_config_changes)
from one_persona.plugins.memory_local.graph import build_cluster_graph, cached_avatars, cached_graph_chat, render_graph_html, resolve_graph_database
from one_persona.context_gateway.client import STATE_DIR, hub_request
from one_persona.orchestration.scenarios.webhooks import EVENT_TYPES, Webhooks


FILTERS = ("focus", "p2p", "groups", "muted", "all")


def show(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def add_parsers(subcommands):
    status = subcommands.add_parser("status", help="show the service, browser worker, hub and agent state")
    status.add_argument("--memory", action="store_true", help="also read the page's memory metrics (a few seconds)")
    storage = subcommands.add_parser("reset-storage", help="clear the messenger's IndexedDB and reopen the page")
    storage.add_argument("--yes", action="store_true", help="confirm; reads pause for a few seconds")
    contacts = subcommands.add_parser("contacts", help="list contact requests and requests to join my groups")
    contacts.add_argument("--limit", type=int, default=20)

    inbox = subcommands.add_parser("inbox", help="list chats as the dashboard groups them (needs the hub)")
    inbox.add_argument("--filter", choices=FILTERS, default="focus",
                       help="focus: private chats and groups that notify (default)")
    inbox.add_argument("--feed", choices=("inbox", "done", "expired"), default="inbox")
    inbox.add_argument("--box", help="a collapsed box from the inbox")
    recent = subcommands.add_parser("recent", help="fetch the latest N messages of a chat by name or ID (needs the hub)")
    recent.add_argument("target", nargs="?", help="chat ID or fuzzy chat name")
    recent.add_argument("--chat", help="chat ID or fuzzy chat name")
    recent.add_argument("-n", "--count", type=int, default=20, help="number of recent non-system messages (1–200)")
    recent.add_argument("--text", action="store_true", help="print readable chat transcript instead of JSON")
    ask = subcommands.add_parser("ask", help="ask the Persona agent about the latest N messages of a chat (needs the hub)")
    ask.add_argument("--chat", required=True, help="chat ID or fuzzy chat name")
    ask.add_argument("question", nargs="?", help="question or analysis instruction")
    ask.add_argument("-q", "--question", dest="question_opt", help="question or analysis instruction")
    ask.add_argument("-n", "--count", type=int, default=50, help="number of recent messages as context (1–200)")
    ask.add_argument("--session", help="existing agent chat session ID to continue a multi-turn conversation")
    ask.add_argument("--refresh-context", action="store_true", help="re-fetch the latest messages when continuing a session")
    ask.add_argument("--no-reply", action="store_true", help="focus on analysis without drafting a group reply")
    ask.add_argument("--text", action="store_true", help="print readable answer and suggested reply instead of JSON")
    for name, text in (("pin", "watch a chat in the background and deliver its events"), ("unpin", "stop watching a chat"),
                       ("mute", "move a chat to 免打扰 in Persona only"), ("unmute", "move a chat out of 免打扰 in Persona")):
        command = subcommands.add_parser(name, help=text)
        command.add_argument("--chat", required=True, help="numeric ID from chats")

    analyze = subcommands.add_parser("analyze", help="analyse recent, queued, or historical messages of a chat (needs the hub)")
    analyze.add_argument("--chat", required=True, help="numeric ID from chats")
    scope = analyze.add_mutually_exclusive_group()
    scope.add_argument("--message", action="append", default=[], help="message IDs to analyse; default: the latest received")
    scope.add_argument("--queued", action="store_true", help="analyse the queued batch immediately")
    scope.add_argument("--since", help="backfill history from today, yesterday, 3d, 7d, or YYYY-MM-DD")
    analyze.add_argument("--until", help="optional inclusive end date (YYYY-MM-DD) for --since")
    analyze.add_argument("--include-analyzed", action="store_true", help="also re-analyse messages already covered by prior analyses")
    analyses = subcommands.add_parser("analyses", help="list or clear saved analysis results (needs the hub)")
    analyses.add_argument("--chat", help="only this chat")
    analyses.add_argument("--limit", type=int, default=20)
    analyses.add_argument("--clear", action="store_true", help="delete saved analysis records in the selected scope")

    graph = subcommands.add_parser("graph", help="build a topic–speaker graph from local SQLite")
    graph.add_argument("--chat", required=True, help="conversation ID")
    graph.add_argument("--range", dest="range_kind", choices=("day", "week"), default="day")
    graph.add_argument("--date", help="end date (YYYY-MM-DD); default: latest date with topics")
    graph.add_argument("--db", type=Path, help="path to the local agent.sqlite3")
    graph.add_argument("--state-dir", type=Path, help="dashboard state directory to search for agent.sqlite3")
    graph.add_argument("--output", type=Path, help="write a self-contained interactive HTML file")
    graph.add_argument("--json", action="store_true", help="print the full graph JSON even with --output")

    agent = subcommands.add_parser("agent", help="configure and test the LLM analysis")
    actions = agent.add_subparsers(dest="agent_action", required=True)
    actions.add_parser("show", help="show the configuration and the hub's analysis state")
    actions.add_parser("prompt", help="print the prompt in use")
    setter = actions.add_parser("set", help="change the configuration")
    setter.add_argument("--provider", help="magpie, codex, or a provider added to agent.json")
    setter.add_argument("--model", help="model of the selected provider, such as claude-sonnet-4-5")
    setter.add_argument("--base-url", help="gateway URL of an anthropic provider")
    setter.add_argument("--effort", choices=EFFORT_LEVELS)
    setter.add_argument("--prompt-file", help="a prompt file; {me} is replaced by your name; 'default' restores the built-in")
    setter.add_argument("--debounce-seconds", type=float, help="seconds of silence before analysis (0–86400)")
    setter.add_argument("--max-wait-seconds", type=float,
                        help="maximum seconds from a batch's first message before sealing (0–86400, 0 disables)")
    setter.add_argument("--decay-step-messages", type=int, help="reduce the quiet window by 25%% per this many messages (0–1000, 0 disables decay)")
    setter.add_argument("--min-debounce-seconds", type=float, help="quiet-window floor after decay (0–86400 seconds)")
    setter.add_argument("--context-messages", type=int, help="messages to read as context (1–200)")
    setter.add_argument("--min-messages", type=int, help="minimum messages for automatic analysis (1–500)")
    setter.add_argument("--max-batch-messages", type=int, help="seal a batch at this size (10–1000, 0 disables the cap)")
    setter.add_argument("--max-per-hour", type=int)
    for flag in ("enabled", "include-bots", "include-muted", "bypass-min-for-direct"):
        setter.add_argument(f"--{flag}", choices=("on", "off"))
    tester = actions.add_parser("test", help="run the provider on a sample message without the hub")
    tester.add_argument("--text", default=TEST_SAMPLE)

    hooks = subcommands.add_parser("webhooks", help="manage webhooks for hub events")
    hook_actions = hooks.add_subparsers(dest="webhook_action", required=True)
    hook_actions.add_parser("list", help="list webhooks and their delivery counts")
    hook_actions.add_parser("events", help="list the event types")
    adder = hook_actions.add_parser("add", help="add a webhook; prints its signing secret once")
    adder.add_argument("--url", required=True)
    adder.add_argument("--events", default="*", help="comma-separated event types, or * for all")
    adder.add_argument("--description")
    for name in ("remove", "enable", "disable", "test"):
        command = hook_actions.add_parser(name)
        command.add_argument("id")
    deliveries = hook_actions.add_parser("deliveries", help="recent deliveries and their status")
    deliveries.add_argument("--id", help="only this webhook")
    deliveries.add_argument("--limit", type=int, default=20)

    events = subcommands.add_parser("events", help="print hub events, the same ones webhooks receive")
    events.add_argument("--after", type=int, default=0, help="sequence number to continue from")
    events.add_argument("--limit", type=int, default=50)
    events.add_argument("--type", action="append", default=[], help="only these event types")
    events.add_argument("--follow", action="store_true", help="keep printing new events as JSON lines")


def run(args, call_service, socket):
    """Run a command from this module. Returns False for commands that persona.py handles."""
    action = args.action
    hub_state = STATE_DIR
    if action == "status":
        result = {"service": call_service(socket, {"method": "service_status"})}
        if args.memory:
            result["browser"] = call_service(socket, {"method": "browser_metrics"})
        try:
            result["hub"] = hub_request("/api/agent")
        except ValueError as error:
            result["hub"] = {"error": str(error)}
        show(result)
    elif action == "reset-storage":
        if not args.yes:
            raise ValueError("reset_storage_needs_--yes")
        show(call_service(socket, {"method": "storage_reset"}))
    elif action == "contacts":
        scope = call_service(socket, {"method": "account"})["scope"]
        show(call_service(socket, {"method": "contact_requests", "limit": args.limit, "scope": scope}))
    elif action == "inbox":
        query = {"feed": args.feed, "filter": args.filter, **({"box": args.box} if args.box else {})}
        show(hub_request("/api/chats", query=query))
    elif action == "recent":
        target = args.chat or args.target
        if not target:
            raise ValueError("chat_required: pass a chat ID or name via --chat or positional argument")
        count = max(1, min(int(args.count), 200))
        result = hub_request("/api/analyses/recent-messages", query={"chat": target, "count": count})
        if args.text:
            print_recent_transcript(result)
        else:
            show(result)
    elif action == "ask":
        question = (args.question_opt or args.question or "").strip()
        if not question:
            raise ValueError("question_required: pass your question as a positional argument or -q")
        count = max(1, min(int(args.count), 200))
        body = {
            "chat": args.chat,
            "message": question,
            "count": count,
            "want_reply": not args.no_reply,
            "refresh_context": bool(args.refresh_context),
            **({"session_id": args.session} if args.session else {}),
        }
        result = hub_request("/api/agent-chat/send", body)
        if args.text:
            print_ask_result(result)
        else:
            show(result)
    elif action in ("pin", "unpin"):
        show(hub_request("/api/pin", {"chat": args.chat, "pinned": action == "pin"}))
    elif action in ("mute", "unmute"):
        show(hub_request("/api/mute", {"chat": args.chat, "muted": action == "mute"}))
    elif action == "analyze":
        if args.queued:
            show(hub_request("/api/analyses/flush", {"chat": args.chat}))
        elif args.since:
            body = {"chat": args.chat, "skip_analyzed": not args.include_analyzed}
            if args.since in ("today", "yesterday", "3d", "7d") and not args.until:
                body["preset"] = args.since
            else:
                body["start_date"] = args.since
                if args.until:
                    body["end_date"] = args.until
            job = hub_request("/api/analyses/backfill", body)
            while job and job.get("state") in ("fetching", "analyzing"):
                time.sleep(1)
                job = hub_request("/api/analyses/backfill", query={"chat": args.chat}).get("job")
            show(job)
        else:
            show(hub_request("/api/analyze", {"chat": args.chat, "messages": args.message}))
    elif action == "analyses":
        chat = {"chat": args.chat} if args.chat is not None else {}
        if args.clear:
            show(hub_request("/api/analyses/clear", chat))
        else:
            show(hub_request("/api/analyses", query={"limit": args.limit, **chat}))
    elif action == "graph":
        database = args.db.expanduser() if args.db else resolve_graph_database(args.state_dir or hub_state, args.chat)
        graph = build_cluster_graph(database, args.chat, range_kind=args.range_kind, date=args.date)
        graph["chat"] = cached_graph_chat(database, args.chat)
        if args.output:
            output = args.output.expanduser()
            if output.resolve() == database.resolve():
                raise ValueError("graph_output_matches_database")
            avatars = cached_avatars(database.parent / "media.sqlite3", graph)
            with private_file(output, render_graph_html(graph, avatars).encode()) as staged:
                staged.replace(output)
        show(graph if args.json or not args.output else {"output": str(output), "stats": graph["stats"]})
    elif action == "agent":
        run_agent(args, hub_state)
    elif action == "webhooks":
        run_webhooks(args, Webhooks(hub_state / "webhooks.sqlite3"))
    elif action == "events":
        after = args.after
        while True:
            query = {"after": after, "limit": args.limit, **({"type": args.type} if args.type else {})}
            batch = hub_request("/api/hub-events", query=query)["events"]
            for event in batch:
                print(json.dumps(event, ensure_ascii=False), flush=True)
                after = event["seq"]
            if not args.follow:
                break
            time.sleep(2)
    else:
        return False
    return True


def run_agent(args, state):
    path = state / "agent.json"
    if args.agent_action == "show":
        config = load_config(path)
        try:
            hub = hub_request("/api/agent")["agent"]
        except ValueError as error:
            hub = {"error": str(error)}
        show({"config": config, "config_file": str(path), "hub": hub})
    elif args.agent_action == "prompt":
        print(prompt_text(load_config(path)))
    elif args.agent_action == "set":
        config = load_config(path)
        strategy = {field: getattr(args, field) for field in (*DEBOUNCE_FIELDS, "context_messages", "min_messages")
                    if getattr(args, field) is not None}
        if args.bypass_min_for_direct is not None:
            strategy["bypass_min_for_direct"] = args.bypass_min_for_direct == "on"
        changes, provider = validate_config_changes(strategy, config), {}
        if args.provider:
            if args.provider not in config["providers"]:
                raise ValueError("unknown_agent_provider: add it under providers in " + str(path))
            changes["provider"] = args.provider
        name = changes.get("provider", config["provider"])
        for field, value in (("model", args.model), ("base_url", args.base_url), ("effort", args.effort)):
            if value is not None:
                provider[field] = value
        if provider:
            changes["providers"] = {name: provider}
        if args.prompt_file is not None:
            changes["prompt_file"] = None if args.prompt_file == "default" else args.prompt_file
        if args.max_per_hour is not None:
            changes["max_per_hour"] = max(1, args.max_per_hour)
        for flag in ("enabled", "include_bots", "include_muted"):
            value = getattr(args, flag)
            if value is not None:
                changes[flag] = value == "on"
        show(save_config(changes, path))
    elif args.agent_action == "test":
        try:
            show(test_run(load_config(path), args.text))
        except AnalysisError as error:
            raise ValueError(f"{error}{': ' + error.detail if error.detail else ''}") from error


def run_webhooks(args, hooks):
    action = args.webhook_action
    if action == "list":
        show(hooks.hooks())
    elif action == "events":
        show(EVENT_TYPES)
    elif action == "add":
        events = [event.strip() for event in args.events.split(",") if event.strip()]
        hook = hooks.add(args.url, events, args.description)
        print("Save the secret now; it is not shown again.", file=sys.stderr)
        show(hook)
    elif action == "remove":
        hooks.remove(args.id)
        show({"removed": args.id})
    elif action in ("enable", "disable"):
        hooks.set_enabled(args.id, action == "enable")
        show({"id": args.id, "enabled": action == "enable"})
    elif action == "test":
        if not any(hook["id"] == args.id for hook in hooks.hooks()):
            raise ValueError("unknown_webhook")
        event = {"id": f"webhook.test/{uuid4().hex}", "type": "webhook.test", "created_at": time.time_ns() // 1_000_000,
                 "account": None, "data": {"message": "Persona webhook test"}}
        hooks.emit(event, only=args.id)
        show({"queued": event["id"], "note": "the running hub delivers it within a few seconds; see webhooks deliveries"})
    elif action == "deliveries":
        show(hooks.deliveries(args.limit, args.id))


def format_timestamp(value):
    if value is None:
        return ""
    stamp = value / 1000 if value > 10_000_000_000 else value
    return datetime.fromtimestamp(stamp).strftime("%m-%d %H:%M")


def print_recent_transcript(data):
    chat = data.get("chat") or {}
    messages = data.get("messages") or []
    print(f"会话：{chat.get('name') or chat.get('id') or '未知'}（ID: {chat.get('id') or '?'}，共 {len(messages)} 条）")
    print("-" * 60)
    for index, row in enumerate(messages, 1):
        when = format_timestamp(row.get("time"))
        author = row.get("author") or ("我" if row.get("direction") == "sent" else "群成员")
        text = (row.get("text") or "").strip()
        if not text and row.get("card"):
            card = row["card"]
            text = f"[{card.get('label') or '卡片'}] {card.get('title') or card.get('summary') or ''}".strip()
        text = text or "[非文本消息]"
        print(f"#{index} [{when}] {author}: {text}")


def print_ask_result(data):
    session = data.get("session") or {}
    turn = data.get("turn") or {}
    print(f"会话：{session.get('chat_name') or session.get('chat')} | 对话 ID：{session.get('id')} | 参考消息：{session.get('message_count')} 条")
    print("-" * 60)
    print(turn.get("answer") or "（无正文输出）")
    points = turn.get("key_points") or []
    if points:
        print("\n核心要点：")
        for point in points:
            print(f"- {point}")
    if turn.get("suggested_reply"):
        print("\n建议群回复：")
        print(turn["suggested_reply"])
        if turn.get("reply_note"):
            print(f"（备注：{turn['reply_note']}）")
