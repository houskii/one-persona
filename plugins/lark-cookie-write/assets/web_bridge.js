async (request, attachmentHandler) => {
  const pack = (value) => JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item);

  function getMessengerRuntime() {
    const chunks = globalThis.webpackChunkLarkletMessenger;
    if (!Array.isArray(chunks) || chunks.push === Array.prototype.push) {
      throw new Error("messenger_runtime_unavailable");
    }
    let runtime;
    const registration = [[Symbol("persona-local-read")], {}, (load) => { runtime = load; }];
    try {
      chunks.push(registration);
    } finally {
      const index = chunks.lastIndexOf(registration);
      if (index !== -1) chunks.splice(index, 1);
    }
    if (!runtime?.m?.[296233] || !runtime.m[973848] || !runtime.m[490091]) {
      throw new Error("messenger_build_unsupported");
    }
    return runtime;
  }

  function numberOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  }

  function unreadCountByPosition(entity) {
    const read = numberOrNull(entity?.readPosition);
    const last = numberOrNull(entity?.lastMessagePosition);
    const visible = numberOrNull(entity?.lastVisibleMessagePosition);
    const readBadge = numberOrNull(entity?.readPositionBadgeCount);
    const lastBadge = numberOrNull(entity?.lastMessagePositionBadgeCount);
    if (read === null || read < -2 || last === null || last < -1 ||
        (visible !== null && visible !== last) || readBadge === null || readBadge < -1 ||
        lastBadge === null || lastBadge < 0) return null;
    const count = lastBadge - readBadge;
    return Number.isSafeInteger(count) && count >= 0 && count <= Math.max(0, last - read) ? count : null;
  }

  function webId(value) {
    const id = String(value ?? "");
    return /^[1-9][0-9]{0,23}$/.test(id) ? id : null;
  }

  function accountId(load) {
    const passport = load.m[333945] ? load(333945).passport : null;
    const id = webId(passport?.getUserId?.());
    if (!id) throw new Error("messenger_account_unavailable");
    return id;
  }

  function accountScope(load) {
    return `${location.origin}/${accountId(load)}`;
  }

  function resourceKey(value) {
    return typeof value === "string" && /^[\w-]{1,200}$/.test(value) ? value : null;
  }

  function shortText(value, limit = 300) {
    return typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : null;
  }

  function chatFromPreview(preview, enums) {
    const chat = preview.chatData;
    const unread = numberOrNull(chat.unreadCount);
    let mode = null;
    if (isThreadGroup(chat, enums)) mode = "threads";
    else if (Number.isInteger(chat.chatMode) && chat.chatMode === enums.yDl?.DEFAULT) mode = "messages";
    return {
      id: String(preview.feedId),
      type: ({1: "p2p", 2: "group", 3: "topic_group"})[chat.chatType] ?? "unknown",
      history_mode: mode,
      name: chat.name ?? null,
      unread_count: unread,
      unread_count_source: unread !== null ? "feed" : null,
      read_position: numberOrNull(chat.readPosition),
      red_badge: chat.isRedBadge ?? null,
      muted: chat.isRemind === undefined ? null : !chat.isRemind,
      last_message_id: chat.lastVisibleMessageId ?? null,
      last_message_position: numberOrNull(chat.lastVisibleMessagePosition),
      updated_at: preview.updateTime ?? null,
      // Bot conversations are private chats with a bot as the other member.
      bot: chat.chatterType === 2 || chat.withBotTag === "bot",
      avatar_key: resourceKey(chat.avatarKey),
      digest: shortText(chat.digest),
      last_sender_name: shortText(chat.lastMessageSendUserName, 100),
      last_message_type: numberOrNull(chat.lastMessageType),
      display_time: numberOrNull(preview.displayTime ?? chat.displayTime),
    };
  }

  function threadRefFromPreview(preview) {
    const thread = webId(preview?.feedId);
    const chat = webId(preview?.threadData?.chatId);
    return chat && thread ? {chat, thread} : null;
  }

  async function feedPreviewsById(call, commands, enums, ids) {
    if (!ids.length) return {};
    if (!commands.J2S?.endsWith("|GET_FEED_CARDS_BY_IDS") ||
        !Number.isInteger(enums.lDc?.TRY_LOCAL)) throw new Error("messenger_build_unsupported");
    const response = await call(commands.J2S, {feedIds: ids, syncDataStrategy: enums.lDc.TRY_LOCAL});
    return response.entityPreviews ?? {};
  }

  async function readFeed(load, call, commands, enums) {
    const chats = [];
    const threads = [];
    const threadRefs = [];
    const cursors = [];
    const boxIds = new Set();
    const feed = request.feed ?? "inbox";
    const box = request.box;
    const threadChat = request.thread_chat;
    const filters = {};
    if (box || feed !== "inbox") {
      const name = {
        inbox: "INBOX", done: "DONE", expired: "EXPIRED_FOLD", p2p: "P2P_CHAT", groups: "GROUP_CHAT", muted: "MUTE",
      }[feed];
      const filter = load.m[180529] ? load(180529).lJ?.[name] : null;
      if (!Number.isInteger(filter) || filter <= 0) throw new Error("messenger_build_unsupported");
      filters.filter = filter;
      if (box) filters.boxId = box;
    }
    const batch = request.pages ?? 1;
    const deadline = Date.now() + 10_000;
    let previewsScanned = 0;
    let cursor = request.cursor;
    for (let page = 0; page < batch; page += 1) {
      const remaining = deadline - Date.now();
      if (page > 0 && remaining <= 0) break;
      const payload = {count: request.limit, ...filters};
      if (cursor) payload.feedCursor = cursor;
      let response;
      let timer;
      try {
        const pending = call(commands.xrd, payload);
        response = page === 0 ? await pending : await Promise.race([
          pending, new Promise(resolve => { timer = setTimeout(resolve, remaining); }),
        ]);
      } catch (error) {
        if (page === 0) throw error;
        break;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (page > 0 && !response) break;
      const previews = response.previews ?? [];
      previewsScanned += previews.length;
      for (const preview of previews) {
        const boxId = preview.boxData ? webId(preview.feedId) : null;
        if (boxId) boxIds.add(boxId);
        if (!threadChat && preview.feedId && preview.chatData) {
          const chat = chatFromPreview(preview, enums);
          if (!request.unread || chat.unread_count > 0) chats.push(chat);
        }
        if (!request.include_threads) continue;
        const ref = threadRefFromPreview(preview);
        if (!ref || (threadChat && ref.chat !== threadChat)) continue;
        const unread = numberOrNull(preview.threadData.unreadCount);
        if (!request.unread || unread > 0) {
          threadRefs.push(ref);
          threads.push({
            id: ref.thread, chat_id: ref.chat, type: "thread",
            unread_count: unread, unread_count_source: unread !== null ? "feed" : null,
            updated_at: preview.updateTime ?? null,
          });
        }
      }
      const id = String(response.feedCursor?.id ?? "0");
      const rankTime = String(response.feedCursor?.rankTime ?? "0");
      cursor = id === "0" && rankTime === "0" ? null : {id, rankTime};
      if (!cursor) break;
      cursors.push(cursor);
    }
    return {
      chats,
      feed,
      ...(box ? {box} : {}),
      box_ids: [...boxIds],
      previews_scanned: previewsScanned,
      next_cursor: cursor,
      ...(batch > 1 ? {cursors} : {}),
      ...(request.include_threads ? {threads, thread_refs: threadRefs} : {}),
    };
  }

  function messageChangeFlags(message) {
    return {
      is_recalled: typeof message.isRecalled === "boolean" ? message.isRecalled : null,
      is_deleted: typeof message.isDeleted === "boolean" ? message.isDeleted : null,
      is_edited: typeof message.isEdited === "boolean" ? message.isEdited : null,
    };
  }

  function reactionsOf(message) {
    return (Array.isArray(message.reactions) ? message.reactions : []).slice(0, 30).flatMap(row => {
      const type = typeof row?.type === "string" && /^[A-Za-z0-9]\w{0,63}$/.test(row.type) ? row.type : null;
      const users = (Array.isArray(row?.chatterIds) ? row.chatterIds : []).map(webId).filter(Boolean).slice(0, 50);
      const count = numberOrNull(row?.chatterCount) ?? users.length;
      return type && count > 0 ? [{type, count, users}] : [];
    });
  }

  function messageData(message, {forwarded = false} = {}) {
    const flags = messageChangeFlags(message);
    return {
      type: message.type ?? null,
      sender_id: message.fromId ?? message.senderId ?? message.from ?? null,
      created_at: message.createTime ?? null,
      updated_at: message.updateTime ?? null,
      thread_id: message.threadId ?? null,
      root_id: message.rootId ?? null,
      parent_id: message.parentId ?? null,
      ...flags,
      content: flags.is_recalled || flags.is_deleted ? null : message.content ?? message.body ?? message.text ?? null,
      ...(forwarded ? {} : {
        read_by_me: typeof message.meRead === "boolean" ? message.meRead : null,
        is_badged: typeof message.isBadged === "boolean" ? message.isBadged : null,
        badge_count: numberOrNull(message.badgeCount),
        mentions_me: message.isAtMe === true || message.isAtAll === true,
        reactions: reactionsOf(message),
      }),
    };
  }

  async function readChats(call, commands, ids) {
    const descriptor = Object.values(commands).find(
      command => typeof command === "string" && command.endsWith("|MGET_CHATS"),
    );
    if (!descriptor) throw new Error("messenger_build_unsupported");
    const metadata = await call(descriptor, {chatIds: ids});
    return metadata?.entity?.chats ?? {};
  }

  async function getChat(call, commands, chatId = request.chat) {
    return (await readChats(call, commands, [chatId]))[chatId];
  }

  async function readMessageEntities(call, commands, ids) {
    if (!commands.R8F?.endsWith("|MGET_MESSAGES")) throw new Error("messenger_build_unsupported");
    const result = await call(commands.R8F, {messageIds: ids});
    return result?.entity ?? {};
  }

  async function readMessage(call, commands, id) {
    return (await readMessageEntities(call, commands, [id])).messages?.[id];
  }

  async function readChatMessageEntities(call, commands, id) {
    const entity = await readMessageEntities(call, commands, [id]);
    const message = entity.messages?.[id];
    if (String(message?.id) !== id || String(message?.chatId) !== request.chat) {
      throw new Error("message_not_in_chat_or_unavailable");
    }
    return {entity, message};
  }

  function forwardContent(message, enums) {
    const type = enums.IRZ?.MERGE_FORWARD;
    if (!Number.isInteger(type)) throw new Error("messenger_build_unsupported");
    if (message.type !== type) throw new Error("message_is_not_merge_forward");
    if (message.isRecalled === true || message.isDeleted === true) throw new Error("forward_contents_unavailable");
    const forward = message.content?.mergeForwardContent;
    if (!Array.isArray(forward?.messages) || forward.messages.length === 0) {
      throw new Error("forward_contents_unavailable");
    }
    return forward;
  }

  function forwardPath(message, enums) {
    const path = [{message}];
    if (!request.item) return path;
    for (const index of request.item.split(".")) {
      const forward = forwardContent(path.at(-1).message, enums);
      const child = forward.messages[Number(index) - 1];
      if (!webId(child?.id)) throw new Error("forward_item_not_found");
      path.push({message: child, forward});
    }
    return path;
  }

  async function readThreads(call, commands, ids) {
    if (!commands.USo?.endsWith("|MGET_THREADS")) throw new Error("messenger_build_unsupported");
    const result = await call(commands.USo, {threadIds: ids});
    return result?.entity?.threads ?? {};
  }

  function matchesThread(thread, id, chat = request.chat) {
    return String(thread?.id) === id && String(thread?.channel?.id) === chat &&
      Boolean(webId(thread.rootMessageId));
  }

  async function getThread(call, commands, id) {
    const thread = (await readThreads(call, commands, [id]))[id];
    if (!matchesThread(thread, id)) throw new Error("thread_not_in_chat_or_unavailable");
    return thread;
  }

  function matchesThreadMessage(message, id, thread) {
    return String(message?.id) === id && String(message?.chatId) === request.chat &&
      (id === String(thread.rootMessageId) || String(message.threadId) === String(thread.id));
  }

  function matchesReplyTarget(message) {
    return String(message?.id) === request.to && String(message?.chatId) === request.chat;
  }

  async function replyThread(call, commands, parent) {
    const id = request.thread ?? webId(parent?.threadId);
    if (!id) return null;
    const thread = await getThread(call, commands, id);
    if (!matchesThreadMessage(parent, request.to, thread)) {
      throw new Error("reply_message_not_in_thread");
    }
    return thread;
  }

  function hasEmptyChatTimeline(chat) {
    return numberOrNull(chat?.lastVisibleMessagePosition ?? chat?.lastMessagePosition) === -1 &&
      numberOrNull(chat.lastMessagePosition) === -1 && numberOrNull(chat.firstMessagePosition) === -1 &&
      !webId(chat.lastVisibleMessageId) && !webId(chat.lastMessageId);
  }

  function confirmedEmptyHistory(chat, before, invalidPositions, chatId) {
    if (String(chat?.id) !== chatId) return false;
    if (hasEmptyChatTimeline(chat)) return true;
    const first = Math.max(0, numberOrNull(chat.firstMessagePosition) ?? 0);
    if (before <= first) return true;
    if (before - first > invalidPositions.length) return false;
    const unavailable = new Set(invalidPositions.map(numberOrNull).filter(pos => pos !== null && first <= pos && pos < before));
    return unavailable.size === before - first;
  }

  function historyAccessCode(error) {
    const code = error?.data?.code ?? error?.code;
    return [4008, 4040, 4041, 4045].includes(code) ? code : null;
  }

  function unexplainedHistoryPositions(rows, invalidPositions, maxPosition, firstPosition = null) {
    const positions = new Set(rows.map(row => numberOrNull(row.position))
      .filter(pos => pos !== null && 0 <= pos && pos <= maxPosition));
    const oldest = firstPosition ?? (positions.size ? Math.min(...positions) : null);
    if (oldest === null || maxPosition < oldest) return 0;
    const unavailable = new Set(invalidPositions.map(numberOrNull)
      .filter(pos => pos !== null && oldest <= pos && pos <= maxPosition && !positions.has(pos)));
    return maxPosition - oldest + 1 - positions.size - unavailable.size;
  }

  function fetchChatMessages(call, commands, enums, chatId, scene, position, count) {
    return call(commands.zSv, {
      chatId, scene, position, count, strategy: enums.RgN.SYNC_SERVER_DATA,
      needResponse: true, subscribChatEvent: false, redundancyCount: 0,
    });
  }

  async function readHistory(call, commands, enums, knownChat = null, before = request.before, query = request) {
    const {chat: chatId, limit, unread} = query;
    const fetch = (scene, position, count = limit) =>
      fetchChatMessages(call, commands, enums, chatId, scene, position, count);
    const previous = enums._8F.PREVIOUS_PAGE;
    const narrowCount = 50;
    async function fetchPrevious(position, expectedPosition = null, maxPosition = position - 1) {
      const response = await fetch(previous, position);
      const rows = response.messageItems ?? [];
      const hasAnchor = items => expectedPosition === null ||
        items.some(item => numberOrNull(item.position) === expectedPosition);
      if (limit <= narrowCount || (rows.length && hasAnchor(rows) &&
          response.dataComplete === true && !(response.missingPositions ?? []).length &&
          !unexplainedHistoryPositions(rows, response.invalidPositions ?? [], maxPosition))) return response;
      const narrower = await fetch(previous, position, narrowCount);
      const smallerRows = narrower.messageItems ?? [];
      if (!rows.length || (smallerRows.length && (hasAnchor(smallerRows) || !hasAnchor(rows)))) return narrower;
      return response;
    }
    const chat = knownChat ?? (before === null || unread ? await getChat(call, commands, chatId) : null);
    const latest = numberOrNull(chat?.lastVisibleMessagePosition ?? chat?.lastMessagePosition);
    if (unread && String(chat?.id) !== chatId) throw new Error("messenger_chat_unavailable");
    const readState = {readPosition: chat?.readPosition, unreadCount: unread ? unreadCountByPosition(chat) : null};
    if (before !== null) {
      let maxPosition = latest !== null && latest >= 0 ? Math.min(before - 1, latest) : before - 1;
      let response = await fetchPrevious(before, null, maxPosition);
      const rows = response.messageItems ?? [];
      const invalid = response.invalidPositions ?? [];
      let endVerified = false;
      if (response.dataComplete === true && !rows.length) {
        const bounds = chat ?? await getChat(call, commands, chatId);
        endVerified = !(response.missingPositions ?? []).length && confirmedEmptyHistory(bounds, before, invalid, chatId);
        if (!endVerified) response = {...response, dataComplete: false};
      } else if (!chat && unexplainedHistoryPositions(rows, invalid, maxPosition)) {
        const bounds = await getChat(call, commands, chatId);
        const current = numberOrNull(bounds?.lastVisibleMessagePosition ?? bounds?.lastMessagePosition);
        if (String(bounds?.id) === chatId && current !== null && current >= 0) {
          maxPosition = Math.min(maxPosition, current);
        }
      }
      return {response, maxPosition, headVerified: null, ...readState, endVerified};
    }

    if (String(chat?.id) === chatId && hasEmptyChatTimeline(chat)) {
      const response = await fetchPrevious(1);
      return {
        response, maxPosition: 0, headVerified: (response.messageItems ?? []).length === 0,
        ...readState,
      };
    }
    if (latest === null || latest < 0) throw new Error("messenger_head_unavailable");

    function containsHead(response) {
      const items = response.messageItems ?? [];
      return items.some(item => numberOrNull(item.position) === latest);
    }

    let response = await fetch(enums._8F.FIRST_SCREEN, latest);
    if (!containsHead(response) && latest < Number.MAX_SAFE_INTEGER) {
      // FIRST_SCREEN may start around the read position, even with an anchor.
      const emptyFirstScreen = !(response.messageItems ?? []).length;
      response = await fetchPrevious(latest + 1, latest);
      if (emptyFirstScreen && response.dataComplete === true && !(response.messageItems ?? []).length &&
          latest > 0 && String(chat?.id) === chatId &&
          !confirmedEmptyHistory(chat, latest + 1, response.invalidPositions ?? [], chatId) &&
          commands.ysT?.endsWith("|GET_MESSAGE_IDS_BY_POSITION")) {
        // A cached head can outlive access. Use the lookup only to detect an explicit refusal.
        try {
          await call(commands.ysT, {chatId, startPosition: latest, count: 1});
        } catch (error) {
          if (historyAccessCode(error) !== null) throw error;
        }
      }
    }
    return {response, maxPosition: latest, headVerified: containsHead(response), ...readState};
  }

  function unreadHistoryPage(page, rawReadPosition, unreadCount, includeThreadRoot = false) {
    const readPosition = typeof rawReadPosition === "number" || typeof rawReadPosition === "string"
      ? numberOrNull(rawReadPosition) : null;
    if (readPosition === null || readPosition < (request.thread ? -2 : -1)) {
      throw new Error("messenger_read_position_unavailable");
    }
    const items = [];
    const unknown = [];
    for (const item of page.items) {
      if ((item.position !== null && item.position <= readPosition) || item.message?.is_badged === false) continue;
      if (item.position === null || item.message?.is_badged !== true) {
        unknown.push(item.id);
      } else {
        items.push(item);
      }
    }
    const boundary = includeThreadRoot ? -1 : Math.max(readPosition + 1, 0);
    return {
      ...page,
      items,
      read_position: readPosition,
      unread_count_by_position: unreadCount,
      unknown_unread_ids: unknown,
      next_before: page.next_before > boundary ? page.next_before : null,
      data_complete: (page.data_complete === true || page.positions_complete === true) &&
        page.missing_positions.length === 0 && unknown.length === 0,
    };
  }

  function threadsInTimeline(items) {
    return [...new Set(items.map(item => webId(item.message?.thread_id)).filter(Boolean))];
  }

  function matchesTimelineItem(row, message, chatId) {
    return String(message?.id) === row.id && String(message?.chatId) === chatId &&
      numberOrNull(message?.position) === row.position;
  }

  async function timelineItems(call, commands, page, maxPosition, entity, invalidPositions, {chat, limit}) {
    const unavailable = new Set(invalidPositions.map(numberOrNull).filter(position => position !== null));
    const rows = page
      .map(item => ({id: String(item.itemId), position: numberOrNull(item.position), item_type: item.itemType ?? null}))
      .filter(item => item.position === null || item.position <= maxPosition)
      .sort((a, b) => (b.position ?? -1) - (a.position ?? -1))
      .slice(0, limit);
    const missing = rows.filter(row => webId(row.id) && !unavailable.has(row.position) &&
      !matchesTimelineItem(row, entity?.messages?.[row.id], chat));
    const recovered = Object.create(null);
    for (let offset = 0; offset < missing.length; offset += 50) {
      const ids = [...new Set(missing.slice(offset, offset + 50).map(row => row.id))];
      try {
        Object.assign(recovered, (await readMessageEntities(call, commands, ids)).messages ?? {});
      } catch {
        // Keep the positions and let the caller report any entities it still could not verify.
      }
    }
    // The entity map can include quoted messages outside the page.
    return rows.flatMap(row => {
      const known = entity?.messages?.[row.id];
      const found = recovered[row.id];
      const message = matchesTimelineItem(row, known, chat) ? known : matchesTimelineItem(row, found, chat) ? found : null;
      if (!message && unavailable.has(row.position)) return [];
      return [{...row, message: message ? messageData(message) : null}];
    });
  }

  async function chatHistoryPage(call, commands, history, query = request) {
    const {response, maxPosition, headVerified, readPosition, unreadCount, endVerified} = history;
    const page = response.messageItems ?? [];
    const invalidPositions = response.invalidPositions ?? [];
    const items = await timelineItems(call, commands, page, maxPosition, response.entity, invalidPositions, query);
    const positions = items.map(item => item.position).filter(position => position !== null && position >= 0);
    const oldest = positions.length ? Math.min(...positions) : null;
    const cursorUnavailable = page.length > 0 && oldest === null;
    const missingIds = items.filter(item => item.message === null).map(item => item.id);
    const unexplained = unexplainedHistoryPositions(items, invalidPositions, maxPosition);
    const positionsComplete = headVerified === false || cursorUnavailable || unexplained
      ? false : response.dataComplete ?? null;
    const result = {
      items,
      next_before: oldest > 0 ? oldest : null,
      data_complete: missingIds.length ? false : positionsComplete,
      head_verified: headVerified,
      history_max_position: maxPosition,
      missing_positions: response.missingPositions ?? [],
      invalid_positions: invalidPositions,
      ...(endVerified ? {history_end_verified: true} : {}),
      ...(unexplained ? {unexplained_positions: unexplained} : {}),
      ...(missingIds.length ? {missing_message_ids: missingIds, positions_complete: positionsComplete === true} : {}),
      ...(query.include_threads ? {thread_ids: threadsInTimeline(items)} : {}),
    };
    return query.unread ? unreadHistoryPage(result, readPosition, unreadCount) : result;
  }

  async function readArchiveHistories(call, commands, enums) {
    const emptyOnly = request.method === "archive_empty_histories";
    const ids = [...new Set(request.ids)];
    const chats = await readChats(call, commands, ids);
    const candidates = ids.filter(id => String(chats[id]?.id) === id && !isThreadGroup(chats[id], enums));

    async function readFirstPage(chatId) {
      const chat = chats[chatId];
      const query = {chat: chatId, limit: request.limit ?? 50, include_threads: true};
      const anchor = threadHead(chat, enums);
      let history;
      if (hasEmptyChatTimeline(chat)) {
        if (anchor?.position !== -1) return null;
        const response = await fetchChatMessages(call, commands, enums, chatId, enums._8F.PREVIOUS_PAGE, 1, 1);
        if (response.dataComplete !== true || !Array.isArray(response.messageItems) || response.messageItems.length ||
            (response.missingPositions ?? []).length ||
            Object.values(response.entity?.messages ?? {}).some(message => String(message.chatId) === chatId) ||
            Object.values(response.entity?.threads ?? {}).some(thread => String(thread.channel?.id) === chatId)) return null;
        history = {response, maxPosition: 0, headVerified: true};
      } else {
        if (emptyOnly) return null;
        history = await readHistory(call, commands, enums, chat, null, query);
        if (history.headVerified !== true) return null;
      }
      const page = await chatHistoryPage(call, commands, history, query);
      if (page.data_complete !== true || page.missing_positions.length) return null;
      // The SDK can enrich cached message objects while other chats are being read.
      return pack({...page, chat_id: chatId, thread_head_position: anchor?.position ?? null,
                   thread_head_id: anchor?.id ?? null});
    }

    const pages = [];
    const deadline = Date.now() + 10_000;
    const byteLimit = (typeof CompressionStream === "function" ? 4 : 1) * 1024 * 1024;
    const encoder = new TextEncoder();
    const jobs = request.jobs ?? 1;
    let bytes = 0;
    for (let offset = 0; offset < candidates.length && Date.now() < deadline; offset += jobs) {
      const batch = await Promise.allSettled(candidates.slice(offset, offset + jobs).map(readFirstPage));
      for (const result of batch) {
        if (result.status !== "fulfilled" || !result.value) continue;
        const size = encoder.encode(result.value).length + 1;
        if (size > byteLimit) continue;
        if (bytes + size > byteLimit) return pages;
        pages.push(JSON.parse(result.value));
        bytes += size;
      }
    }
    return pages;
  }

  async function readHistoryBatch(readPage, before, deadline) {
    const maxPages = request.pages ?? 1;
    const first = await readPage(before, true);
    const complete = page => page.data_complete === true && page.missing_positions.length === 0;
    if (maxPages === 1 || first.next_before === null || !complete(first)) {
      return {...first, pages_scanned: 1};
    }

    const byteLimit = maxPages > 10 && typeof CompressionStream === "function"
      ? 4 * 1024 * 1024 : 1024 * 1024;
    const encoder = new TextEncoder();
    const initial = pack(first);
    let bytes = encoder.encode(initial).length;
    let cursor = first.next_before;
    // Later SDK calls can update objects in its cache. Keep each page as it was returned.
    const pages = [JSON.parse(initial)];
    const concurrency = maxPages > 10 && request.method === "messages" && !request.thread &&
      !request.unread && request.limit <= 50 ? 4 : 1;
    let requested = 1;
    batch: while (requested < maxPages && cursor !== null && bytes < byteLimit) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const positions = [cursor];
      const windowSize = Math.min(concurrency, maxPages - requested);
      for (let i = 1; i < windowSize; i += 1) {
        const position = cursor - i * request.limit;
        if (position <= 0) break;
        positions.push(position);
      }
      requested += positions.length;
      const snapshots = [];
      const reads = positions.map((position, i) => Promise.resolve()
        .then(() => readPage(position, false))
        .then(page => { snapshots[i] = pack(page); })
        .catch(error => {
          if (historyAccessCode(error) !== null) throw error;
        }));
      let timer;
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, remaining); });
        await Promise.race([Promise.all(reads), timeout]);
      } finally {
        clearTimeout(timer);
      }
      for (const [i, position] of positions.entries()) {
        // Unavailable slots can move the real cursor beyond the predicted one.
        if (cursor !== position) break;
        const snapshot = snapshots[i];
        if (snapshot === undefined) break batch;
        const page = JSON.parse(snapshot);
        if (request.unread && page.read_position !== first.read_position) {
          throw new Error("unread_position_changed");
        }
        if (!complete(page) || (page.next_before !== null && page.next_before >= cursor)) break batch;
        bytes += encoder.encode(snapshot).length;
        if (bytes > byteLimit) break batch;
        pages.push(page);
        cursor = page.next_before;
      }
    }

    // Keep the last confirmed cursor so the next request can retry a failed or oversized page.
    return {
      ...pages[0],
      items: pages.flatMap(page => page.items),
      next_before: cursor,
      invalid_positions: [...new Set(pages.flatMap(page => page.invalid_positions))],
      ...(first.thread_ids ? {thread_ids: [...new Set(pages.flatMap(page => page.thread_ids))]} : {}),
      ...(pages.at(-1).history_end_verified ? {history_end_verified: true} : {}),
      pages_scanned: pages.length,
    };
  }

  function threadUnreadFields(thread) {
    const positionCount = unreadCountByPosition(thread);
    const detailCount = numberOrNull(thread.newMessageCount);
    // The detail's zero is also returned for discussions that have unread replies.
    const count = positionCount ?? (detailCount > 0 ? detailCount : null);
    return {
      unread_count: count,
      unread_count_source: positionCount !== null ? "read_position" : count !== null ? "thread_detail" : null,
      unread_count_by_position: positionCount,
    };
  }

  function threadData(thread) {
    return {
      id: String(thread.id),
      chat_id: String(thread.channel.id),
      root_id: String(thread.rootMessageId),
      position: numberOrNull(thread.position),
      title: thread.subtitle ?? null,
      reply_count: numberOrNull(thread.replyCount),
      ...threadUnreadFields(thread),
      read_position: numberOrNull(thread.readPosition),
      last_message_id: webId(thread.lastVisibleMessageId ?? thread.lastMessageId),
      last_message_position: numberOrNull(thread.lastVisibleMessagePosition ?? thread.lastMessagePosition),
      followed: thread.isFollow ?? null,
    };
  }

  function threadDataFromHistory(thread, id) {
    if (!matchesThread(thread, id)) return null;
    const data = threadData(thread);
    if (data.position === null || data.position < 0 || data.reply_count === null || data.reply_count < 0 ||
        data.read_position === null || data.read_position < -2 ||
        data.last_message_position === null || data.last_message_position < -1 ||
        (data.last_message_position >= 0 && !data.last_message_id) || data.unread_count_by_position === null) {
      return null;
    }
    return data;
  }

  async function addThreadFeedUnread(call, commands, enums, threads) {
    const ids = [...new Set(threads.map(thread => thread.id))];
    const batches = [];
    for (let offset = 0; offset < ids.length; offset += 50) {
      batches.push(feedPreviewsById(call, commands, enums, ids.slice(offset, offset + 50)));
    }
    const previews = Object.assign({}, ...await Promise.all(batches));
    return threads.map(thread => {
      const preview = previews[thread.id];
      const ref = threadRefFromPreview(preview);
      if (ref?.chat !== thread.chat_id || ref.thread !== thread.id) return thread;
      const unreadCount = numberOrNull(preview.threadData.unreadCount);
      if (unreadCount === null || unreadCount < 0) return thread;
      return {...thread, unread_count: unreadCount, unread_count_source: "feed"};
    });
  }

  function isThreadGroup(chat, enums) {
    return Number.isInteger(chat.chatMode) && [enums.yDl?.THREAD, enums.yDl?.THREAD_V2].includes(chat.chatMode);
  }

  async function listThreads(call, commands, enums) {
    const deadline = Date.now() + 10_000;
    const chat = await getChat(call, commands);
    if (String(chat?.id) !== request.chat) throw new Error("messenger_chat_unavailable");
    if (request.by_position) return listThreadPositions(call, commands, enums, chat);
    if (isThreadGroup(chat, enums)) {
      return listChannelThreads(call, commands, enums, chat, deadline);
    }

    // A regular conversation exposes its discussion roots in the chat timeline.
    const readPage = async before => {
      const history = await readHistory(call, commands, enums, chat, before);
      const page = await chatHistoryPage(call, commands, history);
      const ids = threadsInTimeline(page.items);
      const embedded = history.response.entity?.threads ?? {};
      const verified = new Map();
      const missing = [];
      for (const id of ids) {
        const item = threadDataFromHistory(embedded[id], id);
        if (item) verified.set(id, item);
        else missing.push(id);
      }
      if (missing.length) {
        const threads = await readThreads(call, commands, missing);
        for (const id of missing) {
          if (matchesThread(threads[id], id)) verified.set(id, threadData(threads[id]));
        }
      }
      const items = ids.filter(id => verified.has(id)).map(id => verified.get(id));
      return {
        ...page,
        items,
        chat_id: request.chat,
        cursor_kind: "message_position",
        data_complete: page.data_complete === true && items.length === ids.length,
      };
    };
    const batch = await readHistoryBatch(readPage, request.before, deadline);
    return {...batch, items: await addThreadFeedUnread(call, commands, enums, batch.items)};
  }

  function threadHead(chat, enums) {
    const visibleId = webId(chat?.lastVisibleThreadId);
    const id = visibleId ?? webId(chat?.lastThreadId);
    const rawPosition = id && !visibleId ? chat?.lastThreadPosition : chat?.lastVisibleThreadPosition;
    const position = numberOrNull(rawPosition);
    if (!id && [0, -1].includes(position)) {
      const latest = numberOrNull(chat.lastThreadPosition) ?? -1;
      if (![0, -1].includes(latest)) return null;
      if (!isThreadGroup(chat, enums)) {
        // Ordinary chats can have numbered discussions even when both head fields are zero.
        return hasEmptyChatTimeline(chat) ? {id: null, position: -1} : null;
      }
      // A topic group with no head ID can still have a real topic in slot zero.
      return {id: null, position: Math.max(position, latest)};
    }
    if (id && position !== null && position >= 0 && position < Number.MAX_SAFE_INTEGER) return {id, position};
    return null;
  }

  async function fetchThreadPositions(call, command, channel, positions, strategy, threadGroup) {
    const fetch = async positions => ({positions, response: await call(command, {channel, positions, strategy})});
    const rejectedForMode = error => error?.code === 0 && error.status === 602 &&
      error.serverMessage === "chat not in thread mode";
    // Leave room for validation and serialization inside the browser call's timeout.
    const deadline = Date.now() + 10_000;
    try {
      return [await fetch(positions)];
    } catch (error) {
      if (historyAccessCode(error) !== null || error?.code !== 0) throw error;
      if (threadGroup || !rejectedForMode(error)) {
        throw new Error("thread_positions_unavailable");
      }
    }

    const split = range => {
      const middle = Math.ceil(range.length / 2);
      return [range.slice(0, middle), range.slice(middle)];
    };
    const pending = positions.length > 1 ? split(positions) : [];
    const found = [];
    let attemptsLeft = 32;
    while (pending.length && attemptsLeft > 0 && Date.now() < deadline) {
      const ranges = pending.splice(0, Math.min(4, attemptsLeft));
      attemptsLeft -= ranges.length;
      const replies = await Promise.allSettled(ranges.map(fetch));
      const smaller = [];
      for (const [i, reply] of replies.entries()) {
        if (reply.status === "fulfilled") {
          found.push(reply.value);
          continue;
        }
        const error = reply.reason;
        if (!rejectedForMode(error)) throw error;
        if (ranges[i].length > 1) smaller.push(...split(ranges[i]));
      }
      pending.unshift(...smaller);
    }
    return found;
  }

  async function readThreadPositions(call, commands, enums, type, positions, threadGroup) {
    const strategy = enums.RgN?.SYNC_SERVER_DATA;
    if (!commands.EX1?.endsWith("|GET_THREADS_BY_POSITIONS") || ![type, strategy].every(Number.isInteger)) {
      throw new Error("thread_positions_unavailable");
    }
    const batches = positions.length ? await fetchThreadPositions(
      call, commands.EX1, {id: request.chat, type}, positions, strategy, threadGroup,
    ) : [];
    const invalid = new Set();
    const rows = new Map();
    for (const {positions: requested, response} of batches) {
      const range = new Set(requested);
      for (const value of response.invalidPositions ?? []) {
        const position = numberOrNull(value);
        if (range.has(position)) invalid.add(position);
      }
      for (const [id, thread] of Object.entries(response.entity?.threads ?? {})) {
        const position = numberOrNull(thread?.position);
        if (!range.has(position) || !webId(id) || !matchesThread(thread, id) || thread.channel.type !== type) continue;
        if (rows.has(position) || invalid.has(position)) throw new Error("thread_positions_unavailable");
        rows.set(position, threadData(thread));
      }
    }
    return {rows, invalid};
  }

  async function listThreadPositions(call, commands, enums, chat) {
    const head = threadHead(chat, enums);
    const asked = request.positions ?? null;
    const threadGroup = isThreadGroup(chat, enums);
    if (!head && (threadGroup || (asked === null && request.before == null))) {
      throw new Error("messenger_thread_head_unavailable");
    }
    if (head?.position === -1) {
      return {
        chat_id: request.chat, cursor_kind: "thread_position", items: [], next_before: null,
        data_complete: asked === null, head_verified: asked === null && request.before === null ? true : null,
        missing_positions: asked ?? [], invalid_positions: [],
      };
    }

    const type = enums.YGr?.CHAT;
    const before = head ? Math.min(request.before ?? head.position + 1, head.position + 1) : (request.before ?? 0);
    const lower = Math.max(0, before - request.limit);
    const positions = asked ?? Array.from({length: before - lower}, (_, i) => before - i - 1);
    const live = head ? positions.filter(position => position <= head.position) : positions;
    const {rows, invalid} = await readThreadPositions(call, commands, enums, type, live, threadGroup);
    const newestPage = head !== null && positions.includes(head.position);
    if (newestPage && head.id && !rows.has(head.position) && !invalid.has(head.position)) {
      const thread = (await readThreads(call, commands, [head.id]))[head.id];
      if (matchesThread(thread, head.id) && thread.channel.type === type &&
          numberOrNull(thread.position) === head.position) {
        rows.set(head.position, threadData(thread));
      }
    }
    const items = positions.flatMap(position => rows.has(position) ? [rows.get(position)] : []);
    const missing = positions.filter(position => !rows.has(position) && !invalid.has(position));
    let headVerified = null;
    if (newestPage) {
      headVerified = head.id ? rows.get(head.position)?.id === head.id :
        rows.has(head.position) || invalid.has(head.position);
    }
    return {
      chat_id: request.chat, cursor_kind: "thread_position",
      items: await addThreadFeedUnread(call, commands, enums, items),
      next_before: asked === null ? lower || null : null,
      data_complete: missing.length === 0 && headVerified !== false,
      head_verified: headVerified,
      missing_positions: missing,
      invalid_positions: [...invalid],
    };
  }

  async function listChannelThreads(call, commands, enums, chat, deadline) {
    if (!commands.h4w?.endsWith("|GET_CHANNEL_THREADS")) throw new Error("thread_channel_list_unavailable");
    const headId = webId(chat.lastVisibleThreadId);
    const latest = numberOrNull(chat.lastVisibleThreadPosition);
    const unanchored = headId ? null : threadHead(chat, enums);
    if (unanchored?.id === null) {
      const page = await listThreadPositions(call, commands, enums, chat);
      return {
        ...page, history_max_position: unanchored.position,
        ...(unanchored.position === -1 ? {history_end_verified: true} : {}),
      };
    }
    if (!headId || latest === null || latest < 0 || latest >= Number.MAX_SAFE_INTEGER) {
      throw new Error("messenger_thread_head_unavailable");
    }
    let channelType;
    try {
      channelType = (await getThread(call, commands, headId)).channel.type;
    } catch (error) {
      if (error.message !== "thread_not_in_chat_or_unavailable" || !Number.isInteger(enums.YGr?.CHAT)) throw error;
      channelType = enums.YGr.CHAT;
    }
    const before = Math.min(request.before ?? latest + 1, latest + 1);
    const readPage = cursor => readChannelThreadPage(
      call, commands, enums, channelType, cursor, cursor === latest + 1 ? headId : null,
    );
    const batch = await readHistoryBatch(readPage, before, deadline);
    return {...batch, items: await addThreadFeedUnread(call, commands, enums, batch.items)};
  }

  async function readChannelThreadPage(call, commands, enums, channelType, before, expectedHead) {
    const response = await call(commands.h4w, {
      channel: {id: request.chat, type: channelType},
      count: request.limit, position: before,
      strategy: enums.RgN.SYNC_SERVER_DATA, scene: enums._8F.PREVIOUS_PAGE, needResponse: true,
    });
    const records = response.threadItems ?? [];
    const items = [];
    const hidden = [];
    const invalidPositions = new Set((response.invalidPositions ?? []).map(numberOrNull)
      .filter(position => position !== null && position >= 0 && position < before));
    for (const row of records) {
      const id = webId(row.itemId);
      const thread = id ? response.entity?.threads?.[id] : null;
      const position = numberOrNull(row.position ?? thread?.position);
      if (!id || position === null || position < 0 || position >= before ||
          position !== numberOrNull(thread?.position) || thread?.channel?.type !== channelType) {
        continue;
      }
      if (matchesThread(thread, id)) items.push(threadData(thread));
      else if (String(thread?.id) === id && String(thread?.channel?.id) === request.chat &&
          thread.isVisible === false && !webId(thread.rootMessageId)) {
        hidden.push(position);
      }
    }
    const unconfirmed = [...new Set(hidden)].filter(position => !invalidPositions.has(position));
    if (unconfirmed.length && commands.EX1?.endsWith("|GET_THREADS_BY_POSITIONS")) {
      try {
        const check = await call(commands.EX1, {
          channel: {id: request.chat, type: channelType}, positions: unconfirmed,
          strategy: enums.RgN.SYNC_SERVER_DATA,
        });
        for (const raw of check.invalidPositions ?? []) {
          const position = numberOrNull(raw);
          if (unconfirmed.includes(position)) invalidPositions.add(position);
        }
      } catch (error) {
        if (historyAccessCode(error) !== null) throw error;
        // Unconfirmed positions keep the page incomplete.
      }
    }
    const confirmedHidden = hidden.filter(position => invalidPositions.has(position));
    items.sort((a, b) => b.position - a.position);
    const valid = items.slice(0, request.limit);
    const unavailable = [...invalidPositions];
    const oldest = valid.at(-1)?.position ?? unavailable.reduce((lower, pos) => Math.min(lower, pos), before);
    const maxPosition = before - 1;
    const reachedStart = !unexplainedHistoryPositions(valid, unavailable, maxPosition, 0);
    const lower = reachedStart || oldest === before ? 0 : oldest;
    const unexplained = unexplainedHistoryPositions(valid, unavailable, maxPosition, lower);
    const headVerified = expectedHead ? valid.some(item => item.id === expectedHead && item.position === before - 1) : null;
    const missing = response.missingPositions ?? [];
    const positionsAreUnique = new Set(items.map(item => item.position)).size === items.length;
    const primary = {
      chat_id: request.chat,
      cursor_kind: "thread_position",
      items: valid,
      next_before: lower || null,
      data_complete: response.dataComplete === true && headVerified !== false &&
        records.length === items.length + confirmedHidden.length && positionsAreUnique && !missing.length && !unexplained,
      head_verified: headVerified,
      missing_positions: missing,
      invalid_positions: unavailable,
      history_max_position: maxPosition,
      ...(unexplained ? {unexplained_positions: unexplained} : {}),
    };
    if (primary.data_complete) return primary;

    // Verify a bounded range directly when the catalogue leaves positions unexplained.
    const fallbackLower = Math.max(0, before - request.limit);
    const positions = Array.from({length: before - fallbackLower}, (_, i) => maxPosition - i);
    try {
      const direct = await readThreadPositions(call, commands, enums, channelType, positions, true);
      const directHead = expectedHead ? direct.rows.get(maxPosition)?.id === expectedHead : null;
      if (directHead === false || direct.rows.size + direct.invalid.size !== positions.length) return primary;
      return {
        chat_id: request.chat, cursor_kind: "thread_position", history_max_position: maxPosition,
        items: positions.flatMap(pos => direct.rows.has(pos) ? [direct.rows.get(pos)] : []),
        next_before: fallbackLower || null, data_complete: true, head_verified: directHead,
        missing_positions: [], invalid_positions: [...direct.invalid],
      };
    } catch (error) {
      if (historyAccessCode(error) !== null) throw error;
      return primary;
    }
  }

  function threadHistoryItem(message, position, itemType, isRoot) {
    return {
      id: String(message.id),
      position,
      chat_position: numberOrNull(message.position),
      item_type: itemType ?? null,
      is_root: isRoot,
      message: messageData(message),
    };
  }

  function fetchThreadMessages(call, commands, enums, threadId, before, count) {
    return call(commands.A4Z, {
      threadId, count, position: before,
      strategy: enums.RgN.SYNC_SERVER_DATA, scene: enums._8F.PREVIOUS_PAGE, needResponse: true,
    });
  }

  async function readThreadReplyPositions(call, commands, enums, thread, {before, limit, original, primaryItems}) {
    if (!commands.wlm?.endsWith("|GET_THREAD_MESSAGES_BY_POSITIONS")) return null;
    const lower = Math.max(0, before - limit);
    const positions = Array.from({length: before - lower}, (_, index) => lower + index);
    if (!positions.length) return {items: [], invalidPositions: [], messages: {}, lower};
    const reply = await call(commands.wlm, {
      threadId: String(thread.id), positions, strategy: enums.RgN.SYNC_SERVER_DATA,
    });
    const messages = reply.entity?.messages ?? {};
    const requested = new Set(positions);
    const invalid = new Set((reply.invalidPositions ?? []).map(numberOrNull).filter(pos => requested.has(pos)));
    const originalTypes = new Map((original?.messageItems ?? []).map(row => [String(row.itemId), row.itemType]));
    const known = new Map(primaryItems.filter(item => requested.has(item.position)).map(item => [item.position, item]));
    const found = new Map();
    for (const [id, message] of Object.entries(messages)) {
      const position = numberOrNull(message?.threadPosition);
      if (!requested.has(position) || id === String(thread.rootMessageId) || !webId(id) ||
          !matchesThreadMessage(message, id, thread)) continue;
      const earlier = known.get(position);
      if (found.has(position) || invalid.has(position) || (earlier && earlier.id !== id)) return null;
      found.set(position, earlier ?? threadHistoryItem(message, position, originalTypes.get(id), false));
    }
    if (found.size + invalid.size !== positions.length || [...known.keys()].some(pos => invalid.has(pos))) return null;
    return {items: [...found.values()].sort((a, b) => b.position - a.position),
            invalidPositions: [...invalid], messages, lower};
  }

  async function readThreadHistory(call, commands, enums, cursor, query = request, knownThread = null) {
    if (!commands.A4Z?.endsWith("|GET_THREAD_MESSAGES_V2")) throw new Error("messenger_build_unsupported");
    const {thread: threadId, limit, unread, unread_replies_only: repliesOnly} = query;
    const thread = knownThread ?? await getThread(call, commands, threadId);
    const rootId = String(thread.rootMessageId);
    const latest = numberOrNull(thread.lastVisibleMessagePosition ?? thread.lastMessagePosition);
    if (latest === null || latest < -1 || latest >= Number.MAX_SAFE_INTEGER) {
      throw new Error("messenger_thread_head_unavailable");
    }
    const before = Math.min(cursor ?? latest + 1, latest + 1);
    const includeUnreadRoot = unread && !repliesOnly && numberOrNull(thread.readPosition) === -2;
    const headId = webId(thread.lastVisibleMessageId ?? thread.lastMessageId);
    let response;
    let fetchError;
    try {
      response = await fetchThreadMessages(call, commands, enums, threadId, before, limit);
    } catch (error) {
      if ((error?.data?.code ?? error?.code) !== 100000) throw error;
      fetchError = error;
    }

    async function historyPage({items, nextBefore, invalidPositions, missingPositions, complete, messages, unexplained = 0}) {
      if (nextBefore === null && !unexplained && (!unread || includeUnreadRoot)) {
        let root = messages[rootId];
        if (!matchesThreadMessage(root, rootId, thread)) {
          try {
            root = await readMessage(call, commands, rootId);
          } catch (error) {
            if ((error?.data?.code ?? error?.code) !== 100000) throw error;
          }
        }
        if (matchesThreadMessage(root, rootId, thread)) {
          items.push(threadHistoryItem(root, -1, null, true));
        } else {
          missingPositions.push(-1);
        }
      }
      const hasHead = latest === -1 && unread ? items.every(item => item.is_root) : items.some(item =>
        latest === -1 ? item.is_root : item.position === latest && (!headId || item.id === headId)
      );
      const headVerified = cursor === null ? hasHead : null;
      return {
        chat_id: request.chat,
        thread_id: threadId,
        root_id: rootId,
        items,
        next_before: nextBefore,
        data_complete: complete && headVerified !== false && !missingPositions.length && !unexplained,
        head_verified: headVerified,
        history_max_position: before - 1,
        missing_positions: missingPositions,
        invalid_positions: invalidPositions,
        ...(unexplained ? {unexplained_positions: unexplained} : {}),
      };
    }

    let page;
    if (response) {
      const messages = response.entity?.messages ?? {};
      const replies = (response.messageItems ?? []).filter(item => String(item.itemId) !== rootId);
      const items = [];
      for (const row of replies) {
        const id = webId(row.itemId);
        const message = id ? messages[id] : null;
        const position = numberOrNull(message?.threadPosition);
        if (id && matchesThreadMessage(message, id, thread) &&
            position !== null && position >= 0 && position < before) {
          items.push(threadHistoryItem(message, position, row.itemType, false));
        }
      }
      items.sort((a, b) => b.position - a.position);
      const valid = items.slice(0, limit);
      const oldest = valid.at(-1)?.position;
      const invalid = response.invalidPositions ?? [];
      const distinct = new Set(items.map(item => item.position)).size === items.length;
      const unexplained = unexplainedHistoryPositions(valid, invalid, before - 1, valid.length ? null : 0);
      const reachedRoot = (!valid.length && !unexplained) || (oldest === 0 && valid.length < limit);
      const complete = response.dataComplete === true && items.length === replies.length && distinct;
      page = await historyPage({items: valid, nextBefore: reachedRoot ? null : oldest ?? null,
        invalidPositions: invalid, missingPositions: [...(response.missingPositions ?? [])],
        complete, messages, unexplained});
    }
    if (!page?.data_complete) {
      try {
        const verified = await readThreadReplyPositions(call, commands, enums, thread, {
          before, limit, original: response, primaryItems: page?.items ?? [],
        });
        if (verified) {
          const {items, invalidPositions, messages, lower} = verified;
          const nextBefore = lower === 0 && items.length < limit ? null : lower;
          const repaired = await historyPage({items, nextBefore, invalidPositions, missingPositions: [],
            complete: true, messages});
          if (repaired.data_complete) page = repaired;
        }
      } catch (error) {
        if (!page && historyAccessCode(error) !== null) throw error;
      }
    }
    if (!page && cursor === null && !unread && limit === 1 && latest >= 0 && request.include_thread_head_on_error) {
      return historyPage({items: [], nextBefore: null, invalidPositions: [], missingPositions: [latest],
        complete: false, messages: {}, unexplained: 1});
    }
    if (!page) throw fetchError;
    if (!unread) return page;
    const unreadCount = repliesOnly ? null : unreadCountByPosition(thread);
    return unreadHistoryPage(page, thread.readPosition, unreadCount, includeUnreadRoot);
  }

  async function readArchiveDiscussionHistories(call, commands, enums) {
    const ids = [...new Set(request.ids)];
    const threads = await readThreads(call, commands, ids);
    const byteLimit = (typeof CompressionStream === "function" ? 4 : 1) * 1024 * 1024;
    const encoder = new TextEncoder();
    const deadline = Date.now() + 10_000;
    const pages = [];
    let bytes = 0;
    // A conversation uses one history reader even when multiple conversations run together.
    for (const id of ids) {
      if (Date.now() >= deadline) break;
      if (!matchesThread(threads[id], id)) continue;
      try {
        const query = {thread: id, limit: request.limit};
        const page = await readThreadHistory(call, commands, enums, null, query, threads[id]);
        if (page.data_complete !== true || page.head_verified !== true) continue;
        const snapshot = pack(page);
        const size = encoder.encode(snapshot).length + 1;
        if (size > byteLimit) continue;
        if (bytes + size > byteLimit) break;
        pages.push(JSON.parse(snapshot));
        bytes += size;
      } catch {
        // The normal history reader reports the error for this discussion.
      }
    }
    return pages;
  }

  function buildRichText(text, enums) {
    // Convert lightweight Markdown (headings, bullets, **bold**, *italic*, `code`, [label](https://...))
    // into native Feishu POST (type 2) richText paragraphs with native style runs.
    const postType = Number.isInteger(enums.IRZ?.POST) ? enums.IRZ.POST : 2;
    const textTag = enums.CUq.TEXT;
    const pTag = Number.isInteger(enums.CUq?.P) ? enums.CUq.P : 3;
    const aTag = Number.isInteger(enums.CUq?.A) ? enums.CUq.A : 6;
    let seq = 0;
    const nextId = () => String(++seq);
    const elements = {};
    const elementIds = [];
    const plainLines = [];
    const addText = (content, style = {}) => {
      const id = nextId();
      elements[id] = {tag: textTag, property: {text: {content}}, childIds: [], style, styleKeys: [], wideStyle: {...style}};
      return id;
    };
    const addAnchor = (label, href) => {
      const id = nextId();
      elements[id] = {
        tag: aTag, property: {anchor: {href, content: label, textContent: label}},
        childIds: [], style: {}, styleKeys: [], wideStyle: {},
      };
      return id;
    };
    const inlinePattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`|\*([^*\s](?:[^*\n]*[^*\s])?)\*/g;
    for (const rawLine of String(text).replace(/\r\n?/g, "\n").split("\n")) {
      const pid = nextId();
      const childIds = [];
      let line = rawLine;
      let forceBold = false;
      const heading = line.match(/^#{1,6}\s+(.+)$/);
      if (heading) {
        line = heading[1].trim();
        forceBold = true;
      } else {
        const bullet = line.match(/^(\s*)[-*]\s+(.+)$/);
        if (bullet) line = bullet[1] + "• " + bullet[2];
      }
      const linePlain = [];
      if (line.length) {
        const baseStyle = forceBold ? {fontWeight: "bold"} : {};
        let last = 0;
        for (const match of line.matchAll(inlinePattern)) {
          const index = match.index;
          if (index > last) {
            const plain = line.slice(last, index);
            childIds.push(addText(plain, baseStyle));
            linePlain.push(plain);
          }
          if (match[1] !== undefined) {
            childIds.push(addAnchor(match[1], match[2]));
            linePlain.push(match[1]);
          } else if (match[3] !== undefined) {
            childIds.push(addText(match[3], {fontWeight: "bold"}));
            linePlain.push(match[3]);
          } else if (match[4] !== undefined) {
            childIds.push(addText(match[4], baseStyle));
            linePlain.push(match[4]);
          } else if (match[5] !== undefined) {
            childIds.push(addText(match[5], {...baseStyle, fontStyle: "italic"}));
            linePlain.push(match[5]);
          }
          last = index + match[0].length;
        }
        if (last < line.length) {
          const tail = line.slice(last);
          childIds.push(addText(tail, baseStyle));
          linePlain.push(tail);
        }
      }
      elements[pid] = {tag: pTag, property: {paragraph: {}}, childIds, style: {}, styleKeys: [], wideStyle: {}};
      elementIds.push(pid);
      plainLines.push(linePlain.join(""));
    }
    const plainText = plainLines.join("\n");
    return {type: postType, richText: {elementIds, innerText: plainText, elements}, plainText};
  }

  function matchesSentText(stored, messageId, senderId, threadId, expectedPlain = null, allowNewThread = false) {
    const rich = stored?.content?.richText;
    let textMatches;
    if (expectedPlain !== null) {
      textMatches = pushRichText(rich).trim() === expectedPlain.trim();
    } else {
      const elementIds = rich?.elementIds ?? [];
      // The server can leave innerText empty. This request sends one text element.
      textMatches = elementIds.length === 1
        ? rich.elements?.[elementIds[0]]?.property?.text?.content === request.text
        : elementIds.length === 0 && rich?.innerText === request.text;
    }
    const threadMatches = allowNewThread && !threadId ? true : webId(stored?.threadId) === threadId;
    return String(stored?.id) === messageId && String(stored?.chatId) === request.chat &&
      webId(stored?.parentId) === request.to && threadMatches &&
      String(stored?.fromId ?? stored?.senderId ?? stored?.from) === senderId && textMatches;
  }

  async function findSendReceipt(call, commands, enums, chat, thread, deadline, verified) {
    let before = null;
    if (thread) {
      if (!commands.A4Z?.endsWith("|GET_THREAD_MESSAGES_V2")) return null;
      const latest = numberOrNull(thread.lastVisibleMessagePosition ?? thread.lastMessagePosition);
      if (latest === null || latest < 0 || latest >= Number.MAX_SAFE_INTEGER) return null;
      before = latest + 1;
    }
    for (let page = 0; page < 5 && Date.now() < deadline; page += 1) {
      const response = thread ? await fetchThreadMessages(call, commands, enums, String(thread.id), before, request.limit)
        : (await readHistory(call, commands, enums, chat, before)).response;
      let oldest = before ?? Number.MAX_SAFE_INTEGER;
      for (const row of response.messageItems ?? []) {
        const stored = response.entity?.messages?.[row.itemId];
        if (String(stored?.id) === String(row.itemId)) {
          const receipt = verified(stored);
          if (receipt) return receipt;
        }
        const position = numberOrNull(thread ? stored?.threadPosition : row.position);
        if (position !== null && position >= 0) oldest = Math.min(oldest, position);
      }
      if (oldest === 0 || oldest >= (before ?? Number.MAX_SAFE_INTEGER)) break;
      before = oldest;
    }
    return null;
  }

  async function readSendReceipt(load, call, commands, enums) {
    const senderId = accountId(load);
    const expectedPlain = request.format === "markdown" && Number.isInteger(enums.CUq?.TEXT)
      ? buildRichText(request.text, enums).plainText : null;
    const allowNewThread = request.reply_in_thread === true;
    const verified = (stored, threadId, rootId) => {
      const id = webId(stored?.id);
      if (!id || String(stored.cid ?? "") !== request.request_id ||
          !matchesSentText(stored, id, senderId, threadId, expectedPlain, allowNewThread)) return null;
      if (rootId && webId(stored.rootId) !== rootId) return null;
      const confirmedThread = threadId ?? webId(stored?.threadId);
      return {
        status: "read_back_verified", operation: "SEND_MESSAGE_V2", request_id: request.request_id,
        message_id: id, sender_id: senderId, chat_id: request.chat, parent_id: request.to,
        root_id: webId(stored.rootId), ...(confirmedThread ? {thread_id: confirmedThread} : {}),
      };
    };
    const unconfirmed = {status: "unconfirmed", request_id: request.request_id};
    if (request.message_id) {
      const stored = await readMessage(call, commands, request.message_id);
      return String(stored?.id) === request.message_id
        ? verified(stored, request.thread ?? null, request.root_id) ?? unconfirmed : unconfirmed;
    }

    const chat = await getChat(call, commands);
    if (String(chat?.id) !== request.chat) return unconfirmed;
    let targets = [null];
    if (request.thread) {
      targets = [await getThread(call, commands, request.thread)];
    } else if (request.to) {
      try {
        const parent = await readMessage(call, commands, request.to);
        if (matchesReplyTarget(parent)) {
          const thread = await replyThread(call, commands, parent);
          if (thread) targets.unshift(thread);
        }
      } catch {
        // An older main-timeline receipt may still be readable when its original target is gone.
      }
    }
    const deadline = Date.now() + 10_000;
    for (const thread of targets) {
      const threadId = webId(thread?.id);
      const rootId = request.root_id ?? webId(thread?.rootMessageId);
      try {
        const receipt = await findSendReceipt(call, commands, enums, chat, thread, deadline,
          stored => verified(stored, threadId, rootId));
        if (receipt) return receipt;
      } catch (error) {
        if (request.thread || !thread) throw error;
        // An inferred discussion can become unavailable while an older main-timeline receipt remains visible.
      }
    }
    return unconfirmed;
  }

  async function sendText(load, call, commands, enums) {
    if (!commands.R8F?.endsWith("|MGET_MESSAGES") || !commands.IH9?.endsWith("|SEND_MESSAGE_V2") ||
        !Number.isInteger(enums.IRZ?.TEXT) || !Number.isInteger(enums.CUq?.TEXT)) {
      throw new Error("messenger_build_unsupported");
    }
    const senderId = accountId(load);
    const chat = await getChat(call, commands);
    if (String(chat?.id) !== request.chat || ![1, 2].includes(chat?.type) || chat.isCrypto) {
      throw new Error("unsupported_or_unverified_chat");
    }

    let parent = null;
    if (request.to !== null) {
      parent = await readMessage(call, commands, request.to);
      if (!matchesReplyTarget(parent)) {
        throw new Error("reply_message_not_in_chat");
      }
    }
    const thread = await replyThread(call, commands, parent);
    const threadId = webId(thread?.id);
    const wantNewThread = Boolean(parent && !thread && request.reply_in_thread === true && chat.type === 2);
    const rootId = thread ? String(thread.rootMessageId) : webId(parent?.rootId) ?? request.to;
    const result = {
      chat_id: request.chat,
      chat_type: chat.type === 1 ? "p2p" : "group",
      parent_id: request.to,
      root_id: rootId,
      request_id: request.request_id,
      operation: "SEND_MESSAGE_V2",
      ...(thread ? {thread_id: threadId, is_reply_in_thread: thread.isReplyInThread === true}
        : wantNewThread ? {is_reply_in_thread: true} : {}),
    };

    const text = request.text;
    const built = request.format === "markdown" ? buildRichText(text, enums) : null;
    const plainText = built ? built.plainText : null;
    const richText = built ? built.richText : {
      elementIds: ["1"],
      innerText: text,
      elements: {"1": {tag: enums.CUq.TEXT, property: {text: {content: text}}, childIds: [], style: {}}},
    };
    const payload = {
      chatId: request.chat,
      type: built ? built.type : enums.IRZ.TEXT,
      content: built ? {title: "", richText} : {richText},
      cid: request.request_id,
      shouldNotify: true,
      isAnonymous: false,
      ...(parent ? {parentId: request.to, rootId} : {}),
      ...(thread ? {threadId, isReplyInThread: thread.isReplyInThread === true}
        : wantNewThread ? {isReplyInThread: true} : {}),
    };
    if (request.dry_run) return {...result, status: "prepared"};
    if (accountId(load) !== senderId) throw new Error("messenger_account_changed");
    let accepted;
    try {
      accepted = await call(commands.IH9, payload);
    } catch (error) {
      return {...result, status: "unconfirmed", code: Number.isInteger(error?.code) ? error.code : null};
    }
    const messageId = webId(accepted?.messageId);
    if (!messageId) return {...result, status: "unconfirmed"};
    try {
      const stored = await readMessage(call, commands, messageId);
      if (matchesSentText(stored, messageId, senderId, threadId, plainText, wantNewThread) &&
          (!thread || webId(stored.rootId) === rootId)) {
        const confirmedThread = threadId ?? webId(stored?.threadId);
        return {
          ...result, status: "read_back_verified", message_id: messageId, sender_id: senderId,
          ...(confirmedThread ? {thread_id: confirmedThread} : {}),
        };
      }
      return {...result, status: "unconfirmed", message_id: messageId};
    } catch {
      // Readback failed or timed out after the send was dispatched; surface
      // `unconfirmed` so the CDP bridge reports `-32007 ambiguous_write`.
      return {...result, status: "unconfirmed", message_id: messageId};
    }
  }

  function pushRichText(rich) {
    if (!rich || typeof rich !== "object") return "";
    if (typeof rich.innerText === "string" && rich.innerText.trim()) return rich.innerText;
    const roots = Array.isArray(rich.elementIds) ? rich.elementIds : null;
    const elements = rich.elements && typeof rich.elements === "object" ? rich.elements : null;
    if (!roots || !elements) return "";
    const pending = [...roots].reverse();
    const seen = new Set();
    const pieces = [];
    while (pending.length) {
      const key = pending.pop();
      if (typeof key !== "string" || seen.has(key)) continue;
      seen.add(key);
      const node = elements[key];
      if (!node || typeof node !== "object") continue;
      const properties = node.property;
      if (properties && typeof properties === "object") {
        if (typeof properties.text?.content === "string") pieces.push(properties.text.content);
        if (properties.anchor && typeof properties.anchor === "object") {
          const piece = properties.anchor.textContent || properties.anchor.content || properties.anchor.href;
          if (typeof piece === "string" && piece) pieces.push(piece);
        }
        if (pieces.length && ("paragraph" in properties || "li" in properties)) pieces.push("\n");
      }
      if (Array.isArray(node.childIds)) {
        for (let i = node.childIds.length - 1; i >= 0; i--) pending.push(node.childIds[i]);
      }
    }
    return pieces.join("");
  }

  function pushText(message) {
    // Only extract plain text from ordinary text/post messages (type 4/2) to keep push logs compact.
    const kind = message?.type;
    if (kind !== undefined && kind !== null && kind !== 2 && kind !== 4) return null;
    const content = message?.content ?? message?.body ?? message?.text;
    if (typeof content === "string") return content.trim() ? content.slice(0, 8000) : null;
    if (!content || typeof content !== "object") return null;
    if (content.mergeForwardContent || content.shareChatId || content.shareUserCardInfo || content.image ||
        content.card || content.jsonContent || content.cardJson || content.mime || "size" in content) {
      return null;
    }
    const rich = pushRichText(content.richText);
    const title = typeof content.title === "string" ? content.title.trim() : "";
    let text = rich.trim() ? rich : (typeof content.text === "string" ? content.text : "");
    if (title && text && !text.trim().startsWith(title)) text = `${title}\n${text}`;
    return text.trim() ? text.slice(0, 8000) : null;
  }

  function pushMessageSummary(message, flags) {
    if (flags.is_recalled || flags.is_deleted) return null;
    const text = pushText(message);
    if (text === null) return null;
    return {
      type: message.type ?? null,
      sender_id: message.fromId ?? message.senderId ?? message.from ?? null,
      created_at: message.createTime ?? null,
      thread_id: message.threadId ?? null,
      parent_id: message.parentId ?? null,
      root_id: message.rootId ?? null,
      content: text,
    };
  }

  function listenForPushes(load, sdk, commands, enums, add, recover) {
    if (typeof sdk.on !== "function" || typeof sdk.AU !== "function" ||
        !commands.XeY?.endsWith("|PUSH_MESSAGES_V2") || !commands.Cw4?.endsWith("|PUSH_FEED_ENTITY_PREVIEWS")) {
      throw new Error("messenger_build_unsupported");
    }
    const messages = (packet) => {
      for (const message of Object.values(packet?.content?.entity?.messages ?? {})) {
        if (!message?.id || !message.chatId) continue;
        const thread = webId(message.threadId);
        const threadPosition = numberOrNull(message.threadPosition);
        const flags = messageChangeFlags(message);
        const changed = Object.values(flags).includes(true);
        const summary = pushMessageSummary(message, flags);
        add({
          type: "message.pushed",
          event_id: `message.pushed/${message.chatId}/${message.id}/${message.updateTime ?? "0"}`,
          chat_id: String(message.chatId),
          message_id: String(message.id),
          position: numberOrNull(message.position),
          ...(thread ? {thread_id: thread} : {}),
          ...(thread && threadPosition !== null && threadPosition >= -1
            ? {thread_position: threadPosition} : {}),
          ...(changed ? {...flags, updated_at: numberOrNull(message.updateTime)} : {}),
          ...(summary ? {message: summary} : {}),
        });
      }
    };
    const feed = (packet) => {
      for (const update of Object.values(packet?.content?.updatedFeeds ?? {})) {
        const preview = update?.preview;
        const ref = threadRefFromPreview(preview);
        if (ref) {
          const unread = numberOrNull(preview.threadData.unreadCount);
          add({
            type: "thread.preview_pushed",
            event_id: crypto.randomUUID(),
            chat_id: ref.chat,
            thread_id: ref.thread,
            last_message_position: null,
            unread_count: unread,
            unread_count_source: unread !== null ? "feed" : null,
            read_position: null,
          });
        }
        if (!preview?.feedId || !preview.chatData) continue;
        const chat = chatFromPreview(preview, enums);
        add({
          type: "chat.preview_pushed",
          event_id: crypto.randomUUID(),
          chat_id: chat.id,
          unread_count: chat.unread_count,
          unread_count_source: chat.unread_count_source,
          read_position: chat.read_position,
          red_badge: chat.red_badge,
        });
      }
    };
    const threadPreviews = (packet) => {
      const previews = packet?.content?.threads ?? packet?.content?.entity?.threads ?? {};
      for (const thread of Object.values(previews)) {
        const id = webId(thread?.id);
        const chat = webId(thread?.channel?.id);
        if (!id || !chat) continue;
        add({
          type: "thread.preview_pushed",
          event_id: crypto.randomUUID(),
          chat_id: chat,
          thread_id: id,
          last_message_position: numberOrNull(thread.lastVisibleMessagePosition ?? thread.lastMessagePosition),
          ...threadUnreadFields(thread),
          read_position: numberOrNull(thread.readPosition),
        });
      }
    };
    const options = {usePacket: true};
    const listeners = [[commands.XeY, messages], [commands.Cw4, feed]];
    const threadCommand = Object.values(commands).find(
      command => typeof command === "string" && command.endsWith("|PUSH_THREADS"),
    );
    if (threadCommand) listeners.push([threadCommand, threadPreviews]);
    const dispose = [];
    const removeListeners = () => {
      for (const remove of dispose.splice(0).reverse()) {
        try {
          remove();
        } catch {
          // A stale SDK listener must not prevent the other listeners from being removed.
        }
      }
    };
    try {
      for (const [command, callback] of listeners) {
        sdk.on(command, callback, options);
        dispose.push(() => sdk.AU(command, callback, options));
      }
      const offline = recover && load.m[299480] ? load(299480) : null;
      if (typeof offline?.IL === "function" && offline.jK) {
        const remove = offline.IL(event => {
          if (event?.status === offline.jK.SDK_RECONNECT || event?.status === offline.jK.DONE) recover();
        });
        if (typeof remove === "function") dispose.push(remove);
      }
    } catch (error) {
      removeListeners();
      throw error;
    }
    return removeListeners;
  }

  function handlePush(load, sdk, commands, enums) {
    const key = Symbol.for("persona.web.push.subscriptions");
    const subscriptions = globalThis[key] ??= new Map();
    let subscription = subscriptions.get(request.subscription);
    if (request.method === "push_stop") {
      subscription?.stop();
      return {stopped: Boolean(subscription)};
    }

    const chatId = request.chat ?? null;
    const owner = accountScope(load);
    if (subscription && subscription.scope !== owner) {
      subscription.stop();
      if (subscription.scope) throw new Error("messenger_account_changed");
      subscription = null;
    }
    if (subscription && (subscription.chat ?? null) !== chatId) {
      throw new Error("push_subscription_scope_mismatch");
    }
    const started = !subscription;
    if (started) {
      subscription = {chat: chatId, scope: owner, events: [], dropped: 0, recovery: false};
      const ownsAccount = () => {
        try {
          return accountScope(load) === owner;
        } catch {
          return false;
        }
      };
      const add = (event) => {
        if (chatId !== null && event.chat_id !== chatId) return;
        if (!ownsAccount()) {
          subscription.recovery = true;
          return;
        }
        if (subscription.events.length === 2048) {
          subscription.events.shift();
          subscription.dropped += 1;
        }
        subscription.events.push(event);
      };
      const removeListeners = listenForPushes(load, sdk, commands, enums, add,
                                              request.scope ? () => { subscription.recovery = true; } : null);
      subscription.stop = () => {
        clearTimeout(subscription.timer);
        subscriptions.delete(request.subscription);
        removeListeners();
      };
      subscriptions.set(request.subscription, subscription);
    }

    if (request.scope && !subscription.checkNetwork && typeof globalThis.addEventListener === "function") {
      // Install on an existing retained subscription too, so upgrades do not require a page reload.
      const observe = event => {
        if (event?.isTrusted === false) return;
        const online = event?.type === "offline" ? false : event?.type === "online" ? true : globalThis.navigator?.onLine;
        if (typeof online !== "boolean") return;
        if (online && subscription.online === false) subscription.recovery = true;
        subscription.online = online;
      };
      globalThis.addEventListener("offline", observe);
      globalThis.addEventListener("online", observe);
      const stop = subscription.stop;
      subscription.stop = () => {
        globalThis.removeEventListener("offline", observe);
        globalThis.removeEventListener("online", observe);
        stop();
      };
      subscription.checkNetwork = observe;
    }
    subscription.checkNetwork?.();

    clearTimeout(subscription.timer);
    subscription.timer = setTimeout(subscription.stop, request.idle_ms);
    if (request.retain_batch) {
      if (subscription.batch && subscription.batch.batch_id === request.acknowledged_batch) subscription.batch = null;
      if (subscription.batch) return subscription.batch;
    }
    const dropped = subscription.dropped;
    const recovery = subscription.recovery;
    subscription.dropped = 0;
    subscription.recovery = false;
    const result = {
      started, dropped, events: subscription.events.splice(0),
      ...(request.scope ? {recovery} : {}),
    };
    if (request.retain_batch) {
      result.retained = true;
      if (result.events.length || dropped || recovery) {
        result.batch_id = crypto.randomUUID().replaceAll("-", "");
        subscription.batch = result;
      }
    }
    return result;
  }

  // The Playwright worker receives pushes as they arrive. A batch stays in the page until Persona commits it.
  function attachPushPipe(load, sdk, commands, enums) {
    if (typeof request.binding !== "string" || !/^[A-Za-z_$][\w$]{0,63}$/.test(request.binding) ||
        typeof globalThis[request.binding] !== "function") {
      throw new Error("push_binding_unavailable");
    }
    const key = Symbol.for("persona.web.push.pipe");
    const owner = accountScope(load);
    const binding = globalThis[request.binding];
    const current = globalThis[key];
    if (current && current.scope === owner && current.binding === binding) return {attached: false};
    current?.stop();
    // Waiting events are keyed so that repeated updates of one message, topic or chat keep only the latest state.
    const pipe = {scope: owner, binding, events: new Map(), dropped: 0, recovery: false, pending: null, timer: null};
    const coalesceKey = event => ({
      "message.pushed": `message/${event.chat_id}/${event.message_id}`,
      "thread.preview_pushed": `thread/${event.chat_id}/${event.thread_id}`,
      "chat.preview_pushed": `chat/${event.chat_id}`,
    })[event.type] ?? event.event_id;
    const ownsAccount = () => {
      try {
        return accountScope(load) === owner;
      } catch {
        return false;
      }
    };
    const schedule = (delay = 0) => {
      if (!pipe.stopped && pipe.timer === null && !pipe.sending) pipe.timer = setTimeout(flush, delay);
    };
    async function flush() {
      pipe.timer = null;
      if (pipe.stopped) return;
      if (!pipe.pending) {
        if (!pipe.events.size && !pipe.dropped && !pipe.recovery) return;
        const keys = [...pipe.events.keys()].slice(0, 500);
        const events = keys.map(key => pipe.events.get(key));
        for (const key of keys) pipe.events.delete(key);
        pipe.pending = {batch_id: crypto.randomUUID().replaceAll("-", ""), events,
                        dropped: pipe.dropped, recovery: pipe.recovery};
        pipe.dropped = 0;
        pipe.recovery = false;
      }
      pipe.sending = true;
      let acknowledged = false;
      try {
        acknowledged = await pipe.binding(pipe.pending) === true;
      } catch {
        acknowledged = false;
      }
      pipe.sending = false;
      if (acknowledged) pipe.pending = null;
      schedule(acknowledged ? 0 : 1000);
    }
    const add = (event) => {
      if (!ownsAccount()) {
        pipe.recovery = true;
        schedule();
        return;
      }
      const key = coalesceKey(event);
      if (!pipe.events.delete(key) && pipe.events.size === 2048) {
        pipe.events.delete(pipe.events.keys().next().value);
        pipe.dropped += 1;
      }
      pipe.events.set(key, {...event, sdk_received_at: Date.now()});
      schedule();
    };
    const recover = () => {
      pipe.recovery = true;
      schedule();
    };
    const removeListeners = listenForPushes(load, sdk, commands, enums, add, recover);
    const observe = event => {
      if (event?.isTrusted === false) return;
      if (event?.type === "online") recover();
    };
    globalThis.addEventListener?.("online", observe);
    pipe.stop = () => {
      pipe.stopped = true;
      clearTimeout(pipe.timer);
      globalThis.removeEventListener?.("online", observe);
      removeListeners();
      if (globalThis[key] === pipe) delete globalThis[key];
    };
    globalThis[key] = pipe;
    return {attached: true};
  }

  try {
    const load = getMessengerRuntime();
    const commands = load(296233);
    const sdk = load(973848);
    const call = sdk.px;
    const enums = load(490091);
    if (typeof call !== "function" ||
        !commands.xrd?.endsWith("|GET_FEED_CARDS_V4") ||
        !commands.zSv?.endsWith("|GET_CHAT_MESSAGES")) {
      throw new Error("messenger_build_unsupported");
    }

    const sending = request.method === "send" || request.method === "reply";
    const scope = request.scope ?? ((sending || (request.pages ?? 1) > 1) ? accountScope(load) : null);
    function verifyScope() {
      if (scope && accountScope(load) !== scope) {
        throw new Error("messenger_account_changed");
      }
    }
    function done(result) {
      // Once a write (`send`/`reply`/`react`) has been dispatched and returned
      // `unconfirmed`, preserve that ambiguous status instead of clobbering it
      // with a post-write account-read error (`-32004` / `-32001`). Pre-write
      // `verifyScope()` guards are still enforced before every dispatch.
      if ((sending || request.method === "react") && result?.status === "unconfirmed") {
        return pack({ok: true, result});
      }
      verifyScope();
      return pack({ok: true, result});
    }

    verifyScope();
    if (request.method === "account") {
      return done({scope: accountScope(load)});
    }

    if (request.method === "push_drain" || request.method === "push_stop") {
      return done(handlePush(load, sdk, commands, enums));
    }

    if (request.method === "push_attach") {
      return done(attachPushPipe(load, sdk, commands, enums));
    }

    if (request.method === "chats") {
      return done(await readFeed(load, call, commands, enums));
    }

    if (request.method === "archive_empty_histories" || request.method === "archive_first_histories") {
      return done({pages: await readArchiveHistories(call, commands, enums)});
    }

    if (request.method === "archive_discussion_histories") {
      return done({pages: await readArchiveDiscussionHistories(call, commands, enums)});
    }

    if (request.method === "chat_previews") {
      const ids = request.ids;
      const [previews, history] = await Promise.all([
        feedPreviewsById(call, commands, enums, ids),
        request.include_history_head ? readChats(call, commands, ids) : null,
      ]);
      const chats = request.ids.flatMap(id => {
        const preview = previews[id];
        const view = preview?.chatData && String(preview.feedId) === id ? chatFromPreview(preview, enums) : null;
        if (!request.include_history_head) return view ? [view] : [];
        const chat = history[id];
        if (String(chat?.id) !== id) return [];
        const topicGroup = isThreadGroup(chat, enums);
        return [{
          ...view,
          id,
          history_mode: topicGroup ? "threads" : "messages",
          ...(topicGroup ? {} : {unread_count_by_position: unreadCountByPosition(chat)}),
          last_message_position: numberOrNull(chat.lastVisibleMessagePosition ?? chat.lastMessagePosition),
          read_position: numberOrNull(chat.readPosition) ?? view?.read_position ?? null,
        }];
      });
      return done({chats});
    }

    if (request.method === "sender_profiles") {
      const command = Object.values(commands).find(value => typeof value === "string" && value.endsWith("|GET_CHAT_CHATTERS_BY_IDS"));
      if (!command) throw new Error("messenger_build_unsupported");
      const response = await call(command, {chatId: request.chat, chatterIds: request.ids});
      const members = response?.entity?.chatChatters?.[request.chat]?.chatters ?? {};
      const chatters = response?.entity?.chatters ?? {};
      return done({profiles: request.ids.flatMap(id => {
        const user = [members[id], chatters[id]].find(entry => String(entry?.id) === id);
        if (!user || user.isAnonymous === true) return [];
        const name = [user.alias, user.localizedName, user.name].find(value => typeof value === "string" && value.trim());
        return name ? [{id, name: name.trim().slice(0, 300), avatar_key: resourceKey(user.avatarKey ?? user.avatar?.key)}] : [];
      })});
    }

    if (request.method === "mark_read" || request.method === "mark_unread") {
      // The same calls the web client makes when a chat is read or marked as unread from its menu.
      const feedUnread = Object.values(commands).find(value => typeof value === "string" && value.endsWith("|UPDATE_FEED_CARD_UNREAD"));
      const meRead = Object.values(commands).find(value => typeof value === "string" && value.endsWith("|UPDATE_MESSAGES_ME_READ"));
      if (!feedUnread || !meRead || !Number.isInteger(enums.U4w?.CHAT) || !Number.isInteger(enums.YGr?.CHAT)) {
        throw new Error("messenger_build_unsupported");
      }
      const chat = await getChat(call, commands);
      if (String(chat?.id) !== request.chat) throw new Error("messenger_chat_unavailable");
      const mark = markAsUnread => call(feedUnread, {id: request.chat, entityType: enums.U4w.CHAT, markAsUnread});
      if (request.method === "mark_unread") {
        await mark(true);
      } else {
        // As the web client does while scrolling: the read position moves up to the last message seen, and
        // the unread messages seen are reported by ID. Without a message the whole chat is read.
        const latest = numberOrNull(chat.lastMessagePosition);
        let position = latest;
        let badge = numberOrNull(chat.lastMessagePositionBadgeCount) ?? 0;
        let seen = [];
        if (request.message) {
          const ids = [request.message, ...(request.messages ?? [])];
          const found = (await readMessageEntities(call, commands, [...new Set(ids)])).messages ?? {};
          const target = found[request.message];
          if (String(target?.chatId) !== request.chat) throw new Error("message_not_in_chat");
          position = numberOrNull(target.position);
          badge = numberOrNull(target.badgeCount);
          if (position === null || badge === null) throw new Error("message_read_position_unavailable");
          seen = (request.messages ?? []).filter(id => {
            const message = found[id];
            return String(message?.chatId) === request.chat && numberOrNull(message.position) <= position;
          });
        }
        // A topic group keeps its unread counts per topic, so only the chat's unread mark is cleared.
        const behind = (numberOrNull(chat.readPosition) ?? -1) < position;
        if (!isThreadGroup(chat, enums) && position !== null && position >= 0 && (behind || seen.length)) {
          await call(meRead, {
            channel: {id: request.chat, type: enums.YGr.CHAT}, messageIds: seen, maxPosition: position,
            maxPositionBadgeCount: badge,
          });
        }
        if (!request.message || position >= latest) await mark(false);
      }
      const after = await getChat(call, commands);
      return done({
        chat_id: request.chat, read_position: numberOrNull(after?.readPosition),
        last_message_position: numberOrNull(after?.lastMessagePosition),
      });
    }

    if (request.method === "react") {
      const find = name => Object.values(commands).find(value => typeof value === "string" && value.endsWith("|" + name));
      const create = find("CREATE_REACTION");
      const remove = find("DELETE_REACTION");
      if (!create || !remove || !commands.R8F) throw new Error("messenger_build_unsupported");
      const read = async () => (await readMessageEntities(call, commands, [request.message])).messages?.[request.message];
      const message = await read();
      if (String(message?.chatId) !== request.chat) throw new Error("message_not_in_chat");
      if (message.isRecalled === true || message.isDeleted === true) throw new Error("message_unavailable");
      const me = accountId(load);
      const mine = () => reactionsOf(message).some(row => row.type === request.type && row.users.includes(me));
      const already = mine();
      const removing = request.remove === true;
      const result = {chat_id: request.chat, message_id: request.message, type: request.type, remove: removing};
      if (request.dry_run) return done({...result, status: "prepared", already});
      // P0-2: re-check the active account scope IMMEDIATELY before writing the
      // reaction. The scope was verified when the request entered the page and
      // again at `done()`, but an account switch during the preceding message
      // read / reaction read-back must never let the reaction land on the
      // wrong account. `verifyScope()` throws `messenger_account_changed`,
      // which the bridge maps to `-32001 auth_required` before any write.
      verifyScope();
      try {
        if (removing === already) {
          await call(removing ? remove : create, {messageId: request.message, type: request.type});
        }
        // Read the message back: the web client reports a failed reaction only in its own interface.
        const after = await read();
        const present = reactionsOf(after).some(row => row.type === request.type && row.users.includes(me));
        return done({...result, status: present === !removing ? "read_back_verified" : "unconfirmed",
                     reactions: reactionsOf(after)});
      } catch {
        // Reaction write or read-back timed out/failed after dispatch; surface
        // `unconfirmed` so the CDP bridge maps it to `-32007 ambiguous_write`.
        return done({...result, status: "unconfirmed"});
      }
    }

    if (request.method === "emojis") {
      // The emoji set the messenger draws: key, current name and image key, e.g. SMIRK, 坏笑, emoji_smirk.png.
      const list = Object.values(commands).find(value => typeof value === "string" && value.endsWith("|GET_EMOJIS"));
      if (!list) throw new Error("messenger_build_unsupported");
      const reply = await call(list, {});
      const emojis = Object.values(reply?.emojis ?? {}).flatMap(row => {
        const key = typeof row?.key === "string" && /^[\w.+-]{1,64}$/.test(row.key) ? row.key : null;
        const image = typeof row?.imageKey === "string" && /^[\w.-]{1,120}$/.test(row.imageKey) ? row.imageKey : null;
        return key && image ? [{key, image_key: image, text: shortText(row.text, 40), deleted: row.isDeleted === true}] : [];
      });
      if (!emojis.length) throw new Error("emoji_catalog_unavailable");
      return done({version: numberOrNull(reply?.version), emojis: emojis.slice(0, 3000)});
    }

    if (request.method === "emoji_image") {
      // The messenger downloads emoji images into same-origin blobs, the built-in ones included.
      const resources = Object.values(commands).find(value => typeof value === "string" && value.endsWith("|MGET_RESOURCES"));
      if (!resources) throw new Error("messenger_build_unsupported");
      const reply = await call(resources, {sets: [{key: request.image_key}], isEmojis: true});
      const resource = reply?.resources?.[request.image_key];
      const path = resource?.path;
      if (typeof path !== "string" || !path.startsWith(`blob:${location.origin}/`) || resource.isEncrypted === true) {
        throw new Error("emoji_image_unavailable");
      }
      const blob = await (await fetch(path)).blob();
      if (!blob.size || blob.size > 262144) throw new Error("emoji_image_unavailable");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const starts = (...head) => head.every((byte, index) => bytes[index] === byte);
      const type = starts(0x89, 0x50, 0x4e, 0x47) ? "image/png" : starts(0x47, 0x49, 0x46) ? "image/gif"
        : starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 ? "image/webp"
        : starts(0xff, 0xd8, 0xff) ? "image/jpeg" : null;
      if (!type) throw new Error("emoji_image_unavailable");
      let binary = "";
      for (let start = 0; start < bytes.length; start += 16384) {
        binary += String.fromCharCode(...bytes.subarray(start, start + 16384));
      }
      return done({image_key: request.image_key, mime_type: type, data: btoa(binary)});
    }

    if (request.method === "contact_requests") {
      // Contact requests (type 1) and requests to join my groups (type 2), newest first.
      const find = name => Object.values(commands).find(value => typeof value === "string" && value.endsWith("|" + name));
      const list = find("GET_CHAT_APPLICATIONS");
      const badge = find("GET_CHAT_APPLICATION_BADGE");
      if (!list || !badge) throw new Error("messenger_build_unsupported");
      const before = load.m[305759] ? load(305759).j9?.BEFORE : null;
      if (!Number.isInteger(before)) throw new Error("messenger_build_unsupported");
      const [counts, contacts, joins] = await Promise.all([
        call(badge, {}),
        call(list, {cursor: "0", count: request.limit, type: 1, getType: before}),
        call(list, {cursor: "0", count: request.limit, type: 2, getType: before}),
      ]);
      const view = (row, kind) => {
        const user = row?.contactSummary ?? row?.chatterSummary ?? {};
        const processed = numberOrNull(row?.processedTime);
        return {
          id: webId(row?.id), kind, status: numberOrNull(row?.status), read: row?.isRead === true,
          pending: !processed, applied_at: numberOrNull(row?.applyTime), processed_at: processed || null,
          message: shortText(row?.extraMessage, 500), chat_id: webId(row?.chatId),
          user: {id: webId(user.userId), name: shortText(user.userName, 100), tenant: shortText(user.tenantName, 100),
                 avatar_key: resourceKey(user.avatarKey)},
        };
      };
      return done({
        badge: {contact: numberOrNull(counts?.friendBadge), chat: numberOrNull(counts?.chatBadge)},
        applications: [
          ...(contacts?.applications ?? []).map(row => view(row, "contact")),
          ...(joins?.applications ?? []).map(row => view(row, "chat")),
        ].filter(row => row.id),
      });
    }

    if (request.method === "threads") {
      return done(await listThreads(call, commands, enums));
    }

    if (request.method === "thread_previews") {
      const threads = await readThreads(call, commands, [...new Set(request.threads.map(pair => pair.thread))]);
      const verified = request.threads.filter(pair => matchesThread(threads[pair.thread], pair.thread, pair.chat));
      const rows = verified.map(pair => threadData(threads[pair.thread]));
      return done({threads: await addThreadFeedUnread(call, commands, enums, rows)});
    }

    if (request.method === "thread_heads") {
      const batches = [];
      for (let offset = 0; offset < request.ids.length; offset += 50) {
        batches.push(readChats(call, commands, request.ids.slice(offset, offset + 50)));
      }
      const chats = Object.assign({}, ...await Promise.all(batches));
      return done({heads: request.ids.flatMap(id => {
        const chat = chats[id];
        if (String(chat?.id) !== id) return [];
        const head = threadHead(chat, enums);
        const visibleMessage = webId(chat.lastVisibleMessageId);
        return [{
          chat_id: id,
          id: head?.id ?? null,
          position: head?.position ?? null,
          history_mode: isThreadGroup(chat, enums) ? "threads" : "messages",
          last_thread_id: webId(chat.lastThreadId),
          last_thread_position: numberOrNull(chat.lastThreadPosition),
          last_message_id: visibleMessage ?? webId(chat.lastMessageId),
          last_message_position: numberOrNull(visibleMessage ? chat.lastVisibleMessagePosition : chat.lastMessagePosition),
        }];
      })});
    }

    if (request.method === "forward") {
      const owner = accountScope(load);
      const {message} = await readChatMessageEntities(call, commands, request.message);
      const parent = forwardPath(message, enums).at(-1).message;
      const {messages} = forwardContent(parent, enums);
      if (accountScope(load) !== owner) throw new Error("messenger_account_changed");
      return done({
        chat_id: request.chat, message_id: request.message,
        ...(request.item ? {item: request.item} : {}),
        items: messages.map((child, index) => ({
          item: request.item ? `${request.item}.${index + 1}` : String(index + 1),
          id: webId(child?.id),
          message: child ? messageData(child, {forwarded: true}) : null,
        })),
      });
    }

    if (request.method === "attachments" || request.method.startsWith("attachment_")) {
      if (typeof attachmentHandler !== "function") throw new Error("messenger_build_unsupported");
      return done(await attachmentHandler(request, {
        load, call, commands, enums,
        getChat: () => getChat(call, commands),
        readChatMessageEntities: id => readChatMessageEntities(call, commands, id),
        forwardPath: message => forwardPath(message, enums),
        scope: () => accountScope(load),
      }));
    }

    if (request.method === "messages") {
      const deadline = Date.now() + 10_000;
      let chat = null;
      if (request.group_history) {
        chat = await getChat(call, commands);
        if (String(chat?.id) !== request.chat) throw new Error("messenger_chat_unavailable");
        if (isThreadGroup(chat, enums)) {
          const readPosition = numberOrNull(chat.readThreadPosition);
          if (request.unread && (readPosition === null || readPosition < -2)) {
            throw new Error("messenger_read_position_unavailable");
          }
          return done({chat_id: request.chat, history_mode: "threads", read_position: readPosition});
        }
      }
      const readPage = request.thread
        ? before => readThreadHistory(call, commands, enums, before)
        : async (before, first) => chatHistoryPage(call, commands,
          await readHistory(call, commands, enums, first ? chat : null, before));
      const page = (request.pages ?? 1) > 1
        ? await readHistoryBatch(readPage, request.before, deadline)
        : await readPage(request.before, true);
      const threadAnchor = chat ? threadHead(chat, enums) : null;
      return done(chat ? {...page, thread_head_position: threadAnchor?.position ?? null,
                          thread_head_id: threadAnchor?.id ?? null} : page);
    }

    if (request.method === "message") {
      const {message} = await readChatMessageEntities(call, commands, request.id);
      return done({
        id: request.id, chat_id: request.chat, position: numberOrNull(message.position), message: messageData(message),
      });
    }

    if (request.method === "send_receipt") {
      if (!request.scope) throw new Error("messenger_account_unavailable");
      return done(await readSendReceipt(load, call, commands, enums));
    }

    if (sending) {
      return done(await sendText(load, call, commands, enums));
    }

    throw new Error("unknown_method");
  } catch (error) {
    const historyCode = ["messages", "message", "threads"].includes(request.method) ? historyAccessCode(error) : null;
    if (historyCode !== null) return pack({ok: false, error: "messenger_history_access_denied", code: historyCode});
    const known = [
      "messenger_runtime_unavailable", "messenger_build_unsupported", "messenger_head_unavailable",
      "unsupported_or_unverified_chat", "reply_message_not_in_chat",
      "message_not_in_chat_or_unavailable", "unknown_method",
      "messenger_account_unavailable", "messenger_account_changed",
      "push_subscription_scope_mismatch",
      "messenger_chat_unavailable", "messenger_thread_head_unavailable",
      "messenger_read_position_unavailable", "unread_position_changed",
      "thread_positions_unavailable", "thread_channel_list_unavailable",
      "thread_not_in_chat_or_unavailable", "reply_message_not_in_thread",
      "attachment_not_found", "attachment_download_denied", "attachment_download_failed", "attachment_blob_unavailable",
      "attachment_transfer_unavailable", "invalid_attachment_offset",
      "message_is_not_merge_forward", "forward_contents_unavailable", "forward_item_not_found",
      "forward_attachment_source_unavailable", "message_not_in_chat", "message_read_position_unavailable",
      "message_unavailable", "push_binding_unavailable", "emoji_catalog_unavailable", "emoji_image_unavailable",
    ];
    return pack({
      ok: false,
      error: known.includes(error?.message) ? error.message : "messenger_request_failed",
      code: Number.isInteger(error?.code) ? error.code : null,
    });
  }
}
