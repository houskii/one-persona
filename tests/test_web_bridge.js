const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const test = require("node:test");
const {runInNewContext} = require("node:vm");

const source = readFileSync(join(__dirname, "..", "src", "one_persona", "plugins", "lark_web", "js", "web_bridge.js"), "utf8");
const attachmentSource = readFileSync(join(__dirname, "..", "src", "one_persona", "plugins", "lark_web", "js", "attachment_bridge.js"), "utf8");
const dashboardHtml = readFileSync(join(__dirname, "..", "web", "index.html"), "utf8");
const dashboardJs = readFileSync(join(__dirname, "..", "web", "src", "legacy_app.js"), "utf8");
const dashboardBundle = dashboardHtml + "\n" + dashboardJs;
const runtimeGlobal = source.match(/const chunks = globalThis\.(\w+);/)[1];
const origin = "https://example.test";

test("dashboard exposes a fractional max-wait setting and the new batching defaults", () => {
  const html = dashboardBundle;
  assert.match(html, /id="setting-max_wait_seconds" type="number" min="0" max="86400" step="any"/);
  const script = html.slice(html.indexOf("const DEFAULT_DEMO_PROMPT"), html.indexOf("const PROVIDER_FIELDS"));
  const {defaults, numbers} = runInNewContext(script + "\n({defaults: DEMO_SETTINGS, numbers: SETTINGS_NUMBERS})");
  assert.equal(defaults.debounce_seconds, 600);
  assert.equal(defaults.max_wait_seconds, 1800);
  assert.equal(defaults.max_batch_messages, 100);
  assert.equal(defaults.min_messages, 1);
  assert.equal(defaults.decay_step_messages, 0);
  assert.ok(numbers.includes("max_wait_seconds"));
});

test("dashboard graph tracks total tagged messages alongside filtered counts", () => {
  const html = dashboardBundle;
  const script = html.slice(html.indexOf("const CASUAL_GRAPH_KEYS"), html.indexOf("function renderAnalysisGraph("));
  const filter = runInNewContext(script + "\nfilterClusterGraph");
  const data = {
    topics: [
      {id: "release", topic_key: "release", message_count: 8},
      {id: "test", topic_key: "testing", message_count: 7},
      {id: "casual", topic_key: "日常闲聊", message_count: 5},
    ],
    people: [],
    edges: [],
    stats: {topic_count: 3, tagged_messages: 12},
  };
  const filtered = filter(data, {limit: 1, focus: {topic_key: "testing"}});
  assert.equal(filtered.topics[0].id, "test");
  assert.equal(filtered.stats.topic_count, 1);
  assert.equal(filtered.stats.total_topic_count, 3);
  assert.equal(filtered.stats.tagged_messages, 7);
  assert.equal(filtered.stats.total_tagged_messages, 12);
  assert.equal(filtered.stats.hidden_tagged_messages, 5);
  const overlapping = filter(data).stats;
  assert.equal(overlapping.topic_count, 2);
  assert.equal(overlapping.tagged_messages, 12);
  assert.equal(overlapping.hidden_tagged_messages, 0);
  const unfiltered = filter(data, {limit: 0, hideCasual: false}).stats;
  assert.equal(unfiltered.tagged_messages, unfiltered.total_tagged_messages);
  assert.equal(unfiltered.topic_count, unfiltered.total_topic_count);
  assert.equal(unfiltered.hidden_tagged_messages, 0);
});

test("voice messages list their audio attachment and declared size", async () => {
  const bridge = runInNewContext(attachmentSource);
  const message = {type: 7, content: {key: "voice-resource", size: "6901"}};
  const reply = await bridge({method: "attachments", chat: "7", message: "12"}, {
    enums: {IRZ: {AUDIO: 7}},
    readChatMessageEntities: async () => ({message}),
    forwardPath: entry => [{message: entry}],
    scope: () => origin + "/42",
  });
  assert.equal(reply.attachments.length, 1);
  assert.equal(reply.attachments[0].kind, "audio");
  assert.equal(reply.attachments[0].declared_size, 6901);
});

async function readForwardedAttachment(events, fetch) {
  const requests = {C4R: "1|DOWNLOAD_FILE", bb3: "2|PUSH_DOWNLOAD_FILE"};
  const listeners = new Set();
  const modules = {
    103990: {$X: {File: {Download: 1}}},
    106774: {sA: value => value},
    248826: {VA: () => ({isAllow: true})},
    371033: {p: {FILE: 1}},
    44083: {Z: () => [true]},
    592050: {a_: async () => ({canDownload: true})},
    618588: {X: {checkAuthority: async () => ({effect: "PERMIT"})}},
    619737: {F4: {DOWNLOAD: 1}, oT: {DOWNLOAD_FAIL: 9, DOWNLOAD_SUCCESS: 11}},
    730607: {EntityOperate: {IMFileDownload: 1}, Effect: {Permit: "PERMIT"}},
    770299: {$x: 1},
    973848: {
      on(command, callback) {
        assert.equal(command, requests.bb3);
        listeners.add(callback);
      },
      AU(command, callback) {
        assert.equal(command, requests.bb3);
        listeners.delete(callback);
      },
    },
  };
  const load = id => modules[id];
  load.m = modules;
  const outer = {id: "12", type: 11};
  const file = {id: "80", type: 3, sourceId: outer.id, sourceType: 2, content: {key: "attachment-key"}};
  const chat = {id: "7", type: 2};
  const bridge = runInNewContext(attachmentSource, {
    AbortController, URL, btoa, clearTimeout, setTimeout, location: {origin}, crypto: {randomUUID}, fetch,
  });
  const dependencies = {
    load, commands: requests, scope: () => origin + "/42",
    enums: {IRZ: {FILE: 3}, LnT: {DLP_IN_PROGRESS: 1, DLP_BLOCK: 2}, wXD: {DOWNLOAD: 1},
            WNC: {MESSAGE: 1}, ly9: {TYPE_FROM_MERGEFORWARD: 2}},
    getChat: async () => chat,
    readChatMessageEntities: async () => ({entity: {}, message: outer}),
    forwardPath: () => [{message: outer}, {message: file, forward: {originChat: chat}}],
    call: async (command, payload) => {
      assert.equal(command, requests.C4R);
      assert.equal(payload.sourceId, outer.id);
      const identity = {key: payload.key, messageId: payload.messageId, sourceType: payload.sourceType, isCache: true};
      setImmediate(() => {
        for (const event of events) {
          for (const listener of listeners) listener({...identity, ...event});
        }
      });
      return {path: ""};
    },
  };
  const {transfer} = await bridge({method: "attachment_open", chat: "7", message: "12", item: "1", index: 1},
                                  dependencies);
  try {
    await new Promise(resolve => setImmediate(resolve));
    return await bridge({method: "attachment_read", transfer, offset: 0}, dependencies);
  } finally {
    await bridge({method: "attachment_close", transfer}, dependencies);
    assert.equal(listeners.size, 0);
  }
}

test("a forwarded file can use its matching completion when the request returns an empty path", async () => {
  const path = `blob:${origin}/attachment`;
  const result = await readForwardedAttachment([
    {messageId: "81", state: 11, path: `blob:${origin}/unrelated`},
    {state: 11, path},
  ], async url => {
    assert.equal(url, path);
    return {ok: true, blob: async () => new Blob(["file contents"])};
  });
  assert.equal(result.state, "ready");
  assert.equal(Buffer.from(result.chunk, "base64").toString(), "file contents");
});

test("a failed forwarded file reports the completion status without fetching bytes", async () => {
  await assert.rejects(
    readForwardedAttachment([{state: 9, error: {status: 599}}], () => assert.fail("fetch must not run")),
    {message: "attachment_download_failed", code: 599},
  );
});

function bridgeFor(modules, globals = {}) {
  const load = id => modules[id];
  load.m = modules;
  const chunks = [];
  chunks.push = function(register) {
    const length = Array.prototype.push.call(this, register);
    register[2](load);
    return length;
  };
  const bridge = runInNewContext(source, {location: {origin}, TextEncoder, [runtimeGlobal]: chunks, ...globals});
  return async request => JSON.parse(await bridge({scope: origin + "/42", chat: "7", ...request}));
}

function bridgeReply(modules, request, globals = {}) {
  return bridgeFor(modules, globals)(request);
}

async function queryBridge(modules, request, globals = {}) {
  const reply = await bridgeReply(modules, request, globals);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.result;
}

test("feed replay sends the collapsed box selector and returns verified pages before a failure", async () => {
  const cursor = {id: "41", rankTime: "100"};
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES"};
  const calls = [];
  const modules = {
    296233: commands,
    490091: {},
    180529: {lJ: {INBOX: 1, DONE: 11, EXPIRED_FOLD: 26}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      assert.equal(command, commands.xrd);
      calls.push(payload);
      if (calls.length > 1) throw new Error("second page failed");
      return {previews: [{feedId: "31", chatData: {unreadCount: 1}}, {feedId: "32", chatData: {unreadCount: 0}}],
              feedCursor: cursor};
    }},
  };
  const result = await queryBridge(modules, {method: "chats", box: "30", unread: true, pages: 2, limit: 10},
                                   {setTimeout, clearTimeout});
  assert.equal(result.feed, "inbox");
  assert.equal(result.box, "30");
  assert.deepEqual(result.chats.map(row => row.id), ["31"]);
  assert.deepEqual(result.next_cursor, cursor);
  assert.deepEqual(result.cursors, [cursor]);
  assert.equal(calls[0].boxId, "30");
  assert.equal(calls[0].filter, 1);
  assert.deepEqual({...calls[1].feedCursor}, cursor);
});

test("conversation-scoped feed discovery keeps matching discussion references and box navigation", async () => {
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES"};
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async () => ({previews: [
      {feedId: "20", boxData: {}},
      {feedId: "7", chatData: {unreadCount: 1}},
      {feedId: "80", threadData: {chatId: "7", unreadCount: 0}},
      {feedId: "81", threadData: {chatId: "9", unreadCount: 1}},
    ]})},
  };
  const result = await queryBridge(modules, {method: "chats", thread_chat: "7", include_threads: true, limit: 50});
  assert.deepEqual(result.chats, []);
  assert.deepEqual(result.thread_refs, [{chat: "7", thread: "80"}]);
  assert.deepEqual(result.box_ids, ["20"]);
  assert.equal(result.next_cursor, null);
});

async function readHistoryMissingEntity(overrides = {}) {
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", R8F: "3|MGET_MESSAGES"};
  const matching = {id: "18", chatId: "7", position: 4, threadId: "20", content: {text: "verified"}};
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 3}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.zSv) {
        return {dataComplete: true, messageItems: [{itemId: "18", position: 4}], entity: {messages: {}}};
      }
      assert.equal(command, commands.R8F);
      assert.deepEqual(Array.from(payload.messageIds), ["18"]);
      return {entity: {messages: {18: {...matching, ...overrides}}}};
    }},
  };
  return queryBridge(modules, {method: "messages", before: 5, include_threads: true, limit: 1});
}

test("ordinary history reads a missing message by ID and recovers its discussion reference", async () => {
  const result = await readHistoryMissingEntity();
  assert.equal(result.data_complete, true);
  assert.deepEqual(result.items[0].message.content, {text: "verified"});
  assert.deepEqual(result.thread_ids, ["20"]);
});

test("ordinary history rejects a fallback entity from another chat or position", async () => {
  for (const fields of [{chatId: "8"}, {position: 3}]) {
    const result = await readHistoryMissingEntity(fields);
    assert.equal(result.data_complete, false);
    assert.equal(result.positions_complete, true);
    assert.deepEqual(result.missing_message_ids, ["18"]);
    assert.equal(result.items[0].message, null);
    assert.deepEqual(result.thread_ids, []);
  }
});

test("an individual message read checks that its account stayed the same", async () => {
  let user = "42";
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", R8F: "3|MGET_MESSAGES"};
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => user}},
    973848: {px: async command => {
      assert.equal(command, commands.R8F);
      user = "43";
      return {entity: {messages: {12: {id: "12", chatId: "7", content: {text: "private message"}}}}};
    }},
  };
  await assert.rejects(queryBridge(modules, {method: "message", id: "12"}), /messenger_account_changed/);
});

async function readEmptyHistory({before = 1, missing = []} = {}) {
  const chat = {id: "7", firstMessagePosition: -1, lastMessagePosition: 10, lastVisibleMessagePosition: 10};
  const response = {dataComplete: true, messageItems: [], invalidPositions: [0], missingPositions: missing};
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS"};
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 2}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async command => {
      if (command === commands.zSv) return response;
      assert.equal(command, commands.chats);
      return {entity: {chats: {7: chat}}};
    }},
  };
  return queryBridge(modules, {method: "messages", before, limit: 20});
}

test("an explicitly unavailable first slot can end history when metadata has no start", async () => {
  const result = await readEmptyHistory();
  assert.equal(result.data_complete, true);
  assert.equal(result.history_end_verified, true);
  assert.deepEqual(result.invalid_positions, [0]);
});

test("an earlier slot with no evidence leaves the empty page incomplete", async () => {
  const result = await readEmptyHistory({before: 2});
  assert.equal(result.data_complete, false);
  assert.equal(result.history_end_verified, undefined);
});

test("a conflicting missing position keeps the empty page incomplete", async () => {
  const result = await readEmptyHistory({missing: [0]});
  assert.equal(result.data_complete, false);
  assert.equal(result.history_end_verified, undefined);
});

test("an empty newest page distinguishes explicit access denial from a temporary failure", async () => {
  const chat = {id: "7", firstMessagePosition: -1, lastMessagePosition: 4, lastVisibleMessageId: "12"};
  const response = {dataComplete: true, messageItems: [], invalidPositions: [], missingPositions: []};
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS",
    ysT: "4|GET_MESSAGE_IDS_BY_POSITION"};
  const calls = [];
  let code = 4008;
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {FIRST_SCREEN: 1, PREVIOUS_PAGE: 2}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.chats) return {entity: {chats: {7: chat}}};
      if (command === commands.zSv) {
        calls.push([payload.scene, payload.position]);
        return response;
      }
      assert.equal(command, commands.ysT);
      calls.push({...payload});
      throw {status: 602, data: {code}};
    }},
  };
  const request = {method: "messages", before: null, limit: 1};
  const rejected = await bridgeReply(modules, request);
  assert.deepEqual(rejected, {ok: false, error: "messenger_history_access_denied", code: 4008});
  assert.deepEqual(calls, [[1, 4], [2, 5], {chatId: "7", startPosition: 4, count: 1}]);

  code = 100000;
  const result = await queryBridge(modules, request);
  assert.equal(result.data_complete, false);
  assert.equal(result.head_verified, false);
  assert.deepEqual(result.items, []);
});

async function readTopicCatalogue({rows = [8, 5], invalid = [], recovered = [], unavailable = [], before = null}) {
  const topic = position => ({id: String(100 + position), position, rootMessageId: String(200 + position),
                              channel: {id: "7", type: 1}});
  const entities = positions => Object.fromEntries(positions.map(position => {
    const row = topic(position);
    return [row.id, row];
  }));
  const head = topic(8);
  const chat = {id: "7", chatMode: 3, lastVisibleThreadId: head.id, lastVisibleThreadPosition: head.position};
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS",
    h4w: "4|GET_CHANNEL_THREADS", EX1: "5|GET_THREADS_BY_POSITIONS", USo: "6|MGET_THREADS", J2S: "7|GET_FEED_CARDS_BY_IDS",
  };
  const modules = {
    296233: commands,
    490091: {yDl: {THREAD: 3}, RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 2}, lDc: {TRY_LOCAL: 1}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, request) => {
      if (command === commands.chats) return {entity: {chats: {7: chat}}};
      if (command === commands.USo) return {entity: {threads: {[head.id]: head}}};
      if (command === commands.J2S) return {entityPreviews: {}};
      if (command === commands.h4w) {
        return {dataComplete: true, threadItems: rows.map(position => ({position, itemId: topic(position).id})),
                entity: {threads: entities(rows)}, invalidPositions: invalid};
      }
      assert.equal(command, commands.EX1);
      return {entity: {threads: entities(recovered.filter(pos => request.positions.includes(pos)))},
              invalidPositions: unavailable.filter(pos => request.positions.includes(pos))};
    }},
  };
  return queryBridge(modules, {method: "threads", before, limit: 5});
}

test("a topic missing from the channel list is recovered from the same numbered range", async () => {
  const page = await readTopicCatalogue({recovered: [8, 7, 5], unavailable: [6, 4]});
  assert.equal(page.data_complete, true);
  assert.deepEqual(page.items.map(item => item.position), [8, 7, 5]);
  assert.deepEqual(page.invalid_positions, [6, 4]);
  assert.equal(page.next_before, 4);
});

test("a topic gap stays incomplete even when the channel advertises a complete page", async () => {
  const page = await readTopicCatalogue({recovered: [8, 5], unavailable: [4]});
  assert.equal(page.data_complete, false);
  assert.equal(page.unexplained_positions, 2);
  assert.deepEqual(page.items.map(item => item.position), [8, 5]);
});

test("an empty topic page needs evidence for all remaining positions", async () => {
  const missing = await readTopicCatalogue({before: 4, rows: []});
  assert.equal(missing.data_complete, false);
  assert.equal(missing.unexplained_positions, 4);
  const covered = await readTopicCatalogue({before: 4, rows: [], invalid: [0, 1, 2, 3]});
  assert.equal(covered.data_complete, true);
  assert.equal(covered.next_before, null);
});

async function readChatWithoutThreadHead(request, {position = 0, response = {}, error, chatFields = {}} = {}) {
  const chat = {id: "7", chatMode: 3, lastVisibleThreadPosition: position, lastThreadPosition: position, ...chatFields};
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS",
    h4w: "4|GET_CHANNEL_THREADS", EX1: "5|GET_THREADS_BY_POSITIONS", J2S: "6|GET_FEED_CARDS_BY_IDS",
  };
  const modules = {
    296233: commands,
    490091: {yDl: {THREAD: 3}, RgN: {SYNC_SERVER_DATA: 1}, YGr: {CHAT: 1}, lDc: {TRY_LOCAL: 1}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, args) => {
      if (command === commands.chats) return {entity: {chats: {7: chat}}};
      if (command === commands.J2S) return {entityPreviews: {}};
      assert.equal(position, 0);
      assert.equal(command, commands.EX1);
      assert.deepEqual(Array.from(args.positions), [0]);
      if (error) throw error;
      return response;
    }},
  };
  return bridgeReply(modules, {before: null, limit: 1, ...request});
}

test("a topic group without a head ID checks access in slot zero", async () => {
  const error = {status: 602, code: 0, data: {code: 4040}};
  for (const by_position of [false, true]) {
    const result = await readChatWithoutThreadHead({method: "threads", by_position}, {error});
    assert.deepEqual(result, {ok: false, error: "messenger_history_access_denied", code: 4040});
  }
  const {result: {heads}} = await readChatWithoutThreadHead({method: "thread_heads", ids: ["7"]}, {error});
  assert.deepEqual([heads[0].id, heads[0].position, heads[0].history_mode], [null, 0, "threads"]);
});

test("slot zero requires a scoped topic or an explicit unavailable position", async () => {
  const request = {method: "threads"};
  const {result: unknown} = await readChatWithoutThreadHead(request);
  assert.equal(unknown.data_complete, false);
  assert.deepEqual(unknown.missing_positions, [0]);

  const topic = {id: "70", rootMessageId: "80", position: 0, channel: {id: "7", type: 1}};
  const {result: visible} = await readChatWithoutThreadHead(request, {response: {entity: {threads: {70: topic}}}});
  assert.equal(visible.data_complete, true);
  assert.equal(visible.head_verified, true);
  assert.deepEqual(visible.items.map(item => item.id), ["70"]);

  const {result: unavailable} = await readChatWithoutThreadHead(request, {response: {invalidPositions: [0]}});
  assert.equal(unavailable.data_complete, true);
  assert.deepEqual(unavailable.invalid_positions, [0]);
  assert.equal(unavailable.history_max_position, 0);

  const {result: empty} = await readChatWithoutThreadHead(request, {position: -1});
  assert.equal(empty.history_end_verified, true);
  assert.equal(empty.history_max_position, -1);
});

test("an ordinary chat with zero discussion head fields can still have numbered discussions", async () => {
  const discussion = {id: "70", rootMessageId: "80", position: 0, channel: {id: "7", type: 1}};
  const options = {
    chatFields: {chatMode: 1, lastVisibleMessageId: "90", lastVisibleMessagePosition: 10},
    response: {entity: {threads: {70: discussion}}},
  };
  const {result: {heads: [head]}} = await readChatWithoutThreadHead({method: "thread_heads", ids: ["7"]}, options);
  assert.deepEqual([head.id, head.position, head.last_message_id, head.last_message_position], [null, null, "90", 10]);

  const request = {method: "threads", by_position: true};
  const unbounded = await readChatWithoutThreadHead(request, options);
  assert.equal(unbounded.error, "messenger_thread_head_unavailable");
  for (const range of [{before: 1}, {positions: [0]}]) {
    const {result: page} = await readChatWithoutThreadHead({...request, ...range}, options);
    assert.equal(page.data_complete, true);
    assert.equal(page.head_verified, null);
    assert.deepEqual(page.items.map(row => row.id), ["70"]);
  }

  const {result: empty} = await readChatWithoutThreadHead(request, {
    chatFields: {chatMode: 1, firstMessagePosition: -1, lastMessagePosition: -1, lastVisibleMessagePosition: -1},
  });
  assert.equal(empty.head_verified, true);
  assert.deepEqual(empty.items, []);
});

test("an empty history batch requires both empty metadata and an empty complete history page", async () => {
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS"};
  const ids = ["7", "8", "9", "10", "11", "12", "13", "14"];
  const chats = Object.fromEntries(ids.map(id => [id, {id, chatMode: 1, firstMessagePosition: -1,
    lastMessagePosition: -1, lastVisibleMessagePosition: -1, lastThreadPosition: 0, lastVisibleThreadPosition: 0}]));
  chats[8].lastMessagePosition = 0;
  chats[9].chatMode = 3;
  chats[10].lastVisibleThreadId = "70";
  const lookedUp = [];
  let running = 0;
  let peak = 0;
  const modules = {
    296233: commands,
    490091: {yDl: {THREAD: 3}, RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 2}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.chats) return {entity: {chats}};
      assert.equal(command, commands.zSv);
      assert.equal(payload.subscribChatEvent, false);
      assert.equal(payload.position, 1);
      lookedUp.push(payload.chatId);
      running++;
      peak = Math.max(peak, running);
      await Promise.resolve();
      running--;
      if (payload.chatId === "11") throw {code: 4008};
      if (payload.chatId === "12") return {messageItems: [], dataComplete: false};
      if (payload.chatId === "13") return {messageItems: [], dataComplete: true, missingPositions: [0]};
      if (payload.chatId === "14") return {messageItems: [{itemId: "99", position: 0}], dataComplete: true};
      return {messageItems: [], dataComplete: true};
    }},
  };
  const {pages} = await queryBridge(modules, {method: "archive_empty_histories", ids, jobs: 2});
  assert.deepEqual(lookedUp, ["7", "11", "12", "13", "14"]);
  assert.equal(peak, 2);
  assert.deepEqual(pages.map(page => [page.chat_id, page.data_complete, page.head_verified, page.thread_head_position]),
                   [["7", true, true, -1]]);
  assert.deepEqual(pages[0].items, []);
  assert.deepEqual(pages[0].thread_ids, []);
});

test("an archive batch preserves each chat's first page and skips unverifiable chats", async () => {
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS",
    R8F: "4|MGET_MESSAGES"};
  const ids = ["7", "8", "9", "10", "11", "12"];
  const chats = Object.fromEntries(ids.map(id => [id, {id, chatMode: 1, firstMessagePosition: 0,
    lastMessagePosition: 0, lastVisibleMessagePosition: 0}]));
  Object.assign(chats[7], {lastMessagePosition: 2, lastVisibleMessagePosition: 2,
    lastVisibleThreadId: "70", lastVisibleThreadPosition: 0});
  chats[9].chatMode = 3;
  chats[11].lastVisibleMessagePosition = 1;
  chats[12].id = "19";
  const firstContent = {text: "7.2"};
  const lookedUp = [];
  let metadataRequests = 0;
  const modules = {
    296233: commands,
    490091: {yDl: {THREAD: 3}, RgN: {SYNC_SERVER_DATA: 1}, _8F: {FIRST_SCREEN: 1, PREVIOUS_PAGE: 2}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.chats) {
        metadataRequests++;
        assert.deepEqual([...payload.chatIds], ids);
        return {entity: {chats}};
      }
      if (command === commands.R8F) {
        return {entity: {messages: {101: {id: "101", chatId: "7", position: 0}}}};
      }
      assert.equal(command, commands.zSv);
      assert.equal(payload.subscribChatEvent, false);
      assert.equal(payload.count, 2);
      const {chatId, scene} = payload;
      lookedUp.push([chatId, scene]);
      if (chatId === "10") firstContent.text = "updated in SDK cache";
      const positions = chatId === "7" ? [2, 1] : [0];
      const messages = positions.map(position => ({id: String(Number(chatId) * 10 + position + 1),
        chatId: chatId === "10" ? "7" : chatId, position,
        threadId: chatId === "7" && position === 2 ? "70" : null,
        content: chatId === "7" && position === 2 ? firstContent : {text: `${chatId}.${position}`}}));
      return {messageItems: messages.map(message => ({itemId: message.id, position: message.position})),
        dataComplete: true, entity: {messages: Object.fromEntries(messages.map(message => [message.id, message]))}};
    }},
  };
  const {pages} = await queryBridge(modules, {method: "archive_first_histories", ids, jobs: 2, limit: 2});
  assert.equal(metadataRequests, 1);
  assert.deepEqual(lookedUp, [["7", 1], ["8", 1], ["10", 1], ["11", 1], ["11", 2]]);
  assert.deepEqual(pages.map(page => [page.chat_id, page.next_before, page.thread_head_id, page.thread_ids,
    page.items.map(row => [row.position, row.message.content.text])]), [
    ["7", 1, "70", ["70"], [[2, "7.2"], [1, "7.1"]]],
    ["8", null, null, [], [[0, "8.0"]]],
  ]);
});

test("discussion unread counts use positions when there is no usable card count", async () => {
  const base = {rootMessageId: "90", channel: {id: "7", type: 1}, newMessageCount: 0,
    readPosition: -1, lastMessagePosition: 0, lastVisibleMessagePosition: 0,
    readPositionBadgeCount: 0, lastMessagePositionBadgeCount: 1};
  const rows = [
    {...base, id: "70"},
    {...base, id: "71", readPosition: -2, readPositionBadgeCount: -1},
    {...base, id: "72"},
    {...base, id: "73", lastMessagePosition: 1},
  ];
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", USo: "3|MGET_THREADS", J2S: "4|GET_FEED_CARDS_BY_IDS",
  };
  const modules = {
    296233: commands,
    490091: {lDc: {TRY_LOCAL: 1}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async command => {
      if (command === commands.USo) return {entity: {threads: Object.fromEntries(rows.map(row => [row.id, row]))}};
      assert.equal(command, commands.J2S);
      return {entityPreviews: {72: {feedId: "72", threadData: {chatId: "7", unreadCount: 0}}}};
    }},
  };
  const {threads} = await queryBridge(modules, {
    method: "thread_previews", threads: rows.map(row => ({chat: "7", thread: row.id})),
  });
  assert.deepEqual(threads.map(row => [row.unread_count, row.unread_count_by_position, row.unread_count_source]), [
    [1, 1, "read_position"], [2, 2, "read_position"], [0, 1, "feed"], [null, null, null],
  ]);
});

test("ordinary history reuses verified discussion details and fetches the missing ones", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS",
    USo: "4|MGET_THREADS", J2S: "5|GET_FEED_CARDS_BY_IDS",
  };
  const chat = {id: "7", chatMode: 1, lastVisibleMessagePosition: 2};
  const messages = [0, 1, 2].map(position => ({id: String(90 + position), chatId: "7", position,
    threadId: String(70 + position)})).reverse();
  const full = {id: "70", rootMessageId: "90", channel: {id: "7", type: 1}, position: 0, replyCount: 1,
    readPosition: -1, lastMessagePosition: 0, lastVisibleMessageId: "101",
    readPositionBadgeCount: 0, lastMessagePositionBadgeCount: 1};
  const incomplete = {...full, id: "71", position: 1, rootMessageId: "91", readPositionBadgeCount: undefined};
  const foreign = {...full, id: "72", position: 2, rootMessageId: "92", channel: {id: "8", type: 1}};
  const lookups = [];
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {FIRST_SCREEN: 1, PREVIOUS_PAGE: 2}, lDc: {TRY_LOCAL: 1}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.chats) return {entity: {chats: {7: chat}}};
      if (command === commands.zSv) return {
        dataComplete: true,
        messageItems: messages.map(row => ({itemId: row.id, position: row.position})),
        entity: {messages: Object.fromEntries(messages.map(row => [row.id, row])),
                 threads: {70: full, 71: incomplete, 72: foreign}},
      };
      if (command === commands.USo) {
        lookups.push(Array.from(payload.threadIds));
        return {entity: {threads: {71: {...incomplete, readPositionBadgeCount: 0}, 72: foreign}}};
      }
      assert.equal(command, commands.J2S);
      return {entityPreviews: {70: {feedId: "70", threadData: {chatId: "7", unreadCount: 2}}}};
    }},
  };

  const page = await queryBridge(modules, {method: "threads", before: null, limit: 3});
  assert.deepEqual(lookups, [["72", "71"]]);
  assert.deepEqual(page.items.map(row => [row.id, row.unread_count, row.unread_count_source]),
                   [["71", 1, "read_position"], ["70", 2, "feed"]]);
  assert.equal(page.data_complete, false);
});

async function readUnreadDiscussion(request, readPosition = -2) {
  const root = {id: "80", chatId: "7", position: 10, isBadged: true, meRead: true};
  const reply = {id: "81", chatId: "7", threadId: "80", position: 11, threadPosition: 0, isBadged: true};
  const thread = {id: "80", rootMessageId: "80", channel: {id: "7", type: 1},
    readPosition, lastVisibleMessagePosition: 0, lastVisibleMessageId: "81"};
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", USo: "3|MGET_THREADS", A4Z: "4|GET_THREAD_MESSAGES_V2",
  };
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 3}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, args) => {
      if (command === commands.USo) return {entity: {threads: {80: thread}}};
      assert.equal(command, commands.A4Z);
      return {dataComplete: true, messageItems: args.position > 0 ? [{itemId: "81"}] : [],
        entity: {messages: {80: root, 81: reply}}};
    }},
  };
  return queryBridge(modules, {method: "messages", thread: "80", unread: true, limit: 20, before: null, ...request});
}

test("unread discussions use their own read position for the root and can continue at position zero", async () => {
  const whole = await readUnreadDiscussion({});
  assert.deepEqual(whole.items.map(item => [item.id, item.is_root]), [["81", false], ["80", true]]);
  assert.equal(whole.items[1].message.read_by_me, true);
  assert.equal(whole.data_complete, true);

  const first = await readUnreadDiscussion({limit: 1});
  assert.deepEqual(first.items.map(item => item.id), ["81"]);
  assert.equal(first.next_before, 0);
  const oldest = await readUnreadDiscussion({limit: 1, before: first.next_before});
  assert.deepEqual(oldest.items.map(item => item.id), ["80"]);
  assert.equal(oldest.next_before, null);
  assert.equal(oldest.data_complete, true);

  const readRoot = await readUnreadDiscussion({limit: 1}, -1);
  assert.deepEqual(readRoot.items.map(item => item.id), ["81"]);
  assert.equal(readRoot.next_before, null);
  const replies = await readUnreadDiscussion({limit: 1, unread_replies_only: true});
  assert.deepEqual(replies.items.map(item => item.id), ["81"]);
  assert.equal(replies.next_before, null);
});

async function readSparseDiscussion(mode, request = {}) {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", USo: "3|MGET_THREADS", A4Z: "4|GET_THREAD_MESSAGES_V2",
    wlm: "5|GET_THREAD_MESSAGES_BY_POSITIONS",
  };
  const root = {id: "80", chatId: "7", position: 10, isBadged: true};
  const thread = {id: "80", rootMessageId: "80", channel: {id: "7", type: 1},
    readPosition: 3, lastVisibleMessagePosition: 5, lastVisibleMessageId: "86"};
  const replies = [3, 4, 5].map(position => ({id: String(81 + position), chatId: "7", threadId: "80",
    threadPosition: position, position: 10 + position, isBadged: true, content: {text: String(position)}}));
  const indexed = [];
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 3}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, args) => {
      if (command === commands.USo) return {entity: {threads: {80: thread}}};
      if (command === commands.A4Z) {
        if (mode === "denied") throw {code: 4040};
        if (mode === "unavailable") throw {code: 100000};
        const visible = replies.filter(row => row.threadPosition !== 4);
        return {dataComplete: true, messageItems: visible.map(row => ({itemId: row.id, itemType: 2})),
                entity: {messages: Object.fromEntries(visible.map(message => [message.id, message]))}};
      }
      assert.equal(command, commands.wlm);
      assert.equal(args.threadId, "80");
      indexed.push([...args.positions]);
      if (mode === "unavailable") return {entity: {messages: {80: root}}, invalidPositions: ["1", 2]};
      const messages = Object.fromEntries(replies.map(message => [message.id, message]));
      if (mode === "foreign") messages[85] = {...messages[85], threadId: "90"};
      if (mode === "conflict") {
        delete messages[86];
        messages[96] = {...replies[2], id: "96"};
      }
      return {entity: {messages: {...messages, 80: root}}, invalidPositions: [100]};
    }},
  };
  const reply = await bridgeReply(modules, {method: "messages", thread: "80", limit: 3, before: null, ...request});
  return {reply, indexed};
}

test("a discussion page fills a missing reply by position and filters unread messages", async () => {
  const {reply, indexed} = await readSparseDiscussion("recover", {unread: true});
  assert.equal(reply.ok, true);
  assert.deepEqual(indexed, [[3, 4, 5]]);
  assert.equal(reply.result.data_complete, true);
  assert.equal(reply.result.head_verified, true);
  assert.equal(reply.result.read_position, 3);
  assert.deepEqual(reply.result.items.map(row => [row.id, row.position, row.item_type]),
                   [["86", 5, 2], ["85", 4, null]]);
});

test("position recovery can advance past an explicitly unavailable reply range", async () => {
  const {reply, indexed} = await readSparseDiscussion("unavailable", {before: 3, limit: 2});
  assert.equal(reply.ok, true);
  assert.deepEqual(indexed, [[1, 2]]);
  assert.deepEqual(reply.result.items, []);
  assert.deepEqual(reply.result.invalid_positions, [1, 2]);
  assert.equal(reply.result.next_before, 1);
  assert.equal(reply.result.data_complete, true);
});

test("the narrow recovery read exposes the verified range when the newest reply fetch fails", async () => {
  const ordinary = await readSparseDiscussion("unavailable", {limit: 1});
  assert.equal(ordinary.reply.ok, false);
  assert.equal(ordinary.reply.code, 100000);
  const {reply, indexed} = await readSparseDiscussion("unavailable", {limit: 1, include_thread_head_on_error: true});
  assert.deepEqual(indexed, [[5]]);
  assert.equal(reply.ok, true);
  assert.equal(reply.result.history_max_position, 5);
  assert.equal(reply.result.head_verified, false);
  assert.equal(reply.result.data_complete, false);
  assert.deepEqual(reply.result.missing_positions, [5]);
  assert.deepEqual(reply.result.items, []);
});

test("position recovery leaves conflicting replies incomplete and preserves explicit denials", async () => {
  for (const mode of ["foreign", "conflict"]) {
    const {reply, indexed} = await readSparseDiscussion(mode);
    assert.deepEqual(indexed, [[3, 4, 5]]);
    assert.equal(reply.ok, true);
    assert.equal(reply.result.data_complete, false);
    assert.deepEqual(reply.result.items.map(row => row.id), ["86", "84"]);
  }
  const denied = await readSparseDiscussion("denied");
  assert.deepEqual(denied.indexed, []);
  assert.equal(denied.reply.error, "messenger_history_access_denied");
  assert.equal(denied.reply.code, 4040);
});

test("archive discussion pages share metadata and verify each reply and root", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", USo: "3|MGET_THREADS", A4Z: "4|GET_THREAD_MESSAGES_V2",
  };
  const ids = ["80", "90", "95", "96"];
  const threads = Object.fromEntries(ids.map(id => [id, {
    id, rootMessageId: id, channel: {id: "7", type: 1}, lastVisibleMessagePosition: -1,
  }]));
  Object.assign(threads[80], {lastVisibleMessagePosition: 1, lastVisibleMessageId: "82"});
  threads[95].channel.id = "8";
  Object.assign(threads[96], {lastVisibleMessagePosition: 0, lastVisibleMessageId: "97"});
  const sharedContent = {text: "original reply"};
  const metadataCalls = [];
  const historyCalls = [];
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 3}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, args) => {
      if (command === commands.USo) {
        metadataCalls.push([...args.threadIds]);
        return {entity: {threads}};
      }
      assert.equal(command, commands.A4Z);
      const id = args.threadId;
      historyCalls.push([id, args.position, args.count]);
      if (id === "80") {
        const reply = {id: "82", chatId: "7", threadId: "80", threadPosition: 1, content: sharedContent};
        return {dataComplete: true, messageItems: [{itemId: "82"}], entity: {messages: {82: reply}}};
      }
      if (id === "96") {
        const reply = {id: "97", chatId: "7", threadId: "80", threadPosition: 0};
        return {dataComplete: true, messageItems: [{itemId: "97"}], entity: {messages: {97: reply}}};
      }
      sharedContent.text = "updated in SDK cache";
      return {dataComplete: true, messageItems: [], entity: {messages: {90: {id: "90", chatId: "7"}}}};
    }},
  };
  const {pages} = await queryBridge(modules, {method: "archive_discussion_histories", ids, limit: 1});
  assert.deepEqual(metadataCalls, [ids]);
  assert.deepEqual(historyCalls, [["80", 2, 1], ["90", 0, 1], ["96", 1, 1]]);
  assert.deepEqual(pages.map(page => [page.thread_id, page.root_id, page.next_before,
    page.items.map(item => [item.id, item.position, item.is_root])]), [
    ["80", "80", 1, [["82", 1, false]]], ["90", "90", null, [["90", -1, true]]],
  ]);
  assert.equal(pages[0].items[0].message.content.text, "original reply");
});

async function readSyntheticReceipt(overrides = {}, captureSend) {
  const chat = {id: "7", type: 2, lastVisibleMessagePosition: 4, lastMessagePosition: 4};
  const thread = {id: "10", channel: {id: "7", type: 1}, rootMessageId: "81", lastVisibleMessagePosition: 4,
                  isReplyInThread: true};
  const original = {id: "9", chatId: "7", threadId: "10", threadPosition: 3, rootId: "81", parentId: "8", fromId: "42",
                    cid: "receipt", content: {richText: {innerText: "same text"}}};
  const sameText = {...original, id: "11", threadPosition: 4, cid: "different"};
  const messages = {[original.id]: original, [sameText.id]: sameText};
  const parent = {id: "8", chatId: "7", threadId: "10", rootId: "81"};
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS",
    R8F: "4|MGET_MESSAGES", A4Z: "5|GET_THREAD_MESSAGES_V2", USo: "6|MGET_THREADS", IH9: "7|SEND_MESSAGE_V2",
  };
  const modules = {
    296233: commands,
    490091: {RgN: {SYNC_SERVER_DATA: 1}, _8F: {PREVIOUS_PAGE: 2}, IRZ: {TEXT: 4}, CUq: {TEXT: 1}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.chats) return {entity: {chats: {7: chat}}};
      if (command === commands.USo) return {entity: {threads: {10: thread}}};
      if (command === commands.R8F) return {entity: {messages: {...messages, [parent.id]: parent}}};
      if (command === commands.IH9) {
        assert.ok(captureSend);
        captureSend(payload);
        return {messageId: original.id};
      }
      assert.equal(command, commands.A4Z);
      assert.equal(payload.threadId, thread.id);
      const items = Object.values(messages).filter(message => message.threadPosition < payload.position);
      return {messageItems: items.map(message => ({itemId: message.id})), entity: {messages}};
    }},
  };
  return queryBridge(modules, {
    method: "send_receipt", request_id: "receipt", to: "8", thread: "10", text: "same text", limit: 50, ...overrides,
  });
}

test("a reply with a lost server ID is found by its exact client request ID in the discussion", async () => {
  const receipt = await readSyntheticReceipt();
  assert.equal(receipt.status, "read_back_verified");
  assert.equal(receipt.message_id, "9");
  assert.equal(receipt.parent_id, "8");
  assert.equal(receipt.root_id, "81");
});

test("automatic discussion routing preserves the reply target and can recover a lost receipt", async () => {
  const submissions = [];
  const sent = await readSyntheticReceipt({method: "reply", thread: undefined}, payload => submissions.push(payload));
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].threadId, "10");
  assert.equal(submissions[0].parentId, "8");
  assert.equal(submissions[0].rootId, "81");
  assert.equal(submissions[0].isReplyInThread, true);
  assert.equal(sent.status, "read_back_verified");
  assert.equal(sent.thread_id, "10");

  const receipt = await readSyntheticReceipt({thread: undefined});
  assert.equal(receipt.status, "read_back_verified");
  assert.equal(receipt.thread_id, "10");
  assert.equal(receipt.message_id, sent.message_id);
});

test("receipt confirmation requires the original request ID and quoted message", async () => {
  const wrongReceipt = await readSyntheticReceipt({message_id: "11"});
  assert.equal(wrongReceipt.status, "unconfirmed");
  const wrongParent = await readSyntheticReceipt({to: "12"});
  assert.equal(wrongParent.status, "unconfirmed");
});

test("push notifications carry explicit message changes without treating a timestamp as an edit", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", XeY: "3|PUSH_MESSAGES_V2", Cw4: "4|PUSH_FEED_ENTITY_PREVIEWS",
  };
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {
      px() {}, AU() {},
      on(command, receive) {
        if (command !== commands.XeY) return;
        receive({content: {entity: {messages: {
          8: {id: "8", chatId: "7", position: 1, updateTime: "105", isRecalled: true, isEdited: false},
          9: {id: "9", chatId: "7", position: 2, updateTime: "106", isRecalled: false, isEdited: false},
        }}}});
      },
    },
  };
  const result = await queryBridge(modules, {method: "push_drain", subscription: "fixture", idle_ms: 100},
                                  {setTimeout: () => 1, clearTimeout() {}});
  assert.equal(result.events[0].is_recalled, true);
  assert.equal(result.events[0].is_edited, false);
  assert.equal(result.events[0].updated_at, 105);
  assert.equal(result.events[1].updated_at, undefined);
  assert.equal(result.events[1].is_edited, undefined);
});

test("a browser reconnect survives until acknowledged even when it occurs between push polls", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", XeY: "3|PUSH_MESSAGES_V2", Cw4: "4|PUSH_FEED_ENTITY_PREVIEWS",
  };
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px() {}, AU() {}, on() {}},
  };
  const listeners = new Map();
  const navigator = {onLine: true};
  const invoke = bridgeFor(modules, {
    navigator, crypto: {randomUUID}, setTimeout: () => 1, clearTimeout() {},
    addEventListener(type, receive) { listeners.set(type, receive); },
    removeEventListener(type, receive) {
      assert.equal(listeners.get(type), receive);
      listeners.delete(type);
    },
  });
  const request = {method: "push_drain", subscription: "fixture", idle_ms: 100, retain_batch: true};
  const first = (await invoke(request)).result;
  assert.equal(first.started, true);
  assert.equal(first.recovery, false);
  assert.equal(first.batch_id, undefined);
  navigator.onLine = false;
  listeners.get("offline")({type: "offline", isTrusted: true});
  navigator.onLine = true;
  listeners.get("online")({type: "online", isTrusted: true});

  const recovery = (await invoke(request)).result;
  assert.equal(recovery.started, false);
  assert.equal(recovery.recovery, true);
  assert.deepEqual(recovery.events, []);
  assert.match(recovery.batch_id, /^[0-9a-f]{32}$/);
  assert.deepEqual((await invoke(request)).result, recovery);
  const acknowledged = (await invoke({...request, acknowledged_batch: recovery.batch_id})).result;
  assert.equal(acknowledged.recovery, false);
  assert.equal(acknowledged.batch_id, undefined);

  navigator.onLine = false;
  assert.equal((await invoke(request)).result.recovery, false);
  navigator.onLine = true;
  assert.equal((await invoke(request)).result.recovery, true);
  assert.equal((await invoke({...request, method: "push_stop"})).result.stopped, true);
  assert.equal(listeners.size, 0);
});

test("the worker push pipe keeps the latest state per message and resends a batch until it is acknowledged", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", XeY: "3|PUSH_MESSAGES_V2", Cw4: "4|PUSH_FEED_ENTITY_PREVIEWS",
  };
  const listeners = new Map();
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px() {}, AU() {}, on(command, receive) { listeners.set(command, receive); }},
  };
  const timers = [];
  const batches = [];
  const replies = [false, true];
  const invoke = bridgeFor(modules, {
    crypto: {randomUUID}, clearTimeout() {},
    setTimeout(run) { timers.push(run); return timers.length; },
    async __personaPushBatch(batch) {
      batches.push(structuredClone(batch));
      return replies.shift() ?? true;
    },
  });
  const settle = async () => {
    while (timers.length) {
      await timers.shift()();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const push = (id, updateTime) => listeners.get(commands.XeY)({content: {entity: {messages: {
    [id]: {id, chatId: "7", position: Number(id), updateTime},
  }}}});

  assert.deepEqual((await invoke({method: "push_attach", binding: "__personaPushBatch"})).result, {attached: true});
  assert.deepEqual((await invoke({method: "push_attach", binding: "__personaPushBatch"})).result, {attached: false});
  push("8", "105");
  push("9", "106");
  push("8", "107");
  await settle();

  assert.equal(batches.length, 2);
  assert.equal(batches[0].batch_id, batches[1].batch_id);
  assert.deepEqual(batches[0].events.map(event => event.event_id), ["message.pushed/7/9/106", "message.pushed/7/8/107"]);
  assert.ok(batches[0].events.every(event => Number.isInteger(event.sdk_received_at)));

  push("10", "108");
  await settle();
  assert.equal(batches.length, 3);
  assert.notEqual(batches[2].batch_id, batches[0].batch_id);
  assert.deepEqual(batches[2].events.map(event => event.message_id), ["10"]);
});

test("feed cards report bots, avatars and the last message time", async () => {
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES"};
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async () => ({previews: [
      {feedId: "31", updateTime: "1795877739770", chatData: {
        chatType: 1, chatterType: 2, withBotTag: "bot", avatarKey: "v2_avatar-1", displayTime: "1795873029",
        lastMessageSendUserName: "账号安全中心", lastMessageType: 13, isRemind: true}},
      {feedId: "32", chatData: {chatType: 1, chatterType: 1, withBotTag: "", avatarKey: "../bad", isRemind: false}},
    ]})},
  };
  const {chats} = await queryBridge(modules, {method: "chats", limit: 10});
  assert.deepEqual(chats.map(chat => [chat.bot, chat.avatar_key, chat.display_time, chat.muted]),
                   [[true, "v2_avatar-1", 1795873029, false], [false, null, null, true]]);
  assert.equal(chats[0].last_sender_name, "账号安全中心");
  assert.equal(chats[0].last_message_type, 13);
});

test("reading a chat moves its read position to the latest message and clears the unread mark", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", mg: "3|MGET_CHATS",
    un: "4|UPDATE_FEED_CARD_UNREAD", rd: "5|UPDATE_MESSAGES_ME_READ",
  };
  const calls = [];
  let readPosition = 0;
  const modules = {
    296233: commands,
    490091: {U4w: {CHAT: 1}, YGr: {CHAT: 1}, yDl: {DEFAULT: 1, THREAD: 2}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.mg) {
        return {entity: {chats: {7: {id: "7", chatMode: 1, readPosition, lastMessagePosition: 31,
                                     lastMessagePositionBadgeCount: 30}}}};
      }
      calls.push([command.split("|").at(-1), JSON.parse(JSON.stringify(payload))]);
      if (command === commands.rd) readPosition = payload.maxPosition;
      return {};
    }},
  };
  const read = await queryBridge(modules, {method: "mark_read", chat: "7"});
  assert.deepEqual(calls, [
    ["UPDATE_MESSAGES_ME_READ", {channel: {id: "7", type: 1}, messageIds: [], maxPosition: 31, maxPositionBadgeCount: 30}],
    ["UPDATE_FEED_CARD_UNREAD", {id: "7", entityType: 1, markAsUnread: false}],
  ]);
  assert.equal(read.read_position, 31);

  calls.length = 0;
  await queryBridge(modules, {method: "mark_unread", chat: "7"});
  assert.deepEqual(calls, [["UPDATE_FEED_CARD_UNREAD", {id: "7", entityType: 1, markAsUnread: true}]]);
});

test("contact requests and join requests come back with the requester and whether they are still open", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", ap: "3|GET_CHAT_APPLICATIONS", ab: "4|GET_CHAT_APPLICATION_BADGE",
  };
  const calls = [];
  const modules = {
    296233: commands,
    490091: {},
    305759: {j9: {BEFORE: 1, AFTER: 2}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      calls.push([command.split("|").at(-1), JSON.parse(JSON.stringify(payload))]);
      if (command === commands.ab) return {friendBadge: 1, chatBadge: 0};
      if (payload.type === 2) return {applications: []};
      return {applications: [
        {id: "501", type: 1, applyTime: "1795800000", processedTime: "0", status: 1, isRead: false, extraMessage: "我是新同事",
         contactSummary: {userId: "77", userName: "林溪", tenantName: "示例组织", avatarKey: "v3_a"}},
        {id: "500", type: 1, applyTime: "1785916237", processedTime: "1785916272", status: 2, isRead: true,
         contactSummary: {userId: "78", userName: "旧申请"}},
      ]};
    }},
  };
  const result = await queryBridge(modules, {method: "contact_requests", limit: 20});
  assert.deepEqual(calls.filter(([name]) => name === "GET_CHAT_APPLICATIONS").map(([, payload]) => payload.type), [1, 2]);
  assert.deepEqual(result.badge, {contact: 1, chat: 0});
  assert.deepEqual(result.applications.map(row => [row.id, row.kind, row.pending, row.user.name]),
                   [["501", "contact", true, "林溪"], ["500", "contact", false, "旧申请"]]);
  assert.equal(result.applications[0].message, "我是新同事");
});

test("reading up to a message reports the seen messages and keeps a manual unread mark until the latest", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", mg: "3|MGET_CHATS", R8F: "6|MGET_MESSAGES",
    un: "4|UPDATE_FEED_CARD_UNREAD", rd: "5|UPDATE_MESSAGES_ME_READ",
  };
  const calls = [];
  const messages = {
    20: {id: "20", chatId: "7", position: 20, badgeCount: 15},
    21: {id: "21", chatId: "7", position: 21, badgeCount: 16},
    22: {id: "22", chatId: "8", position: 3, badgeCount: 1},
  };
  const modules = {
    296233: commands,
    490091: {U4w: {CHAT: 1}, YGr: {CHAT: 1}, yDl: {DEFAULT: 1, THREAD: 2}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.mg) {
        return {entity: {chats: {7: {id: "7", chatMode: 1, readPosition: 18, lastMessagePosition: 25,
                                     lastMessagePositionBadgeCount: 19}}}};
      }
      if (command === commands.R8F) return {entity: {messages: Object.fromEntries(payload.messageIds.map(id => [id, messages[id]]))}};
      calls.push([command.split("|").at(-1), JSON.parse(JSON.stringify(payload))]);
      return {};
    }},
  };
  await queryBridge(modules, {method: "mark_read", chat: "7", message: "21", messages: ["20", "21", "22"]});
  assert.deepEqual(calls, [["UPDATE_MESSAGES_ME_READ",
    {channel: {id: "7", type: 1}, messageIds: ["20", "21"], maxPosition: 21, maxPositionBadgeCount: 16}]]);
  const reply = await bridgeReply(modules, {method: "mark_read", chat: "7", message: "22"});
  assert.equal(reply.error, "message_not_in_chat");
});

test("the emoji set is read with names and an emoji image comes back from its same-origin blob", async () => {
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", ge: "3|GET_EMOJIS", mr: "4|MGET_RESOURCES"};
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2]);
  const paths = {"emoji_smirk.png": `blob:${origin}/1`, "emoji_other.png": "blob:https://elsewhere.test/2", "emoji_text.png": `blob:${origin}/3`};
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.ge) {
        return {version: 117, emojis: {
          SMIRK: {key: "SMIRK", imageKey: "emoji_smirk.png", text: "坏笑", isDeleted: false},
          "+1": {key: "+1", imageKey: "emoji_plusone.png", text: "+1"},
          bad: {key: "<b>", imageKey: "x.png", text: "无效"},
        }};
      }
      const key = payload.sets[0].key;
      assert.equal(payload.isEmojis, true);
      return {resources: {[key]: {key, path: paths[key]}}};
    }},
  };
  const fetch = async path => ({blob: async () => {
    const bytes = path.endsWith("/3") ? new TextEncoder().encode("<svg>") : png;
    return {size: bytes.length, arrayBuffer: async () => bytes.buffer};
  }});
  const catalog = await queryBridge(modules, {method: "emojis"});
  assert.deepEqual(catalog, {version: 117, emojis: [
    {key: "SMIRK", image_key: "emoji_smirk.png", text: "坏笑", deleted: false},
    {key: "+1", image_key: "emoji_plusone.png", text: "+1", deleted: false},
  ]});
  const image = await queryBridge(modules, {method: "emoji_image", image_key: "emoji_smirk.png"}, {fetch, btoa});
  assert.deepEqual([image.mime_type, Buffer.from(image.data, "base64")], ["image/png", Buffer.from(png)]);
  for (const key of ["emoji_other.png", "emoji_text.png"]) {
    assert.equal((await bridgeReply(modules, {method: "emoji_image", image_key: key}, {fetch, btoa})).error, "emoji_image_unavailable");
  }
});

test("a reaction is added once, removed on request and read back from the message", async () => {
  const commands = {xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", R8F: "3|MGET_MESSAGES",
                    cr: "4|CREATE_REACTION", dr: "5|DELETE_REACTION"};
  const calls = [];
  let reactions = [{type: "OK", chatterIds: ["77"], chatterCount: 1}];
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.R8F) return {entity: {messages: {9: {id: "9", chatId: "7", reactions}}}};
      calls.push([command.split("|").at(-1), JSON.parse(JSON.stringify(payload))]);
      reactions = command === commands.cr
        ? [...reactions, {type: payload.type, chatterIds: ["42"], chatterCount: 1}]
        : reactions.filter(row => row.type !== payload.type);
      return {};
    }},
  };
  const prepared = await queryBridge(modules, {method: "react", chat: "7", message: "9", type: "THUMBSUP", dry_run: true});
  assert.equal(prepared.status, "prepared");
  const added = await queryBridge(modules, {method: "react", chat: "7", message: "9", type: "THUMBSUP"});
  assert.equal(added.status, "read_back_verified");
  assert.deepEqual(added.reactions.map(row => [row.type, row.count, row.users]), [["OK", 1, ["77"]], ["THUMBSUP", 1, ["42"]]]);
  await queryBridge(modules, {method: "react", chat: "7", message: "9", type: "THUMBSUP"});
  const removed = await queryBridge(modules, {method: "react", chat: "7", message: "9", type: "THUMBSUP", remove: true});
  assert.equal(removed.status, "read_back_verified");
  assert.deepEqual(calls.map(([name]) => name), ["CREATE_REACTION", "DELETE_REACTION"]);
  assert.equal((await bridgeReply(modules, {method: "react", chat: "8", message: "9", type: "OK"})).error, "message_not_in_chat");
});

test("push_drain attaches a compact text summary for ordinary messages and skips cards or recalls", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", XeY: "3|PUSH_MESSAGES_V2", Cw4: "4|PUSH_FEED_ENTITY_PREVIEWS",
  };
  const modules = {
    296233: commands,
    490091: {},
    333945: {passport: {getUserId: () => "42"}},
    973848: {
      px() {}, AU() {},
      on(command, receive) {
        if (command !== commands.XeY) return;
        receive({content: {entity: {messages: {
          11: {
            id: "11", chatId: "99", position: 5, type: 4, fromId: "42", createTime: "1796650002", parentId: "10", rootId: "9",
            content: {richText: {innerText: "", elementIds: ["1"], elements: {1: {property: {text: {content: "/ama 今天是几号"}}}}}},
          },
          12: {
            id: "12", chatId: "99", position: 6, type: 11, fromId: "42", createTime: "1796650003",
            content: {mergeForwardContent: {title: "聊天记录"}},
          },
          13: {
            id: "13", chatId: "99", position: 7, type: 4, fromId: "42", createTime: "1796650004", isRecalled: true,
            content: {text: "/ama 已撤回"},
          },
        }}}});
      },
    },
  };
  const result = await queryBridge(modules, {method: "push_drain", subscription: "ama-fixture", chat: null, idle_ms: 100},
                                  {setTimeout: () => 1, clearTimeout() {}});
  const byId = new Map(result.events.map(event => [event.message_id, event]));
  assert.deepEqual(byId.get("11").message, {
    type: 4, sender_id: "42", created_at: "1796650002", thread_id: null, parent_id: "10", root_id: "9", content: "/ama 今天是几号",
  });
  assert.equal(byId.get("12").message, undefined);
  assert.equal(byId.get("13").message, undefined);
});

test("markdown send builds native Feishu POST richText and reply_in_thread starts group threads", async () => {
  const commands = {
    xrd: "1|GET_FEED_CARDS_V4", zSv: "2|GET_CHAT_MESSAGES", chats: "3|MGET_CHATS",
    R8F: "4|MGET_MESSAGES", IH9: "5|SEND_MESSAGE_V2",
  };
  const submissions = [];
  let chatType = 2;
  const parent = {id: "8", chatId: "7"};
  const storedMessages = {[parent.id]: parent};
  const modules = {
    296233: commands,
    490091: {IRZ: {TEXT: 4, POST: 2}, CUq: {TEXT: 1, P: 3, A: 6}},
    333945: {passport: {getUserId: () => "42"}},
    973848: {px: async (command, payload) => {
      if (command === commands.chats) return {entity: {chats: {7: {id: "7", type: chatType}}}};
      if (command === commands.R8F) return {entity: {messages: storedMessages}};
      if (command === commands.IH9) {
        submissions.push(payload);
        const id = String(100 + submissions.length);
        storedMessages[id] = {
          id, chatId: "7", fromId: "42", parentId: payload.parentId, rootId: payload.rootId,
          threadId: payload.isReplyInThread ? "999" : "",
          type: payload.type, content: payload.content, cid: payload.cid,
        };
        return {messageId: id};
      }
      throw new Error("unexpected " + command);
    }},
  };
  const text = "**结论**\n- **要点**：支持 *斜体* 与 [文档](https://example.test)\n\n[消息来自AI自动回复]";
  const groupReply = await queryBridge(modules, {
    method: "reply", to: "8", text, request_id: "md-1", format: "markdown", reply_in_thread: true,
  });
  assert.equal(groupReply.status, "read_back_verified");
  assert.equal(groupReply.thread_id, "999");
  assert.equal(submissions[0].type, 2);
  assert.equal(submissions[0].isReplyInThread, true);
  assert.equal(submissions[0].content.richText.innerText, "结论\n• 要点：支持 斜体 与 文档\n\n[消息来自AI自动回复]");
  const elems = Object.values(submissions[0].content.richText.elements);
  assert.ok(elems.some(el => el.tag === 1 && el.property?.text?.content === "结论" && el.style?.fontWeight === "bold"));
  assert.ok(elems.some(el => el.tag === 1 && el.property?.text?.content === "斜体" && el.style?.fontStyle === "italic"));
  assert.ok(elems.some(el => el.tag === 6 && el.property?.anchor?.href === "https://example.test"));

  // P2P DM does not support creating a thread: falls back to quoted reply without isReplyInThread.
  chatType = 1;
  const dmReply = await queryBridge(modules, {
    method: "reply", to: "8", text: "**结论**\n收到", request_id: "md-2", format: "markdown", reply_in_thread: true,
  });
  assert.equal(dmReply.status, "read_back_verified");
  assert.equal(submissions[1].type, 2);
  assert.equal(submissions[1].isReplyInThread, undefined);
});
