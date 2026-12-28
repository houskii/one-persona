"""One approved operation per process. The im-shadow SDK owns transport and credentials."""
import json
import sys

def main():
    payload = json.load(sys.stdin)
    sys.path.insert(0, sys.argv[1])
    from lark_shadow.actions import ActionContext
    context = ActionContext(cookie_path=sys.argv[2], timeout=8)
    action = payload["action"]
    chat = payload["chat"]
    if action == "mark_read":
        response = context.mark_read(chat=chat, position=payload["position"])
    elif action == "reply_message":
        response = context.reply(chat=chat, message_id=payload["parent"], root_id=payload["root"],
                                 text=payload["text"], request_id=payload["request"])
    elif action == "send_message":
        response = context.send(chat=chat, text=payload["text"], request_id=payload["request"])
    elif action == "react":
        response = context.react(message_id=payload["parent"], reaction_type=payload["emoji"])
    else:
        raise ValueError("unknown operation")
    # The driver returns acceptance only. Read-back belongs to the read driver.
    print("accepted" if response.get("ok") is True and response.get("http_status") == 200 else "rejected")

if __name__ == "__main__":
    main()
