import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { shadowRequest } from "../src/im-shadow-action.js";
import { createCookieWriteRuntime } from "../src/plugin.js";

const args = {
  conversation_urn: "op://lark/conversation/100",
  reply_to_message_urn: "op://lark/message/103",
  root_message_urn: "op://lark/message/101",
  text: "周五发布",
};
const reply = {name:"reply_message", args, approval_id:"test", idempotency_key:"only-once"};

describe("im-shadow local adapter", () => {
  it("requires approval and explicit read intent and rejects cross-source ids", () => {
    expect(() => shadowRequest({...reply,approval_id:""})).toThrow();
    expect(() => shadowRequest({...reply,name:"mark_read",args:{...args,position:5}})).toThrow();
    expect(() => shadowRequest({...reply,args:{...args,root_message_urn:"op://wechat/message/101"}})).toThrow();
    expect(createCookieWriteRuntime().listActions().some(a=>a.name==="mark_read")).toBe(false);
  });

  it("passes the correct parent and root to the SDK and sends only the requested read position", async () => {
    const dir = mkdtempSync(join(tmpdir(),"shadow-test-"));
    try {
      const sdk = join(dir,"lark_shadow");
      mkdirSync(sdk);
      writeFileSync(join(sdk,"__init__.py"),"");
      writeFileSync(join(sdk,"actions.py"), `
class ActionContext:
    def __init__(self, cookie_path, timeout):
        assert cookie_path == "stub-only"
    def reply(self, chat, message_id, root_id, text, request_id):
        assert (chat,message_id,root_id,text,request_id) == ("100","103","101","周五发布","only-once")
        return {"http_status":200, "ok":True}
    def mark_read(self, chat, position):
        assert (chat,position) == ("100",5)
        return {"http_status":200, "ok":True}
`);
      const driver = createCookieWriteRuntime({config:{
        cookie_path:"stub-only", im_shadow_python:"python3", im_shadow_module_dir:dir,
      }});
      expect(driver.listActions().some(a=>a.name==="mark_read")).toBe(true);
      await expect(driver.executeAction(reply)).resolves.toMatchObject({outcome:"accepted"});
      await expect(driver.executeAction({...reply,name:"mark_read",idempotency_key:"read-once",
        args:{conversation_urn:args.conversation_urn,manual:true,position:5}})).resolves.toMatchObject({outcome:"accepted"});
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
});
