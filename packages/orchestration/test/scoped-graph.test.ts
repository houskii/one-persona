import {it,expect} from "vitest";
import {AgentPool, analyzeGraph, buildScopedGraph, scopedMessages} from "../src/index.js";
import {InMemoryGateway, makeMessage, makeMessageEvent} from "./helpers.js";

const m = (id:string, chat:string, text:string, timestampMs=50) => makeMessage({
  sourceId:"demo", nativeId:id, conversationNativeId:chat, text, timestampMs, sender:{id:"shared",name:"A"},
});
it("counts only the selected chat and range even when the speaker and topic overlap",async()=>{
  const client = new InMemoryGateway();
  const a = m("1","a","alpha release");
  a.sender.avatar_ref="img_demo";
  const rows=[a,m("2","a","alpha"),m("3","b","alpha unrelated"),m("4","a","outside",100)];
  client.messages.set(a.conversation_urn, [...rows,a]);
  for (const message of rows) client.appendEvent(makeMessageEvent({message,eventId:message.native_id,sourceId:"demo"}));
  const scope={since:50,until:100,conversation:a.conversation_urn};
  const {messages} = await scopedMessages(client,scope);
  const graph=buildScopedGraph(messages);
  expect(graph.messageCount).toBe(2);
  expect(graph.nodes.map(n=>n.label)).not.toContain("unrelated");
  expect(graph.nodes.find(n=>n.kind==="person")).toMatchObject({avatar:"img_demo",weight:2});
  expect(graph.edges.find(e=>e.to==="topic:alpha")?.weight).toBe(2);
  expect((await scopedMessages(client,{since:50,until:100})).messages).toHaveLength(3);
  expect((await scopedMessages(client,{...scope,source:"other"})).messages).toHaveLength(0);
});
it("uses Agent assignments, rejects invented indices and counts duplicate assignments once",async()=>{
  const pool = new AgentPool({registerBuiltinCli:false,adapters:[{
    id:"topic",kind:"http",descriptor:{id:"topic",label:"topic",kind:"http",implemented:true},
    async isAvailable(){return true;},
    async run(){return {agentId:"topic",runId:"test",status:"completed",elapsedMs:1,outputBytes:50,
      output:JSON.stringify({topics:[{title:"部署时间",messages:[0,0,1,45]}]})};},
  }]});
  try {
    const graph=await analyzeGraph(pool,"topic",[m("1","a","alpha"),m("2","a","beta")]);
    expect(graph.assigned).toBe(2);
    expect(graph.nodes.find(n=>n.kind==="topic")).toMatchObject({label:"部署时间",weight:2});
    expect(graph.edges[0]?.weight).toBe(2);
  } finally {await pool.shutdown();}
});
